import importlib.util

from app.roads import RoadFile, find_roads


def line(key, lon, south=-0.005, north=0.005):
    return {
        "type": "Feature",
        "properties": {"g": key, "c": "trunk"},
        "geometry": {"type": "LineString", "coordinates": [[lon, south], [lon, north]]},
    }


def test_one_prepared_package_preserves_nearby_geometry_and_uses_segment_counts(tmp_path):
    assert importlib.util.find_spec("app.road_store"), "shared prepared road reader is missing"
    from app.road_store import Observation, read_roads, write_roads

    data = RoadFile("reference", "GB", {"a102": {"name": "A102"}, "distant": {"name": "Distant"}},
                    [line("a102", 0.002), line("a102", 0.062), line("distant", 15)])
    target = tmp_path / "roads.sqlite"
    write_roads(target, data, "fixed-snapshot", observations={
        0: [Observation("aadt", 97117, 2024, "https://example.test/count-points/92178", "automatic count")],
    })

    near, snapshot = read_roads(target, 0.0, 0.001)
    assert snapshot == "fixed-snapshot" and near.country == "GB"
    [road] = find_roads(0.0, 0.001, near)
    assert (road.name, road.side, road.aadt, road.trucks_pct) == ("A102", "E", 97117, None)
    assert near.features[0]["geometry"] == data.features[0]["geometry"] and len(near.features) == 1

    far, _ = read_roads(target, 0.0, 0.061)
    [road] = find_roads(0.0, 0.061, far)
    assert road.aadt is None and road.name == "A102"


def test_same_reader_preserves_existing_traffic_and_slow_windows(tmp_path):
    from app.road_store import read_roads, write_roads

    rows = {"tested": {"name": "Test road", "aadt": 43123, "trucks_pct": 8,
                       "links": [{"line": [[0.002, -0.005], [0.002, 0.005]], "slow": [[8, 10]]}]}}
    original = RoadFile("legacy", "US", rows, [line("tested", 0.002)])
    package = tmp_path / "roads.sqlite"
    write_roads(package, original, "fixed-snapshot")
    result, _ = read_roads(package, 0, 0)
    assert find_roads(0, 0, result) == find_roads(0, 0, original)
    [road] = find_roads(0, 0, result)
    assert (road.aadt, road.trucks_pct, road.slow) == (43123, 8, ((8, 10),))


def test_additional_observation_types_are_retained_without_inventing_traffic_advice(tmp_path):
    import json
    import sqlite3
    from contextlib import closing

    from app.road_store import Observation, read_roads, write_roads

    data = RoadFile("international", "GB", {"road": {"name": "Test road"}}, [line("road", 0.002)])
    package = tmp_path / "roads.sqlite"
    value = {"unit": "km/h", "median": 32, "weekdays": [7, 9]}
    write_roads(package, data, "test-snapshot", observations={
        0: [Observation("speed_profile", value, 2024, "https://example.test/speed", "measured"),
            Observation("lane_count", 3, 2024, "https://example.test/lanes", "survey")],
    })
    view, _ = read_roads(package, 0, 0)
    [road] = find_roads(0, 0, view)
    assert road.aadt is None and road.slow == ()
    with closing(sqlite3.connect(package)) as db:
        rows = db.execute("SELECT kind,value,year,source,method FROM observations ORDER BY kind").fetchall()
    assert [(kind, json.loads(stored), year, source, method) for kind, stored, year, source, method in rows] == [
        ("lane_count", 3, 2024, "https://example.test/lanes", "survey"),
        ("speed_profile", value, 2024, "https://example.test/speed", "measured"),
    ]


def test_compact_coordinates_round_trip_without_rounding_either_input_grid():
    from app.road_store import _encode_line, _decode_line
    from app.road_store import _mercator_lonlat

    decimal = [[-73.992172, 40.753211], [-73.992174, 40.753214]]
    projected = [list(_mercator_lonlat(8192*4096+x, 5449*4096-y)) for x, y in [(11, 219), (14, 243), (24, 280)]]
    unquantized = [[-73.9921720000001, 40.7532110000001], [-73.992174, 40.753214]]
    for line in (decimal, projected, unquantized):
        assert _decode_line(_encode_line(line)) == line
    assert len(_encode_line(decimal)) < 32 and len(_encode_line(projected)) < 32


def test_one_catalog_installs_roads_in_either_country_and_never_downloads_for_an_uncovered_place(tmp_path, monkeypatch):
    import gzip
    from hashlib import sha256
    import json
    import tomllib

    from app.road_data import route_stretch, setup_roads
    from app.road_store import Observation, write_roads
    def config_at(path, lat, lon):
        path.parent.mkdir(exist_ok=True)
        path.write_text(f'[place]\nname = "Public fixture"\nlat = {lat}\nlon = {lon}\ntimezone = "UTC"\n')
        return path

    items, bodies = [], {}
    for country in ("US", "GB"):
        data = RoadFile("base", country, {"tested": {"name": "Test road"}}, [line("tested", 0.002)])
        archive = tmp_path / (country.lower() + ".sqlite")
        write_roads(archive, data, "test-snapshot", observations={
            0: [Observation("aadt", 97117, 2024, "https://example.test/station", "automatic counter")],
        } if country == "GB" else {})
        raw = archive.read_bytes()
        packed = gzip.compress(raw)
        bodies[archive.name + ".gz"] = packed
        items.append({"file": archive.name, "sha256": sha256(raw).hexdigest(), "bytes": len(raw),
                      "wire": {"sha256": sha256(packed).hexdigest(), "bytes": len(packed)},
                      "countries": [country], "boxes": [[-.1, -.1, .1, .1]]})
    from app import prepared_catalog
    catalog = tmp_path / "index.json.gz"
    packed_index = gzip.compress(json.dumps({"format": "prepared-roads", "version": 1,
                                   "base": "http://127.0.0.1:1/fixture", "files": items}).encode())
    catalog.write_bytes(packed_index)
    monkeypatch.setattr(prepared_catalog, "RELEASES", {2: ("http://127.0.0.1:1/fixture",len(packed_index),sha256(packed_index).hexdigest())})

    class Response:
        status_code = 200

        def __init__(self, body):
            self.body = body

        def iter_content(self, _n):
            yield self.body

        def close(self):
            pass

    calls = []

    def get(url, **_):
        # With a prepared catalog, even the US should never ask for a legacy index.
        assert url.startswith("http://127.0.0.1:1/fixture/"), url
        name = url.rsplit("/", 1)[1]
        calls.append(name)
        return Response(bodies[name])

    for country, count in (("US", None), ("GB", 97117)):
        config = config_at(tmp_path / country / "config.toml", 0, 0)
        result = setup_roads(config, None, get=get, country=country, tile_catalog=catalog)
        assert result.status == "written"
        [auto] = [r for r in tomllib.loads(config.read_text())["roads"] if r.get("found") == "auto"]
        assert (auto["name"], auto["side"], auto.get("aadt")) == ("Test road", "E", count)
        folder = config.parent / "road-data"
        lines = route_stretch(folder, auto["data"], auto["key"], 0, 0)
        assert lines
        before = config.read_bytes()
        next((folder / "prepared-archives").glob("*.sqlite")).unlink()
        from app.road_data import cache_files
        from app.config import load_config
        assert cache_files(folder, load_config({"CONFIG_FILE":str(config)}).roads, get=get) == []
        assert setup_roads(config, (0, 0), get=get, country=country, tile_catalog=catalog).status == "kept"
        assert config.read_bytes() == before
        assert route_stretch(folder, auto["data"], auto["key"], 0, 0) == lines
    assert calls == ["us.sqlite.gz", "us.sqlite.gz", "gb.sqlite.gz", "gb.sqlite.gz"]
    outside = config_at(tmp_path / "uncovered" / "config.toml", 12, 15)
    assert setup_roads(outside, None, get=get, country="GB", tile_catalog=catalog).status == "not_built"
    assert len(calls) == 4


def test_default_versioned_packages_activate_and_restore_on_another_computer(tmp_path, monkeypatch):
    import gzip
    from hashlib import sha256
    import json
    import tomllib

    from app import prepared_catalog
    from app import road_data
    import server
    from app.config import load_config, online_roads
    from app.road_data import cache_files, route_stretch, setup_roads
    from app.road_store import write_roads

    host = "http://127.0.0.1:1/fixture"
    package = tmp_path / "test.sqlite"
    write_roads(package, RoadFile("public", "GB", {"tested": {"name": "Test road"}},
                                 [line("tested", 0.002)]), "fixture")
    raw = package.read_bytes()
    packed = gzip.compress(raw)
    signed = lambda raw: {"bytes": len(raw), "sha256": sha256(raw).hexdigest()}
    index = gzip.compress(json.dumps({"format": "prepared-roads", "version": 1, "base": host, "files": [
        {"file": package.name, **signed(raw), "wire": signed(packed), "countries": ["GB", "US"],
         "boxes": [[-.1, -.1, .1, .1]]},
    ]}).encode())
    monkeypatch.setattr(prepared_catalog, "RELEASES", {2: (host, len(index), sha256(index).hexdigest())}, raising=False)
    calls = []
    fail = False

    class Response:
        def __init__(self, name):
            self.body = {"index.json.gz": index, "test.sqlite.gz": packed}[name]
            self.status_code = 503 if fail else 200

        def iter_content(self, _n):
            yield self.body

        def close(self):
            pass

    def get(url, **_):
        assert url.startswith(host + "/"), url
        calls.append(url.rsplit("/", 1)[1])
        return Response(calls[-1])

    for country in ("US", "GB"):
        home = tmp_path / country
        home.mkdir()
        cfg = home / "config.toml"
        seed = f'[place]\nname = "Public fixture"\nlat = 0.0\nlon = 0.0\ntimezone = "UTC"\ncountry = "{country}"\n'
        cfg.write_text(seed)
        calls.clear()
        assert setup_roads(cfg, None, get=get).status == "written"
        [road] = tomllib.loads(cfg.read_text())["roads"]
        assert road["data"] == "data-v2--test.sqlite"
        assert calls == ["index.json.gz", "test.sqlite.gz"]
        lines = route_stretch(home/"road-data", road["data"], road["key"], 0, 0)
        assert lines
        current = cfg.read_text().replace("on = true", "on = false")
        cfg.write_text(current)
        assert setup_roads(cfg, (0, 0), get=get).status == "kept"
        assert cfg.read_text() == current and len(calls) == 2
        elsewhere = home / "different-computer"
        assert road["on"] is True and 'on = false' in current
        hosted = load_config({"CONFIG_TOML": online_roads(current)})
        before = server.CFG
        try:
            with monkeypatch.context() as context:
                context.setenv("ROAD_DATA_DIR", str(elsewhere))
                context.setattr(server.token_setup, "local_machine", lambda: False)
                context.setattr(road_data, "cache_files", lambda folder, roads: cache_files(folder, roads, get=get))
                server.use_config(hosted)
                client = server.app.test_client()
                assert client.get("/api/road/route?i=0").status_code == 404
                server.start_road_data(start=lambda run: run())
                assert client.get("/api/road/route?i=0").get_json() == lines
        finally:
            server.use_config(before)
        assert calls == ["index.json.gz", "test.sqlite.gz"] * 2

    cfg = tmp_path/"moved.toml"
    old = current + '\n[[roads]]\nname = "Manual road"\non = false\n'
    cfg.write_text(old.replace("lat = 0.0", "lat = 0.01"))
    fail = True
    assert setup_roads(cfg, (0, 0), get=get).status == "failed"
    assert [r["name"] for r in tomllib.loads(cfg.read_text())["roads"]] == ["Manual road"]
    assert (tmp_path/"road-data"/road_data.PENDING_NAME).exists()
    fail = False
    from datetime import datetime, timezone
    assert road_data.retry_at_start(cfg, datetime.now(timezone.utc), get=get).status == "written"
    assert not (tmp_path/"road-data"/road_data.PENDING_NAME).exists()


def test_location_patch_keeps_roads_only_for_the_same_place():
    import tomllib
    from app.onboarding import location_patch
    from app.place_lookup import ResolvedPlace

    text = '''[place]
name = "Public fixture"
lat = 51.5
lon = 0.01
timezone = "UTC"
country = "GB"

[[roads]]
name = "Previous automatic road"
found = "auto"
on = false

[[roads]]
name = "Hand-set road"
on = true
'''
    def updated(lat, country):
        place = ResolvedPlace(lat, 0.01, "Public fixture", "test", "fixture", country, timezone="UTC")
        return tomllib.loads(location_patch(text, place))

    assert updated(51.5, "GB")["roads"] == tomllib.loads(text)["roads"]
    assert "roads" not in updated(51.5001, "GB")
    assert "roads" not in updated(51.5, "US")


def test_release_uses_one_exact_binary_github_redirect():
    import hashlib

    import pytest

    from app.prepared_area import TileUnavailable
    from app.prepared_transport import _download

    release = "https://github.com/sguyon/homeair/releases/download/data-v2"
    signed = "https://release-assets.githubusercontent.com/github-production-release-asset/1/ab-cd?sig=fixture"
    packed = b"\x1f\x8bfixture"
    visited = []

    def get(url, **kwargs):
        assert not kwargs["allow_redirects"] and kwargs["headers"]["Accept-Encoding"] == "identity"
        visited.append(url)

        class Response:
            headers = {"Location": signed}
            status_code = 200 if url == signed else 302

            def iter_content(self, _n):
                yield packed

            def close(self):
                pass

        return Response()

    for file in ("index.json.gz", "fixture.sqlite.gz"):
        url = f"{release}/{file}"
        assert _download(url, len(packed), hashlib.sha256(packed).hexdigest(), get) == packed
        assert visited[-2:] == [url, signed]
    with pytest.raises(TileUnavailable):
        _download(release + "/index.json", len(packed), hashlib.sha256(packed).hexdigest(), get)
    with pytest.raises(TileUnavailable):
        _download(release + "/index.json.gz", len(packed), "0" * 64, get)


def test_high_latitudes_outside_catalog_window_do_not_leave_retry_pending(tmp_path, monkeypatch):
    import gzip
    import hashlib
    import json

    from app import prepared_catalog
    from app import road_data

    origin = "https://example.test/roads"
    digest = "0" * 64
    record = {"file": "arctic.sqlite", "countries": ["NO", "SJ"], "blocks": [[10, 20, 3000, 3010]],
              "bytes": 4096, "sha256": digest, "wire": {"bytes": 100, "sha256": digest}}
    index = gzip.compress(json.dumps({"format": "prepared-roads", "version": 1, "base": origin, "files": [record]}).encode())
    monkeypatch.setattr(prepared_catalog, "RELEASES", {2: (origin, len(index), hashlib.sha256(index).hexdigest())})

    def no_get(*_, **__):
        raise AssertionError("the verified catalog already establishes the unsupported window")

    for name, lat, lon, country in (("Tromso", 69.65, 18.96, "NO"), ("Longyearbyen", 78.22, 15.65, "SJ")):
        home = tmp_path / name
        home.mkdir()
        path = home / "config.toml"
        seed = f'[place]\nname = "{name}"\nlat = {lat}\nlon = {lon}\ntimezone = "Europe/Oslo"\ncountry = "{country}"\n'
        path.write_text(seed)
        folder = home / "road-data"
        road_data.mark_pending(folder)
        (folder / "prepared-index-v2.json.gz").write_bytes(index)
        outcome = road_data.setup_roads(path, None, get=no_get)
        assert outcome.status == "not_built"
        assert road_data.read_outcome(folder) == "not_built"
        assert not (folder / road_data.PENDING_NAME).exists()
        assert path.read_text() == seed
