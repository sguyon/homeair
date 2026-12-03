"""Settings transactions and browser onboarding use invented temporary homes only."""

import json
import os
import re
from pathlib import Path

import pytest
from app import config
import server

BASE = "http://localhost:5555"
ORIGIN = {"Origin": BASE}
SEED = '# my choices\n[place]\ntimezone = "UTC"\n\n[profiles]\ntoddler = false\n# retain this note\n\n[home]\ntemp_unit = "C"\n'


def test_settings_edit_is_revision_checked_and_validates_before_backup(tmp_path):
    path = tmp_path / "config.toml"
    path.write_text(SEED)
    rev = config.revision(path)
    result = config.edit(
        path, rev, lambda text: config.set_keys(text, "profiles", {"toddler": True})
    )
    assert result.changed and result.config.profiles["toddler"]
    assert "# retain this note" in path.read_text()
    assert result.backup.read_text() == SEED
    with pytest.raises(config.RevisionConflict):
        config.edit(path, rev, lambda text: text)
    current = path.read_bytes()
    with pytest.raises(config.ConfigError):
        config.edit(path, config.revision(path), lambda text: text + "\n[profiles]\n")
    assert path.read_bytes() == current and len(config.backups(path)) == 1
    assert not config.edit(path, config.revision(path), lambda text: text).changed
    assert len(config.backups(path)) == 1


@pytest.fixture
def home(monkeypatch, tmp_path):
    path = tmp_path / "config.toml"
    path.write_text(SEED)
    monkeypatch.delenv("CONFIG_TOML", raising=False)
    monkeypatch.setenv("CONFIG_FILE", str(path))
    for marker in server.token_setup.HOSTED_MARKERS:
        monkeypatch.delenv(marker, raising=False)
    monkeypatch.setattr(server.token_setup, "DOCKER_MARKER", tmp_path / "no-container")
    monkeypatch.setattr(server.token_setup, "PODMAN_MARKER", tmp_path / "no-podman")
    monkeypatch.setattr(server, "token_state", server.token_setup.TokenState())
    monkeypatch.setattr(server, 'ACCOUNT_MATCH', {})
    old = server.CFG
    apply = server.use_config
    server.use_config(config.load_config(os.environ))
    monkeypatch.setattr(server, "ONBOARDING_PATH", path)
    monkeypatch.setattr(server, "ONBOARDING_TARGET", path.resolve())
    monkeypatch.setattr(server, "MODE", "no_token")
    c = server.app.test_client()
    yield c, path
    apply(old)


def bootstrap(c):
    response = c.get("/setup", base_url=BASE)
    assert response.status_code == 200
    return json.loads(
        re.search(
            r'<script id="setup-state" type="application/json">(.*?)</script>',
            response.get_data(as_text=True),
            re.S,
        )[1]
    )


def test_setup_illustration_uses_supported_modes_without_exposing_road_arcs(home):
    c, path = home
    rows = [
        ('Nearest road', 'found = "auto"\nselection = "near_main_road"\ntoward = [10, 20]', {"mode": "day", "reach_m": 500}),
        ('Distant highway', 'found = "auto"\nselection = "calm_highway"\ntoward_calm = [10, 20]', {"mode": "calm", "reach_m": 2000}),
        ('Configured road', 'toward = [10, 20]', {"mode": "day", "reach_m": 500}),
        ('Configured calm road', 'toward_calm = [10, 20]', {"mode": "calm", "reach_m": 2000}),
        ('Unknown reach', 'found = "auto"\nselection = "near_highway"', None),
        ('Not followed', 'selection = "calm_highway"\ntoward_calm = [10, 20]\non = false', None),
        ('Outside main-road range', 'selection = "outside_main_range"\ntoward = [10, 20]\non = false', None),
        ('Main road switched on', 'selection = "outside_main_range"\ntoward = [10, 20]\non = true', {"mode": "day", "reach_m": 500}),
    ]
    path.write_text(SEED + ''.join(f'\n[[roads]]\nname = "{name}"\n{text}\n' for name, text, _ in rows))
    server.use_config(config.load_config(os.environ))
    roads = bootstrap(c)["roads"]
    assert [(road["name"], road["illustration"]) for road in roads] == [(name, want) for name, _, want in rows]
    assert all("toward" not in road and "toward_calm" not in road for road in roads)


@pytest.mark.parametrize(("headers", "hosted", "editable"), [
    ({}, False, True),
    ({"X-Forwarded-For": "127.0.0.1"}, False, False),
    ({}, True, False),
])
def test_empty_dashboard_offers_setup_only_when_its_request_can_edit(home, monkeypatch, headers, hosted, editable):
    c, _ = home
    if hosted:
        monkeypatch.setenv("RAILWAY_ENVIRONMENT", "test")
    response = c.get("/", base_url=BASE, headers=headers)
    assert response.status_code == 200
    app_view = json.loads(re.search(r"window\.APP = (.*?);</script>", response.get_data(as_text=True))[1])
    assert app_view["state"] == "empty"
    assert app_view["setup_edit"] is editable


def save(c, state, **kw):
    data = {
        "revision": state["revision"],
        "setup_nonce": state["nonce"],
        "profiles": ["toddler"],
        "appliances": [],
    }
    data.update(kw.pop("data", {}))
    return c.post(
        "/api/onboarding/home",
        base_url=BASE,
        json=data,
        headers=kw.pop("headers", ORIGIN),
        **kw,
    )


def test_browser_saves_once_and_polls_without_issuing_forms(home):
    c, path = home
    state = bootstrap(c)
    before = len(server.token_state.nonces)
    for _ in range(3):
        status = c.get("/api/onboarding", base_url=BASE).get_json()
        assert "nonce" not in status
    assert len(server.token_state.nonces) == before
    response = save(c, state)
    assert (
        response.status_code == 200
        and config.load_config(os.environ).profiles["toddler"]
    )
    assert save(c, state).status_code == 403
    assert len(config.backups(path)) == 1
    assert (path.parent / "onboarding-state.json").stat().st_mode & 0o777 == 0o600
    assert c.get("/api/onboarding", base_url=BASE).get_json()["progress"][
        "profiles_answered"
    ]


@pytest.mark.parametrize("mode", ["no_token", "demo"])
def test_onboarding_responses_forbid_storage_in_home_and_demo(home, monkeypatch, mode):
    client, _ = home
    monkeypatch.setattr(server, "MODE", mode)
    status = client.get("/api/onboarding", base_url=BASE)
    assert status.status_code == 200
    assert status.headers["Cache-Control"] == "no-store"
    refused = client.post("/api/onboarding/location", base_url=BASE, json={})
    assert refused.status_code == 403
    assert refused.headers["Cache-Control"] == "no-store"


@pytest.mark.parametrize(
    "kwargs",
    [
        {"headers": {"Origin": "https://other.test"}},
        {"headers": {**ORIGIN, "X-Forwarded-For": "127.0.0.1"}},
        {"environ_overrides": {"REMOTE_ADDR": "192.168.1.4"}},
    ],
)
def test_foreign_writes_do_not_touch_settings(home, kwargs):
    c, path = home
    state = bootstrap(c)
    before = path.read_bytes()
    assert save(c, state, **kwargs).status_code == 403
    assert path.read_bytes() == before and not config.backups(path)


def test_stale_revision_keeps_newer_file_and_draft(home):
    c, path = home
    state = bootstrap(c)
    path.write_text(SEED.replace('temp_unit = "C"', 'temp_unit = "F"'))
    assert save(c, state).status_code == 409
    assert config.load_config(os.environ).temp_unit == "F" and not config.backups(path)


def test_runtime_apply_failure_restores_file_and_config(home, monkeypatch):
    c, path = home
    state = bootstrap(c)
    before = server.CFG
    apply = server.use_config

    def fail_once(cfg):
        if cfg.profiles["toddler"]:
            raise RuntimeError("apply failed")
        return apply(cfg)

    monkeypatch.setattr(server, "use_config", fail_once)
    assert save(c, state).status_code == 500
    assert path.read_text() == SEED and server.CFG == before


def test_configured_symlink_cannot_be_rebound(home, monkeypatch, tmp_path):
    c, path = home
    link = tmp_path / "linked.toml"
    link.symlink_to(path)
    monkeypatch.setattr(server, "ONBOARDING_PATH", link)
    assert save(c, bootstrap(c)).status_code == 200
    other = tmp_path / "other.toml"
    other.write_text(SEED)
    state = bootstrap(c)
    link.unlink()
    link.symlink_to(other)
    assert save(c, state).status_code == 403
    assert other.read_text() == SEED


def test_metadata_failure_does_not_undo_saved_settings(home, monkeypatch):
    from app import onboarding

    c, path = home
    state = bootstrap(c)

    def fail(*args):
        raise OSError("not writable")

    monkeypatch.setattr(onboarding, "write_progress", fail)
    response = save(c, state)
    assert response.status_code == 200 and response.get_json()["notice"]
    assert config.load_config(os.environ).profiles["toddler"]


@pytest.mark.parametrize("marker", server.token_setup.HOSTED_MARKERS)
def test_hosted_marker_refuses_browser_mutation(home, monkeypatch, marker):
    c, path = home
    state = bootstrap(c)
    monkeypatch.setenv(marker, "")
    assert save(c, state).status_code == 403 and path.read_text() == SEED


def test_invalid_selection_and_expired_form_keep_the_file(home):
    c, path = home
    state = bootstrap(c)
    assert save(c, state, data={"profiles": ["invented"]}).status_code == 400
    assert path.read_text() == SEED and not config.backups(path)
    state = bootstrap(c)
    owner, origin, _ = server.token_state.nonces[state["nonce"]]
    server.token_state.nonces[state["nonce"]] = (owner, origin, 0)
    assert save(c, state).status_code == 403
    assert path.read_text() == SEED


def test_progress_keeps_only_workflow_fields_and_recovers_from_bad_json(tmp_path):
    from app import onboarding

    path = tmp_path / "onboarding-state.json"
    onboarding.write_progress(
        path,
        {
            "last_step": "profiles",
            "address": "never store",
            "profiles_answered": True,
            "skipped": ["location", "bad"],
        },
    )
    assert onboarding.read_progress(path) == {
        "last_step": "profiles",
        "profiles_answered": True,
        "skipped": ["location"],
    }
    path.write_text("{broken")
    assert onboarding.read_progress(path) == {}


@pytest.mark.parametrize("nonce", [{}, [], None, 4])
def test_malformed_save_nonce_is_refused_without_mutation(home, nonce):
    c, path = home
    state = bootstrap(c)
    assert save(c, state, data={"setup_nonce": nonce}).status_code == 403
    assert path.read_text() == SEED


def test_settings_backups_retain_permissions_and_only_five(tmp_path):
    path = tmp_path / "config.toml"
    path.write_text(SEED)
    path.chmod(0o640)
    for value in range(800, 807):
        config.edit(
            path,
            config.revision(path),
            lambda text: config.set_keys(text, "limits", {"co2": value}),
        )
    assert len(config.backups(path)) == 5
    assert path.stat().st_mode & 0o777 == 0o640


def test_replace_failure_keeps_running_settings(home, monkeypatch):
    c, path = home
    state = bootstrap(c)
    before = server.CFG

    def fail(*args):
        raise OSError("disk failure")

    monkeypatch.setattr(config, "replace_text", fail)
    assert save(c, state).status_code == 400
    assert path.read_text() == SEED and server.CFG == before


def test_suggestions_are_browser_bound_and_never_save_or_issue_forms(home, monkeypatch):
    from app import place_lookup
    from app import onboarding
    from test_place_lookup import feature

    c, path = home
    state = bootstrap(c)
    monkeypatch.setattr(
        place_lookup, "http_get_json", lambda *args: {"features": [feature()]}
    )
    monkeypatch.setattr(server, "LOOKUP_NEXT_AT", 0)
    before = len(server.token_state.nonces)
    response = c.post(
        "/api/onboarding/location/suggestions",
        base_url=BASE,
        json={"query": "Times Square"},
        headers=ORIGIN,
    )
    assert response.status_code == 200
    suggestion = response.get_json()["suggestions"][0]
    assert set(suggestion) == {"id", "label"}
    assert "lat" not in json.dumps(suggestion) and "lon" not in json.dumps(suggestion)
    assert path.read_text() == SEED and len(server.token_state.nonces) == before
    other = server.app.test_client()
    second = bootstrap(other)
    response = other.post(
        "/api/onboarding/location",
        base_url=BASE,
        json={
            "suggestion_id": suggestion["id"],
            "query": suggestion["label"],
            "revision": second["revision"],
            "setup_nonce": second["nonce"],
        },
        headers=ORIGIN,
    )
    assert response.status_code == 400 and path.read_text() == SEED


def test_location_save_keeps_household_and_exact_point_only_in_local_form(
    home, monkeypatch
):
    from app import place_lookup

    c, path = home
    state = bootstrap(c)
    place = place_lookup.ResolvedPlace(
        40.7581,
        -73.9858,
        "Manhattan",
        "Photon",
        "Manhattan, New York, US",
        "US",
        zip="10036",
        region="New York",
        timezone="America/New_York",
    )
    monkeypatch.setattr(place_lookup, "resolve_address", lambda *args, **kw: place)
    monkeypatch.setattr(server, "LOOKUP_NEXT_AT", 0)
    calls = []

    def roads(p, previous, **kw):
        calls.append((previous, kw["expected_location"]))
        return server.road_data.SetupResult("not_built")

    monkeypatch.setattr(server.road_data, "setup_roads", roads)
    response = c.post(
        "/api/onboarding/location",
        base_url=BASE,
        json={
            "query": "Times Square, New York",
            "revision": state["revision"],
            "setup_nonce": state["nonce"],
        },
        headers=ORIGIN,
    )
    assert response.status_code == 200
    assert (
        response.get_json()["place"]["lat"] == 40.76
        and response.get_json()["place"]["lon"] == -73.99
    )
    assert response.headers["Cache-Control"] == "no-store"
    assert response.get_json()["_private_point"] == [-73.9858, 40.7581]
    assert bootstrap(c)["_private_point"] == [-73.9858, 40.7581]
    assert "40.7581" not in c.get('/api/onboarding', base_url=BASE).get_data(as_text=True)
    for headers in ({"X-Forwarded-For": "100.64.0.1"}, {}):
        url = BASE if headers else "http://example.test:5555"
        page = c.get('/setup', base_url=url, headers=headers).get_data(as_text=True)
        assert "40.7581" not in page and '"_private_point"' not in page
    assert "lat = 40.7581" in path.read_text() and 'temp_unit = "C"' in path.read_text()
    assert "# retain this note" in path.read_text() and calls == [(None, ((40.7581, -73.9858), "US"))]


@pytest.mark.parametrize(("old_lat", "old_country"), [(0.0, "GB"), (0.0001, "US"), (0.01, "GB")],
                         ids=["country-only", "point-only", "point-and-country"])
@pytest.mark.parametrize("pause", ["before-read", "during-lookup"])
def test_overlapping_location_saves_keep_the_newer_roads(home, monkeypatch, old_lat, old_country, pause):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event
    from types import SimpleNamespace
    import tomllib

    from app import place_lookup
    from app import prepared_catalog
    from app import road_store
    from app.roads import RoadFile

    c, path = home
    places = {
        "first": place_lookup.ResolvedPlace(old_lat, 0.0, "First", "Photon", "First", old_country, timezone="UTC"),
        "second": place_lookup.ResolvedPlace(0.0, 0.0, "Second", "Photon", "Second", "US", timezone="UTC"),
    }
    first_location = ((old_lat, 0.0), old_country)
    second_location = ((0.0, 0.0), "US")
    monkeypatch.setattr(place_lookup, "resolve_address", places.__getitem__)
    monkeypatch.setattr(place_lookup, "GEOCODER_MIN_INTERVAL_MS", 0)
    monkeypatch.setattr(server, "LOOKUP_NEXT_AT", 0)
    road = {"type": "Feature", "properties": {"g": "new-road", "c": "trunk"},
            "geometry": {"type": "LineString", "coordinates": [[0.002, -0.005], [0.002, 0.005]]}}
    archive = path.parent / "fixture.sqlite"
    road_store.write_roads(archive, RoadFile("fixture", "US", {"new-road": {"name": "New Road"}}, [road]), "fixture")
    monkeypatch.setattr(prepared_catalog, "release_document", lambda *args: {})
    monkeypatch.setattr(prepared_catalog, "ensure_archive", lambda *args: archive)
    paused, resume = Event(), Event()
    used = []

    def wait_for_new_save():
        paused.set()
        assert resume.wait(5), "new location save did not finish"

    def select(doc, point, country):
        used.append((point, country))
        if (point, country) == first_location and pause == "during-lookup":
            wait_for_new_save()
        return SimpleNamespace(center=point), "", {"file": "fixture.sqlite"} if (point, country) == second_location else None

    monkeypatch.setattr(prepared_catalog, "select", select)
    setup_roads = server.road_data.setup_roads

    def lookup(*args, **kwargs):
        if kwargs.get("expected_location") == first_location and pause == "before-read":
            wait_for_new_save()
        return setup_roads(*args, **kwargs)

    monkeypatch.setattr(server.road_data, "setup_roads", lookup)

    def save(client, name):
        state = bootstrap(client)
        return client.post("/api/onboarding/location", base_url=BASE, headers=ORIGIN,
                           json={"query": name, "revision": state["revision"], "setup_nonce": state["nonce"]})

    with ThreadPoolExecutor(max_workers=1) as pool:
        first = pool.submit(save, c, "first")
        try:
            assert paused.wait(5), "first location save did not reach the lookup"
            newer = save(server.app.test_client(), "second")
            assert newer.status_code == 200 and newer.get_json()["road_lookup"] == "written"
        finally:
            resume.set()
        stale = first.result(timeout=5)

    saved = tomllib.loads(path.read_text())
    assert saved["place"]["name"] == "Second"
    assert [road["name"] for road in saved.get("roads", [])] == ["New Road"]
    assert stale.status_code == 409
    assert server.road_data.read_outcome(path.parent / "road-data") == "found"
    if pause == "during-lookup":
        assert used == [first_location, second_location]
    else:
        assert used == [second_location]


def test_indoor_only_location_uses_the_shared_measured_outdoor_selection(home, monkeypatch):
    from app import place_lookup, publicmap
    from datetime import datetime, timezone
    c,path=home
    path.write_text(config.set_keys(SEED,'place',{'indoor':'Bedroom','indoor_serial':'aabbccddeeff'}))
    server.use_config(config.load_config(os.environ))
    state=bootstrap(c)
    place=place_lookup.ResolvedPlace(40.7581,-73.9858,'Manhattan','Photon','Manhattan, New York, US','US',timezone='America/New_York')
    monkeypatch.setattr(place_lookup,'resolve_address',lambda *a,**k:place)
    monkeypatch.setattr(server,'LOOKUP_NEXT_AT',0)
    monkeypatch.setattr(server.road_data,'setup_roads',lambda *a,**k:server.road_data.SetupResult('not_built'))
    calls=[]
    def area(lat,lon,km):
        calls.append((lat,lon))
        return [{'locationId':9001,'latitude':40.759,'longitude':-73.986,'pm02_corrected':4,'timestamp':datetime.now(timezone.utc).isoformat()}]
    monkeypatch.setattr(publicmap,'fetch_area',area)
    answer=c.post('/api/onboarding/location',base_url=BASE,headers=ORIGIN,
                  json={'query':'Times Square, New York','revision':state['revision'],'setup_nonce':state['nonce']})
    assert answer.status_code==200
    assert config.load_config({'CONFIG_FILE':str(path)}).outdoor_from==9001
    assert calls==[(40.76,-73.99)]


def test_browser_expiry_plan_keeps_current_indoor_warning_without_another_source_read(home,canned,monkeypatch):
    from datetime import datetime,timedelta,timezone
    from app import sources
    c,path=home
    text=config.set_keys(SEED,'place',{'indoor':'Bedroom','indoor_id':7001,'outdoor':'Porch','outdoor_id':7002})
    text=config.set_keys(text,'profiles',{key:key=='over65' for key in config.PROFILES})
    path.write_text(text);server.use_config(config.load_config(os.environ))
    now=datetime(2026,11,29,18,tzinfo=timezone.utc)
    monkeypatch.setattr(sources,'local_now',lambda:now)
    weather=sources.get_open_meteo_data();calls=[]
    monkeypatch.setattr(sources,'get_open_meteo_data',lambda *a,**k:calls.append('weather') or weather)
    payload={'format':'read','indoor_location_id':7001,'outdoor_location_id':7002,
             'indoor_at':now.isoformat(),'outdoor_at':(now-timedelta(seconds=599)).isoformat(),
             'indoor_via':'cloud','outdoor_via':'cloud','indoor_co2':600,'indoor_humidity':45,
             'indoor_temp_c':29,'indoor_pm25':4,'outdoor_temp_c':17,'outdoor_humidity':45,'outdoor_pm25':4}
    baseline=c.post('/api/analyze',base_url=BASE,json=payload).get_json()
    ordinary_calls=len(calls);calls.clear()
    planned=c.post('/api/analyze',base_url=BASE,json={**payload,'expiry_updates':True}).get_json()
    assert len(calls)==ordinary_calls
    assert 'summary_updates' not in baseline
    assert len(planned['summary_updates'])==2
    first,last=planned['summary_updates']
    assert datetime.fromisoformat(first['at'])==now+timedelta(seconds=1)
    heat=next(item for item in first['summary']['items'] if item['id']=='indoor_temp')
    assert heat['action']['text']=='Cool the room' and 'Opening a window can help' not in heat['why']
    assert first['status']=='warn' and first['summary']['all_clear'] is False
    assert last['summary']['expired'] and not last['summary']['all_clear']


def test_reloaded_form_reads_file_choices_and_revision_together(home):
    c,path=home
    path.write_text(SEED.replace('toddler = false','toddler = true').replace('temp_unit = "C"','temp_unit = "F"'))
    state=bootstrap(c)
    assert state['profiles']['toddler'] is True and state['temp_unit']=='F'
    assert state['revision']==config.revision(path)


def test_new_rules_use_cloud_row_metadata_in_page_tools_and_alerts_without_saving(home, canned, monkeypatch):
    from app import agent_tools
    from app import alerts
    from app import sources
    from datetime import datetime, timezone
    c, path = home
    text = config.set_keys(SEED, 'place', {'indoor': 'Bedroom', 'indoor_id': 7001, 'outdoor': 'Porch', 'outdoor_id': 7002})
    text = config.set_keys(text, 'profiles', {key: key in ('asthma', 'over65') for key in config.PROFILES})
    path.write_text(text)
    server.use_config(config.load_config(os.environ))
    now = datetime(2026, 11, 29, 18, tzinfo=timezone.utc)
    monkeypatch.setattr(server, 'MODE', 'live')
    monkeypatch.setattr(sources, 'local_now', lambda: now)
    rows = [{'locationType':kind, 'locationId':mid, 'timestamp':now.isoformat(), 'atmp':temp,
             'rco2':600, 'rhum':45, 'pm02_corrected':pm} for kind,mid,temp,pm in [('indoor',7001,29,22),('outdoor',7002,18,4)]]
    monkeypatch.setattr(sources, 'current_rows', lambda force=False: (rows, {'state':'fresh','age':0}))
    seen=[]
    def fetch(route, body=None):
        if route == '/api/current':
            return c.get(route, base_url=BASE).get_json()
        seen.append(body)
        return c.post(route, base_url=BASE, json=body).get_json()
    got=agent_tools.read_now(fetch)
    payload=seen[-1]
    assert payload['indoor_at']==now.isoformat() and payload['indoor_via']=='cloud' and payload['indoor_temp_c']==29
    assert got['read']['summary']['incomplete']==[]
    ids=[item['id'] for item in got['read']['summary']['items']]
    assert ids[:2]==['indoor_temp','indoor_pm']
    alert,offline,_=alerts.read_items(fetch,now)
    assert not offline and [item['id'] for item in alert]==ids
    bad=c.post('/api/analyze',base_url=BASE,json={**payload,'indoor_pm25':True,'indoor_at':None,'profiles':['runner']}).get_json()
    assert bad['summary']['incomplete']==['indoor_temp','indoor_pm'] and bad['summary']['all_clear'] is False
    assert bad['status'] != 'good' and 'Every reading is inside' not in bad['why']
    assert path.read_text()==text
