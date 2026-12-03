"""Manual monitor saves use temporary homes and canned device replies only."""
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

from app import config
from app import localnet
from app import onboarding
from app import phrases
import server
from app import sources
from test_localnet import PAYLOAD, SERIAL
from test_onboarding import home, bootstrap, BASE, ORIGIN, SEED  # noqa: F401

OUT_SERIAL = '84fce600000b'
FOUND = localnet.Found(SERIAL, 'I-9PSL', '3.7.1', '192.168.1.20', 80, 'manual')
OUT_FOUND = localnet.Found(OUT_SERIAL, 'O-1PST', '3.7.1', '192.168.1.21', 80, 'manual')
OUT_PAYLOAD = {**PAYLOAD, 'serialno': OUT_SERIAL, 'model': 'O-1PST', 'pm02Compensated': 3.2}


def test_monitor_patch_preserves_other_settings_and_uses_account_match_defaults():
    text = onboarding.monitor_patch(SEED, FOUND)
    cfg = config.load_config({'CONFIG_TOML': text})
    assert cfg.place.indoor_serial == SERIAL
    assert cfg.place.indoor == phrases.PLACE_DEFAULTS['indoor']
    assert cfg.place.indoor_id is None and cfg.place.indoor_host is None
    assert '# retain this note' in text and '192.168' not in text
    text = onboarding.monitor_patch(text, OUT_FOUND)
    cfg = config.load_config({'CONFIG_TOML': text})
    assert cfg.place.indoor_serial == SERIAL and cfg.place.outdoor_serial == OUT_SERIAL
    assert cfg.place.outdoor == phrases.PLACE_DEFAULTS['outdoor']


def test_monitor_patch_same_serial_keeps_room_and_cloud_id():
    text = config.set_monitor_keys(SEED, {'indoor': {'indoor': 'Bedroom', 'indoor_serial': SERIAL, 'indoor_id': 7001}})
    assert onboarding.monitor_patch(text, FOUND) == text


@pytest.mark.parametrize('values', [
    {'indoor': {'indoor': 'Bedroom', 'indoor_serial': '112233445566'}},
    {'indoor': {'indoor': 'Bedroom', 'indoor_id': 7001}},
    {'outdoor': {'outdoor': 'Porch', 'outdoor_serial': SERIAL}},
])
def test_monitor_patch_never_replaces_a_selected_kind_or_duplicates_identity(values):
    text = config.set_monitor_keys(SEED, values)
    with pytest.raises(onboarding.MonitorSelectionError):
        onboarding.monitor_patch(text, FOUND)


def test_monitor_patch_adds_existing_outdoor_default_only_if_needed():
    text = config.set_keys(SEED, 'place', {'name': 'Sample area', 'lat': 40.75, 'lon': -73.98})
    assert config.load_config({'CONFIG_TOML': onboarding.monitor_patch(text, FOUND)}).outdoor_from == 'area'
    assert config.load_config({'CONFIG_TOML': onboarding.monitor_patch(text, FOUND, outdoor_source=9001)}).outdoor_from == 9001
    text = config.set_keys(text, 'sources', {'outdoor_from': 'model'})
    assert config.load_config({'CONFIG_TOML': onboarding.monitor_patch(text, FOUND, outdoor_source=9001)}).outdoor_from == 'model'


class SavedPoller:
    def __init__(self):
        self.monitors = []
        self.rows = {}

    def use(self, monitors):
        self.monitors = monitors

    def connect(self, found, payload):
        mon = next(mon for mon in self.monitors if mon.serial == found.serial)
        self.rows[mon.kind] = localnet.map_reading(payload, mon, datetime.now(timezone.utc))
        return True

    def latest(self, kind):
        return self.rows.get(kind)

    def state(self, kind):
        return 'local' if kind in self.rows else 'stale'

    def others(self):
        return {}


@pytest.fixture
def manual(home, monkeypatch):
    c, path = home
    poller = SavedPoller()
    monkeypatch.setattr(server, 'POLLER', poller)
    monkeypatch.setattr(server, 'STORE', None)
    monkeypatch.setattr(server, 'TOKEN', '')
    monkeypatch.setattr(sources, '_cache', {})
    monkeypatch.setattr(sources, 'start_fill', lambda *a: None)
    monkeypatch.setattr(server, 'start_alerts', lambda: None)
    seen = []

    def probe(address):
        assert not server.token_state.lock._is_owned()
        seen.append(address)
        return (OUT_FOUND, OUT_PAYLOAD) if address == 'balcony.local' else (FOUND, PAYLOAD)

    monkeypatch.setattr(localnet, 'probe_address', probe)
    return c, path, poller, seen


def connect(c, state, address='room.local'):
    return c.post('/api/onboarding/monitor', base_url=BASE, headers=ORIGIN,
                  json={'setup_nonce': state['nonce'], 'revision': state['revision'], 'address': address})


def test_real_projection_and_second_connection_preserve_first_monitor(manual):
    c, path, poller, seen = manual
    state = bootstrap(c)
    assert state['capabilities']['manual_monitor'] is True
    response = connect(c, state)
    assert response.status_code == 200
    state = response.get_json()
    assert state['monitors'][0]['metric']['value'] == 612
    assert state['monitors'][0]['name'] == 'Indoor monitor'
    assert state['monitors'][0]['via'] == 'local'
    assert server.MODE == 'local' and seen == ['room.local']
    assert config.load_config({'CONFIG_FILE': str(path)}).place.indoor_serial == SERIAL
    assert len(config.backups(path)) == 1
    response = connect(c, state, 'balcony.local')
    assert response.status_code == 200
    state = response.get_json()
    assert [row['kind'] for row in state['monitors']] == ['indoor', 'outdoor']
    assert poller.latest('indoor')['rco2'] == 612
    assert state['monitors'][1]['metric']['value'] == 3.2
    assert not any(secret in response.get_data(as_text=True) for secret in (SERIAL, OUT_SERIAL, '192.168.1.'))


def test_bad_form_or_environment_never_probes(manual, monkeypatch):
    c, path, poller, seen = manual
    state = bootstrap(c)
    wrong = c.post('/api/onboarding/monitor', base_url=BASE,
                   json={'setup_nonce': state['nonce'], 'revision': state['revision'], 'address': 'room.local'},
                   headers={'Origin': 'https://elsewhere.invalid'})
    assert wrong.status_code == 403 and seen == []
    monkeypatch.setattr(localnet, 'environment_blocker', lambda: 'container')
    assert bootstrap(c)['capabilities']['manual_monitor'] is False
    assert connect(c, state).status_code == 403 and seen == []
    assert path.read_text() == SEED


def test_probe_failure_keeps_config_and_replaces_consumed_nonce(manual, monkeypatch):
    c, path, poller, seen = manual
    state = bootstrap(c)

    def fail(address):
        raise localnet.LocalReadError('Could not read a monitor at that address.')

    monkeypatch.setattr(localnet, 'probe_address', fail)
    response = connect(c, state)
    assert response.status_code == 400
    assert response.get_json()['nonce'] != state['nonce']
    assert path.read_text() == SEED and not config.backups(path)
    assert poller.rows == {}


def test_stale_revision_and_nonce_replay_never_save_a_probe(manual):
    c, path, poller, seen = manual
    state = bootstrap(c)
    path.write_text(SEED + '\n# another change\n')
    response = connect(c, state)
    assert response.status_code == 409 and poller.rows == {}
    assert not config.backups(path)
    assert connect(c, state).status_code == 403


def test_an_edit_during_probe_is_rechecked_before_saving(manual, monkeypatch):
    c, path, poller, seen = manual
    state = bootstrap(c)
    changed = SEED + '\n# changed during the read\n'

    def probe(address):
        assert not server.token_state.lock._is_owned()
        path.write_text(changed)
        return FOUND, PAYLOAD

    monkeypatch.setattr(localnet, 'probe_address', probe)
    assert connect(c, state).status_code == 409
    assert path.read_text() == changed and not config.backups(path) and poller.rows == {}


def test_occupied_kind_refusal_is_not_a_revision_conflict(manual):
    c, path, poller, seen = manual
    text = config.set_monitor_keys(SEED, {'indoor': {'indoor': 'Bedroom', 'indoor_serial': '112233445566'}})
    path.write_text(text)
    server.use_config(config.load_config({'CONFIG_FILE': str(path)}))
    response = connect(c, bootstrap(c))
    assert response.status_code == 422 and path.read_text() == text and poller.rows == {}


def test_outdoor_lookup_is_outside_save_lock_and_uses_existing_source_policy(manual, monkeypatch):
    c, path, poller, seen = manual
    path.write_text(config.set_keys(SEED, 'place', {'name': 'Sample area', 'lat': 40.75, 'lon': -73.98}))
    server.use_config(config.load_config({'CONFIG_FILE': str(path)}))
    calls = []

    def select(lat, lon):
        assert not server.token_state.lock._is_owned()
        calls.append((lat, lon))
        return 9001

    monkeypatch.setattr(server.publicmap, 'select_outdoor_source', select)
    assert connect(c, bootstrap(c)).status_code == 200
    assert calls and config.load_config({'CONFIG_FILE': str(path)}).outdoor_from == 9001


def test_name_only_setup_keeps_the_room_name_when_identified():
    text = config.set_monitor_keys(SEED, {'indoor': {'indoor': 'Office'}})
    cfg = config.load_config({'CONFIG_TOML': onboarding.monitor_patch(text, FOUND)})
    assert cfg.place.indoor == 'Office' and cfg.place.indoor_serial == SERIAL


def test_fixed_home_server_endpoint_cannot_be_silently_replaced():
    text = config.set_monitor_keys(SEED, {'indoor': {'indoor': 'Office', 'indoor_serial': SERIAL,
                                                    'indoor_host': '192.168.1.80'}})
    with pytest.raises(onboarding.MonitorSelectionError):
        onboarding.monitor_patch(text, FOUND)


@pytest.mark.parametrize('host', ['192.168.1.20', '192.168.1.20:80'])
def test_reconnecting_the_same_fixed_home_server_endpoint_keeps_config(host):
    text = config.set_monitor_keys(SEED, {'indoor': {'indoor': 'Office', 'indoor_serial': SERIAL, 'indoor_host': host}})
    assert onboarding.monitor_patch(text, FOUND) == text


def test_unreadable_settings_do_not_offer_manual_connection(manual):
    c, path, poller, seen = manual
    path.write_text('[broken')
    state = bootstrap(c)
    assert state['capabilities']['edit'] is False
    assert state['capabilities']['manual_monitor'] is False
    assert 'nonce' not in state


def token_account(monkeypatch, rows):
    monkeypatch.setattr(server, 'TOKEN', 'synthetic-loaded-token')
    monkeypatch.setattr(sources, '_cache', {'ag:current': (0, rows)})
    monkeypatch.setattr(server, 'ACCOUNT_MATCH', {'matching': 'choice_needed', 'candidates': sources.account_candidates(rows)})


def test_manual_identity_resolves_loaded_account_ambiguity_immediately(manual, monkeypatch):
    c, path, poller, seen = manual
    rows = [{'locationId': 7001, 'locationName': 'Bedroom', 'locationType': 'indoor', 'serialno': SERIAL},
            {'locationId': 7003, 'locationName': 'Office', 'locationType': 'indoor', 'serialno': '112233445566'}]
    token_account(monkeypatch, rows)
    response = connect(c, bootstrap(c))
    assert response.status_code == 200
    state = response.get_json()
    cfg = config.load_config({'CONFIG_FILE': str(path)})
    assert cfg.place.indoor_id == 7001 and cfg.place.indoor == 'Bedroom'
    assert poller.latest('indoor')['locationId'] == 7001
    assert state['token']['matching'] == 'ready' and not state['token']['candidates']


def test_named_other_room_keeps_unresolved_account_choices(manual, monkeypatch):
    c, path, poller, seen = manual
    path.write_text(config.set_monitor_keys(SEED, {'outdoor': {'outdoor': 'Garden'}}))
    server.use_config(config.load_config({'CONFIG_FILE': str(path)}))
    token_account(monkeypatch, [
        {'locationId': 7001, 'locationName': 'Bedroom', 'locationType': 'indoor', 'serialno': SERIAL},
        {'locationId': 7002, 'locationName': 'Garden', 'locationType': 'outdoor', 'serialno': OUT_SERIAL},
        {'locationId': 7004, 'locationName': 'Porch', 'locationType': 'outdoor', 'serialno': '112233445566'},
    ])
    response = connect(c, bootstrap(c))
    assert response.status_code == 200
    assert response.get_json()['token']['matching'] == 'choice_needed'
    assert len(response.get_json()['token']['candidates']) == 2


def test_known_account_nonmember_cannot_be_selected_then_replaced_on_restart(manual, monkeypatch):
    c, path, poller, seen = manual
    token_account(monkeypatch, [{'locationId': 7003, 'locationName': 'Office', 'locationType': 'indoor', 'serialno': '112233445566'}])
    assert connect(c, bootstrap(c)).status_code == 422
    assert path.read_text() == SEED and poller.rows == {}


def test_ambiguous_cloud_identity_never_guesses_an_id(manual, monkeypatch):
    c, path, poller, seen = manual
    token_account(monkeypatch, [{'locationId': mid, 'locationName': 'Bedroom', 'locationType': 'indoor', 'serialno': SERIAL}
                               for mid in (7001, 7003)])
    assert connect(c, bootstrap(c)).status_code == 422
    assert path.read_text() == SEED


def test_unverified_account_history_is_reported_as_pending_local_access(manual, monkeypatch):
    c, path, poller, seen = manual
    token_account(monkeypatch, [{'locationId': 7001, 'locationName': 'Bedroom', 'locationType': 'indoor'}])
    response = connect(c, bootstrap(c))
    assert response.status_code == 200
    assert config.load_config({'CONFIG_FILE': str(path)}).place.indoor_id is None
    assert response.get_json()['token']['matching'] == 'partial'
    assert 'history' in response.get_json()['token']['notice']


def test_unselected_unknown_account_kind_does_not_break_manual_save(manual, monkeypatch):
    c, path, poller, seen = manual
    token_account(monkeypatch, [{'locationId': 7001, 'locationName': 'Bedroom', 'locationType': 'indoor', 'serialno': SERIAL},
                               {'locationId': 7004, 'locationName': 'Portable monitor'}])
    response = connect(c, bootstrap(c))
    assert response.status_code == 200
    assert config.load_config({'CONFIG_FILE': str(path)}).place.indoor_id == 7001


def test_verified_cloud_selection_can_gain_local_access_without_losing_its_identity(manual, monkeypatch):
    c, path, poller, seen = manual
    path.write_text(config.set_monitor_keys(SEED, {'indoor': {'indoor': 'Bedroom', 'indoor_id': 7001}}))
    server.use_config(config.load_config({'CONFIG_FILE': str(path)}))
    token_account(monkeypatch, [{'locationId': 7001, 'locationName': 'Bedroom', 'locationType': 'indoor', 'serialno': SERIAL}])
    response = connect(c, bootstrap(c))
    assert response.status_code == 200
    cfg = config.load_config({'CONFIG_FILE': str(path)})
    assert cfg.place.indoor_id == 7001 and cfg.place.indoor_serial == SERIAL and cfg.place.indoor == 'Bedroom'


def test_connect_rechecks_environment_after_read(manual, monkeypatch):
    c, path, poller, seen = manual
    state = bootstrap(c)

    def probe(address):
        monkeypatch.setattr(localnet, 'environment_blocker', lambda: 'hosted')
        return FOUND, PAYLOAD

    monkeypatch.setattr(localnet, 'probe_address', probe)
    assert connect(c, state).status_code == 403
    assert path.read_text() == SEED and poller.rows == {}


def test_failed_runtime_apply_restores_saved_file(manual, monkeypatch):
    c, path, poller, seen = manual
    state = bootstrap(c)
    original_apply = server.use_config

    def refuse_new_config(cfg):
        if cfg.place.indoor_serial == SERIAL:
            raise RuntimeError('synthetic apply failure')
        original_apply(cfg)

    monkeypatch.setattr(server, 'use_config', refuse_new_config)
    assert connect(c, state).status_code == 500
    assert path.read_text() == SEED and server.CFG.place.indoor_serial is None
    assert poller.rows == {}


def test_saved_monitor_survives_followup_failure_with_an_honest_notice(manual, monkeypatch):
    c, path, poller, seen = manual

    def fail(*args):
        raise OSError('synthetic history failure')

    monkeypatch.setattr(poller, 'connect', fail)
    response = connect(c, bootstrap(c))
    assert response.status_code == 200
    assert 'settings saved' in response.get_json()['notice']
    assert config.load_config({'CONFIG_FILE': str(path)}).place.indoor_serial == SERIAL


def test_first_poller_receives_confirmed_row_before_thread_start(manual, monkeypatch, tmp_path):
    from app import address_memory
    from app import history_store
    c, path, old_poller, seen = manual
    monkeypatch.setattr(server, 'POLLER', None)
    events = []

    class FirstPoller(SavedPoller):
        def __init__(self, monitors, **kwargs):
            super().__init__()
            self.use(monitors)

        def connect(self, found, payload):
            events.append('seed')
            return super().connect(found, payload)

        def start(self):
            assert self.latest('indoor')['rco2'] == 612
            events.append('start')

    monkeypatch.setattr(localnet, 'Poller', FirstPoller)
    monkeypatch.setattr(history_store, 'HistoryStore', lambda path: None)
    monkeypatch.setattr(address_memory, 'default_path', lambda: tmp_path / 'addresses')
    assert connect(c, bootstrap(c)).status_code == 200
    assert events == ['seed', 'start']
