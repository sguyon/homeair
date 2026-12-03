"""Canonical household road downloads, current retry, rounded geometry and stale-place safety."""

from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
import json
import tomllib
import pytest
from app import road_data
import server
from app.config import load_config, set_roads
from app.roads import RoadFile, entry, find_roads, haversine_m
from road_fixture import Catalog
from app.road_data import ROUTE_CLIP_M, ROUTE_TOLERANCE_M, route_stretch

FIXTURES = Path(__file__).parent / "fixtures" / "roads"
CLIP_FILE = RoadFile.load(FIXTURES / "nyc-2026-11-21-clip.json.gz")
COORDS = [
    (p["lat"], p["lon"]) for p in json.loads((FIXTURES / "points.json").read_text())
]
WILLIAMSBURG = (40.7127, -73.959)
NOW = datetime(2026, 11, 24, tzinfo=timezone.utc)
NAME = "data-v2--nyc.sqlite"


@pytest.fixture
def served(tmp_path, monkeypatch):
    monkeypatch.delenv("ROAD_DATA_DIR", raising=False)
    return Catalog(
        tmp_path / "fixture",
        monkeypatch,
        CLIP_FILE,
        [[-74.359, 40.479, -73.671, 40.960]],
    )


def home(tmp_path, extra=""):
    path = tmp_path / "config.toml"
    path.write_text(
        '[place]\nname="Public fixture"\nlat=40.7127\nlon=-73.959\ntimezone="America/New_York"\ncountry="US"\n'
        + extra
    )
    return path


def test_current_download_integrity_retry_and_same_place_switches(tmp_path, served):
    path = home(tmp_path, '\n# hand road\n[[roads]]\nname="Kent Avenue"\non=false\n')
    before = path.read_bytes()
    packed = served.files["nyc.sqlite.gz"]
    served.files["nyc.sqlite.gz"] = packed[:-1] + bytes([packed[-1] ^ 255])
    assert road_data.setup_roads(path, None, get=served).status == "failed"
    assert path.read_bytes() == before and road_data.retry_due(
        tmp_path / "road-data", NOW
    )
    assert road_data.retry_at_start(path, NOW, get=served).status == "failed"
    assert road_data.retry_at_start(path, NOW + timedelta(hours=23), get=served) is None
    served.files["nyc.sqlite.gz"] = packed
    assert (
        road_data.retry_at_start(path, NOW + timedelta(hours=24), get=served).status
        == "written"
    )
    assert tomllib.loads(path.read_text())["roads"][0]["name"] == "Kent Avenue"
    cfg = load_config({"CONFIG_FILE": str(path)})
    assert road_data.cache_files(tmp_path / "road-data", cfg.roads, get=served) == []
    path.write_text(path.read_text().replace("on = true", "on = false"))
    before = path.read_bytes()
    count = len(served.calls)
    assert road_data.setup_roads(path, WILLIAMSBURG, get=served).status == "kept"
    assert path.read_bytes() == before and len(served.calls) == count


def test_old_formats_are_never_read_or_downloaded(tmp_path, served):
    (tmp_path / "old.json.gz").write_bytes(b"invalid")
    assert route_stretch(tmp_path, "old.json.gz", "bqe", 40.71, -73.96) is None
    assert road_data.cache_files(
        tmp_path, [SimpleNamespace(data="old.json.gz", found="auto")], get=served
    ) == ["old.json.gz"]
    assert served.calls == []
    path = home(tmp_path)
    path.write_text(path.read_text().replace('country="US"', ""))
    road_data.mark_pending(tmp_path / "road-data")
    assert road_data.retry_at_start(path, NOW, get=served) is None
    assert served.calls == []


@pytest.fixture
def nyc_cache(tmp_path, served):
    path = home(tmp_path)
    assert road_data.setup_roads(path, None, get=served).status == "written"
    return SimpleNamespace(folder=tmp_path / "road-data", name=NAME, file=CLIP_FILE)


def vertices_within(key, place, metres):
    return {
        tuple(c)
        for f in CLIP_FILE.features
        if f["properties"].get("g") == key
        and not f["properties"].get("l")
        and not f["properties"].get("t")
        for c in f["geometry"]["coordinates"]
        if haversine_m(*place, c[1], c[0]) <= metres
    }


def test_route_is_cut_around_the_rounded_place(nyc_cache):
    drawn = 0
    for lat, lon in COORDS:
        r = (round(lat, 2), round(lon, 2))
        for f in find_roads(lat, lon, nyc_cache.file):
            lines = route_stretch(nyc_cache.folder, nyc_cache.name, f.key, *r)
            assert all(
                haversine_m(*r, la, lo) <= ROUTE_CLIP_M + ROUTE_TOLERANCE_M
                for line in lines
                for lo, la in line
            )
            assert vertices_within(f.key, r, ROUTE_CLIP_M - ROUTE_TOLERANCE_M) <= {
                tuple(p) for line in lines for p in line
            }
            assert all(len(line) >= 2 for line in lines)
            drawn += bool(lines)
    assert drawn > 40
    assert (
        route_stretch(nyc_cache.folder, "nyc-2026-12.json.gz", "bqe", *WILLIAMSBURG)
        is None
    )


@pytest.fixture
def client_with_auto_roads(client, tmp_path, monkeypatch, served):
    path = home(tmp_path)
    assert road_data.setup_roads(path, None, get=served).status == "written"
    path.write_text(path.read_text() + '\n[[roads]]\nname="Kent Avenue"\non=false\n')
    folder = tmp_path / "road-data"
    monkeypatch.setenv("ROAD_DATA_DIR", str(folder))
    before = server.CFG
    server.use_config(load_config({"CONFIG_TOML": path.read_text()}))
    yield SimpleNamespace(get=client.get, folder=folder)
    server.use_config(before)


def test_route_uses_only_verified_cached_canonical_geometry(client_with_auto_roads):
    c = client_with_auto_roads
    assert c.get("/api/road/route?i=0").get_json()
    assert c.get("/api/road/route?i=-1").status_code == 404
    assert c.get("/api/road/route?i=99").status_code == 404
    assert c.get(f"/api/road/route?i={len(server.CFG.roads) - 1}").status_code == 404
    package = next((c.folder / "prepared-archives").glob("*.sqlite"))
    package.write_bytes(b"corrupt")
    assert c.get("/api/road/route?i=0").status_code == 404
    assert c.get("/api/context").status_code == 200
