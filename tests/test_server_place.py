"""The place-dependent fetchers take a place and default to the home, with place-specific keys."""
import server
from app import sources
from app import summary as summary_rules
from app.config import Here, airgradient_map

BANGKOK = Here("m1", 13.9, 100.5, "Asia/Bangkok")


class FakeResponse:
    def __init__(self, payload):
        self.payload = payload

    def raise_for_status(self):
        pass

    def json(self):
        return self.payload


def fake_get(monkeypatch, payload):
    calls = []

    def get(url, params=None, **kw):
        calls.append(params)
        return FakeResponse(payload)
    monkeypatch.setattr(sources.requests, "get", get)
    return calls


def test_weather_uses_the_place_given(monkeypatch):
    calls = fake_get(monkeypatch, {"current": {"temperature_2m": 30}})
    sources._fetch_weather(BANGKOK)
    assert (calls[0]["latitude"], calls[0]["longitude"], calls[0]["timezone"]) == (13.9, 100.5, "Asia/Bangkok")


def test_air_forecast_uses_the_place_given(monkeypatch):
    calls = fake_get(monkeypatch, {"hourly": {"time": ["2026-11-09T10:00"], "pm2_5": [8.0]}})
    sources._fetch_air_forecast(BANGKOK)
    assert (calls[0]["latitude"], calls[0]["longitude"], calls[0]["timezone"]) == (13.9, 100.5, "Asia/Bangkok")


def test_nearby_around_a_place(monkeypatch):
    world = [
        {"locationId": 1, "latitude": 13.95, "longitude": 100.5},     # ~5.5 km
        {"locationId": 2, "latitude": 13.9, "longitude": 100.55},     # ~5.4 km
        {"locationId": 3, "latitude": 40.7, "longitude": -74.0},      # far
    ]
    found = sources._fetch_nearby(BANGKOK, rows=world)
    assert {m["locationId"] for m in found} == {1, 2}
    assert all("distance_km" in m for m in found)
    assert [m["distance_km"] for m in found] == sorted(m["distance_km"] for m in found)


def test_source_keys_include_the_place_and_timezone(monkeypatch):
    keys = []

    def spy(key, fetch, **kw):
        keys.append(key)
        raise RuntimeError("stop")
    monkeypatch.setattr(sources, "cached", spy)
    sources.get_open_meteo_data()
    sources.get_air_forecast()
    sources.smoke_status()
    here=sources.home_here()
    assert keys == [sources._cache_key("wx",here),sources._cache_key("aq",here),"smoke"]
    keys.clear()
    sources.get_open_meteo_data(BANGKOK)
    assert keys == [sources._cache_key("wx",BANGKOK)]
    keys.clear()
    monkeypatch.setattr(sources, "_shared_cached", spy)
    server.app.test_client().get("/api/neighborhood")
    home = sources.home_here()
    assert keys == [f"ag:area:{home.lat:.2f},{home.lon:.2f}"]   # one area request on the map, by place


def test_neighborhood_for_the_home_end_to_end(monkeypatch):
    home = sources.home_here()
    world = [
        {"locationId": 1, "latitude": home.lat + 0.01, "longitude": home.lon},
        {"locationId": 2, "latitude": home.lat + 0.02, "longitude": home.lon},
        {"locationId": 3, "latitude": -home.lat, "longitude": home.lon + 90},
    ]
    monkeypatch.setattr(sources, "_shared_cached", lambda key, fetch, **kw: (world, {"state": "hit", "age": 0}))
    got = server.app.test_client().get("/api/neighborhood").get_json()
    assert [m["locationId"] for m in got] == [1, 2]
    assert all(m["distance_km"] < sources.NEARBY_RADIUS_KM for m in got)
    assert "distance_km" not in world[0]


# ── Neighbors on the corrected PM2.5, like a home's own monitors (Task 6c) ──

def test_nearby_rows_carry_corrected_pm():
    world = [{"locationId": 1, "latitude": 13.95, "longitude": 100.5, "pm02": 12.0, "rhum": 60}]
    row, = sources._fetch_nearby(BANGKOK, rows=world)
    assert row["pm02"] == 12.0   # the raw reading stays as it came
    assert row["pm02_corrected"] == summary_rules.corrected_pm(12.0, 60) == 6.9   # 0.524·12 − 0.0862·60 + 5.75
    assert "pm02_corrected" not in world[0]   # the cached area list is left as it came


def test_nearby_without_humidity_stays_raw():
    world = [{"locationId": 1, "latitude": 13.95, "longitude": 100.5, "pm02": 12.0},
             {"locationId": 2, "latitude": 13.9, "longitude": 100.55, "rhum": 60}]
    found = sources._fetch_nearby(BANGKOK, rows=world)
    assert all("pm02_corrected" not in n for n in found)
    assert {n["locationId"]: n.get("pm02") for n in found} == {1: 12.0, 2: None}


def test_nearby_rows_link_to_airgradients_map():
    world = [{"locationId": 1, "latitude": 13.95123456789012, "longitude": 100.50341234567891, "pm02": 3.0, "rhum": 50}]
    row, = sources._fetch_nearby(BANGKOK, rows=world)
    assert row["map_url"] == airgradient_map(13.9512, 100.5034)   # to about 10 m, not the list's 14 digits
    assert row["map_url"].startswith("https://www.airgradient.com/map?zoom=15&long=100.5034&lat=13.9512&")


# ── NOAA's smoke polygons: one file for North America, downloaded and parsed once, each place tested against it ──

def kml_around(lat, lon, density, half=0.5):
    """A one-placemark HMS file: a square of `half` degrees around a point."""
    ring = " ".join(f"{x},{y},0" for x, y in ((lon - half, lat - half), (lon + half, lat - half), (lon + half, lat + half),
                                               (lon - half, lat + half), (lon - half, lat - half)))
    return (f"<kml><Placemark><description>Density: {density}</description><Polygon><coordinates>{ring}</coordinates>"
            f"</Polygon></Placemark></kml>")


def test_smoke_polygons_fetched_once_for_every_place(monkeypatch):
    home = sources.home_here()
    far = Here("m2", home.lat + 5, home.lon, home.tz)
    calls = []

    class Kml:
        status_code = 200

        def __init__(self, text):
            self.text = text

    def get(url, **kw):
        calls.append(url)
        return Kml(kml_around(home.lat, home.lon, "Light") + kml_around(home.lat, home.lon, "Heavy", half=0.2))
    monkeypatch.setattr(sources.requests, "get", get)
    sources._cache.pop("smoke", None)
    try:
        got = sources.smoke_status()
        assert got == {"checked": True, "detected": True, "density": "Heavy", "date": got["date"]} and got["date"]
        assert sources.smoke_status(far) == {"checked": True, "detected": False, "density": None, "date": got["date"]}
        assert sources.smoke_status() == got
        assert len(calls) == 1 and "nesdis.noaa.gov" in calls[0]
    finally:
        sources._cache.pop("smoke", None)


def test_logged_and_returned_errors_carry_no_keys(monkeypatch, caplog):
    """A failed pollen call's error text holds its URL (?key=...): the log line must not carry the key."""
    monkeypatch.setenv("GOOGLE_POLLEN_API_KEY", "FAKEPOLLENKEY12345")
    monkeypatch.setattr(server, "TOKEN", "FAKETOKEN6789")
    def boom():
        raise RuntimeError("400 Client Error for url: https://pollen.googleapis.com/v1/forecast:lookup?key=FAKEPOLLENKEY12345&x=FAKETOKEN6789")
    import logging
    with caplog.at_level(logging.WARNING, logger="aq.cache"):
        try:
            sources._cache_run("test:redact", boom)
        except RuntimeError:
            pass
    text = caplog.text
    assert "upstream test:redact failed" in text
    assert "FAKEPOLLENKEY12345" not in text and "FAKETOKEN6789" not in text
    assert sources._redact("a FAKEPOLLENKEY12345 b") == "a *** b"


def test_neighborhood_error_carries_no_keys(monkeypatch):
    monkeypatch.setenv("GOOGLE_POLLEN_API_KEY", "FAKEPOLLENKEY12345")
    def boom(*a, **k):
        raise RuntimeError("failed url ...?key=FAKEPOLLENKEY12345")
    monkeypatch.setattr(sources, "_shared_cached", boom)
    monkeypatch.setattr(sources, "source_on", lambda name: True)
    r = server.app.test_client().get("/api/neighborhood")
    assert r.status_code == 502 and b"FAKEPOLLENKEY12345" not in r.data


# ── A home without a place (local-reads Task 12) ──

PLACELESS = '[place]\ntimezone = "America/New_York"\nindoor = "Home"\nindoor_serial = "84fce602549c"\n'


def test_no_place_calls_nothing_outside(monkeypatch):
    """A home found on the Wi-Fi has no place yet: no source may send None coordinates to Open-Meteo, NOAA, Google or the
    map (existing tests don't cover it: they all run a located home)."""
    from app import publicmap
    from app.config import located, load_config
    calls = []

    def outside(*a, **k):
        calls.append(a)
        raise AssertionError("an outside call without a place")
    for mod in (sources.upstream, publicmap.upstream, sources.requests):
        monkeypatch.setattr(mod, "get", outside)
    monkeypatch.setenv("GOOGLE_POLLEN_API_KEY", "a-key-that-is-set")
    before = server.CFG
    cfg = load_config({"CONFIG_TOML": PLACELESS})
    assert not located(cfg)
    server.use_config(cfg)
    try:
        client = server.app.test_client()
        ctx = client.get("/api/context")
        assert ctx.status_code == 200
        status = ctx.get_json()["status"]
        assert {k: status[k] for k in ("weather", "air_forecast", "pollen", "smoke", "nearby")} == {k: "needs_place" for k in ("weather", "air_forecast", "pollen", "smoke", "nearby")}
        assert client.get("/api/neighborhood").get_json() == []
        assert client.get("/api/current").status_code in (200, 502)   # the monitors' own route is not a place source
        assert client.get("/").status_code == 200
        assert sources.outdoor_from() is None
        assert calls == []
    finally:
        server.use_config(before)


def test_home_cache_keys_follow_place_and_timezone():
    first = Here('home',40.76,-73.99,'America/New_York')
    moved = Here('home',48.86,2.36,'Europe/Paris')
    rezoned = Here('home',40.76,-73.99,'UTC')
    for base in ('wx','aq','pollen:2026-11-29'):
        assert sources._cache_key(base,first) != sources._cache_key(base,moved)
        assert sources._cache_key(base,first) != sources._cache_key(base,rezoned)


def test_pollen_uses_the_same_place_for_cache_and_outgoing_request(monkeypatch,tmp_path):
    first=Here('home',40.76,-73.99,'America/New_York')
    moved=Here('home',48.86,2.36,'Europe/Paris')
    current=[first];sent=[]
    monkeypatch.setattr(sources,'home_here',lambda:current[0])
    monkeypatch.setattr(sources,'place_known',lambda:True)
    monkeypatch.setattr(sources,'env_key',lambda key:'invented-key')
    monkeypatch.setattr(sources,'_dev_server',lambda:False)
    monkeypatch.setattr(sources,'_fetch_pollen_raw',lambda lat,lon,key: sent.append((lat,lon)) or {'dailyInfo':[{}]})
    def cached(key,fetch,**kwargs):
        current[0]=moved  # a location save while a queued source request is starting
        return fetch(),{}
    monkeypatch.setattr(sources,'cached',cached)
    sources.get_pollen_days()
    assert sent==[(40.76,-73.99)]


def test_context_refuses_a_response_if_the_location_changed_while_loading(client,monkeypatch):
    from dataclasses import replace
    before=server.CFG
    after=replace(before,place=replace(before.place,name='Paris',lat=48.86,lon=2.36,timezone='Europe/Paris'),road=None,roads=())
    captured=[]
    monkeypatch.setattr(sources,'smoke_status',lambda *args,**kwargs:sources.no_smoke())
    def weather(here=None):
        captured.append(here)
        server.use_config(after)
        return {'current':{'temperature_2m':21}}
    monkeypatch.setattr(sources,'get_open_meteo_data',weather)
    try:
        response=client.get('/api/context')
        assert response.status_code==409
        assert captured[0].lat==before.place.lat and captured[0].tz==before.place.timezone
    finally:
        server.use_config(before)
