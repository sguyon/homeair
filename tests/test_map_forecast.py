"""Neighborhood's timeline uses each forecast hour's wind and the current road rules."""
import json
import re
from copy import deepcopy
from dataclasses import replace
from datetime import datetime
from zoneinfo import ZoneInfo

import pytest

from app import air_read
from app import sources
from app.config import RoadEntry


NY = ZoneInfo("America/New_York")
DAY = "2026-12-01"
ROAD = RoadEntry(name="the Test Expressway", kind="highway", key="test", data="fixture", country="US",
                 band="within 500 m", side="S", toward=(150, 210), toward_calm=(130, 235), aadt=None,
                 trucks_pct=None, found="auto", on=True, slow=((8, 10),))


def weather_at(rows, *, day=DAY, direction=270, speed=9):
    return {
        "current": {"wind_direction_10m": direction, "wind_speed_10m": speed},
        "hourly": {"time": [f"{day}T{hour:02}:00" for hour, _, _ in rows],
                   "wind_direction_10m": [bearing for _, bearing, _ in rows],
                   "wind_speed_10m": [kmh for _, _, kmh in rows]},
        "daily": {"sunrise": [f"{day}T07:00"], "sunset": [f"{day}T16:30"]},
    }


def test_map_forecast_uses_each_hours_wind_and_current_road_rules():
    now = datetime(2026, 12, 1, 4, 0, tzinfo=NY)
    weather = weather_at([(4, 180, 4), (5, 180, 0), (6, 180, 4), (7, 180, 4), (8, 180, 9),
                          (9, 180, 9), (10, 180, 9), (11, 270, 9)])
    roads = (ROAD, replace(ROAD, name="Hidden", on=False))
    before = deepcopy((weather, roads))
    frames = air_read.map_road_forecast(now, weather, roads)
    assert [(f["time"][11:16], f["wind_direction"], f["wind_speed"]) for f in frames] == [
        ("05:00", 180, 0), ("06:00", 180, 4), ("07:00", 180, 4), ("08:00", 180, 9),
        ("09:00", 180, 9), ("10:00", 180, 9), ("11:00", 270, 9)]
    assert all([r["name"] for r in f["roads"]] == ["the Test Expressway"] for f in frames)

    calm, _, sunrise, busy, _, busy_end, away = [f["roads"][0] for f in frames]
    assert calm["reaching"] is True and calm["why"] == "calm" and calm["reach_m"] == 2000
    assert calm["until"] == "2026-12-01T07:00:00-05:00" and calm["until_why"] == "sunrise"
    assert sunrise["reaching"] is False and sunrise["reach_m"] == 500
    assert busy["reaching"] is True and busy["why"] == "slow" and busy["strength"] == "peak"
    assert busy["until"] == "2026-12-01T10:00:00-05:00" and busy["until_why"] == "busy_end"
    assert busy_end["reaching"] is False and busy_end["toward_home"] is True
    assert away["toward_home"] is False
    assert (weather, roads) == before


@pytest.mark.parametrize(("bearing", "kmh"), [(180, None), (None, 0)])
def test_partial_forecast_wind_has_no_exhaust_flags(bearing, kmh):
    now = datetime(2026, 12, 1, 5, 30, tzinfo=NY)
    weather = weather_at([(6, bearing, kmh)], direction=180, speed=4)
    far = replace(ROAD, name="Far road", toward=None)
    frame, = air_read.map_road_forecast(now, weather, (ROAD, far))
    assert (frame["wind_direction"], frame["wind_speed"]) == (bearing, kmh)
    for road in frame["roads"]:
        assert not any(road[key] for key in ("reaching", "toward_home", "far_toward", "light_wind"))
        assert road["until"] is None and road["until_why"] is None


def test_map_forecast_uses_elapsed_time_through_spring_clock_change():
    # The fixture omits the nonexistent 02:00 local hour on this clock change.
    now = datetime(2026, 3, 8, 0, 31, tzinfo=NY)
    hours = [17, 0, 1, 4, 3, *range(5, 16)]   # past and beyond horizon, with one in-range entry out of order
    frames = air_read.map_road_forecast(now, weather_at([(h, 180, 9) for h in hours], day="2026-03-08"), (ROAD,))
    assert [f["time"] for f in frames] == [
        "2026-03-08T01:00:00-05:00",
        *(f"2026-03-08T{hour:02}:00:00-04:00" for hour in range(3, 14)),
    ]


@pytest.mark.parametrize("roads", [(), (replace(ROAD, on=False),)])
def test_map_forecast_without_a_followed_road_is_empty(roads):
    now = datetime(2026, 12, 1, 8, 30, tzinfo=NY)
    assert air_read.map_road_forecast(now, weather_at([(9, 180, 9)]), roads) == []


@pytest.mark.parametrize(("located", "roads"), [(False, (ROAD,)), (True, ())])
def test_context_exposes_no_forecast_without_a_located_road(client, monkeypatch, located, roads):
    monkeypatch.setattr(sources, "local_now", lambda: datetime(2026, 12, 1, 8, 30, tzinfo=NY))
    monkeypatch.setattr(sources, "get_open_meteo_data", lambda here: weather_at([(9, 180, 9)]))
    monkeypatch.setattr(sources, "smoke_status", lambda here: sources.no_smoke())
    monkeypatch.setattr(sources, "place_known", lambda: located)
    monkeypatch.setattr(air_read, "home_roads", lambda: roads)
    assert client.get("/api/context").get_json()["road_forecast"] == []


def test_context_reuses_weather_and_preserves_current_road(client, monkeypatch):
    now = datetime(2026, 12, 1, 8, 30, tzinfo=NY)
    weather = weather_at([(8, 180, 9), (9, 270, 12)], direction=180)
    calls = []

    def fetch(here):
        calls.append(here)
        return weather

    monkeypatch.setattr(sources, "local_now", lambda: now)
    monkeypatch.setattr(sources, "get_open_meteo_data", fetch)
    monkeypatch.setattr(sources, "smoke_status", lambda here: sources.no_smoke())
    monkeypatch.setattr(air_read, "home_roads", lambda: (ROAD,))
    response = client.get("/api/context")
    assert response.status_code == 200
    context = response.get_json()
    assert len(calls) == 1
    assert context["weather"]["wind_direction"] == 180 and context["weather"]["wind_speed"] == 9
    assert [(f["time"], f["wind_dir"]) for f in context["forecast"]] == [
        ("2026-12-01T08:00", 180), ("2026-12-01T09:00", 270)]
    assert context["roads"] == [{
        "index": 0, "name": "the Test Expressway", "short": "Test Expressway", "side": "S", "band": "within 500 m",
        "reaching": True, "strength": "peak", "why": "slow", "until": "2026-12-01T09:00:00-05:00",
        "until_why": "wind", "wind_after": 270, "toward_home": True, "far_toward": False, "busy_source": "slow",
        "light_wind": False, "horizon_h": 12, "reach_m": 500,
    }]
    frame, = context["road_forecast"]
    assert frame == {
        "time": "2026-12-01T09:00:00-05:00", "wind_direction": 270, "wind_speed": 12,
        "roads": [{**context["roads"][0], "reaching": False, "until": None, "until_why": None, "wind_after": None,
                   "toward_home": False}],
    }


def test_context_and_forecast_keep_route_indices_as_same_named_roads_change_order(client, monkeypatch):
    now = datetime(2026, 12, 1, 8, 30, tzinfo=NY)
    weather = weather_at([(9, 270, 9)], direction=180)
    south = replace(ROAD, name="B 1")
    west = replace(south, key="west", side="W", toward=(240, 300))
    off = replace(south, key="off", on=False)
    monkeypatch.setattr(sources, "local_now", lambda: now)
    monkeypatch.setattr(sources, "get_open_meteo_data", lambda here: weather)
    monkeypatch.setattr(sources, "smoke_status", lambda here: sources.no_smoke())
    monkeypatch.setattr(air_read, "home_roads", lambda: (west, off, south))

    context = client.get("/api/context").get_json()
    frame, = context["road_forecast"]
    route_flags = lambda rows: [(road.get("index"), road["side"], road["reaching"]) for road in rows]
    assert route_flags(context["roads"]) == [(2, "S", True), (0, "W", False)]
    assert route_flags(frame["roads"]) == [(0, "W", True), (2, "S", False)]


def test_dashboard_passes_canonical_distance_rings_to_the_map(client):
    response = client.get("/")
    assert response.status_code == 200
    app = json.loads(re.search(r"window\.APP = (.*?);</script>", response.get_data(as_text=True)).group(1))
    assert app["distance_rings_m"] == [200, 500, 1000]


def test_forecast_controller_loads_before_the_dashboard_map_only(client):
    dashboard = client.get("/").get_data(as_text=True)
    scripts = re.findall(r'<script src="(/static/[^"?]+)\?v=[\da-f]+"', dashboard)
    assert [s for s in scripts if s.startswith("/static/map")][:3] == [
        "/static/map-reveal.js", "/static/map-forecast.js", "/static/map.js",
    ]
    setup = client.get("/setup", base_url="http://localhost:5555").get_data(as_text=True)
    assert "/static/map.js?v=" in setup
    assert "/static/map-forecast.js" not in setup
