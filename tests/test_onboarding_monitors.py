"""Monitor setup uses existing observations, guarded token entry and real history state."""
from datetime import datetime, timedelta, timezone
import pytest
from app import config
from app import onboarding
from app import sources
import server
from test_onboarding import home, bootstrap, BASE, ORIGIN  # noqa: F401

NOW=datetime.now(timezone.utc)
TEXT='''[place]
timezone="UTC"
indoor="Bedroom"
indoor_id=7001
outdoor="Porch"
outdoor_id=7002
[profiles]
toddler=false
sinus=false
runner=false
'''
ROWS=[{'locationId':7001,'locationType':'indoor','locationName':'Bedroom','serialno':'aabbccddeeff','model':'I-9PSL',
       'timestamp':NOW.isoformat(),'rco2_corrected':1250,'pm02_corrected':4,'via':'local','host':'192.168.1.20'},
      {'locationId':7002,'locationType':'outdoor','locationName':'Porch','model':'O-1PST',
       'timestamp':NOW.isoformat(),'pm02_corrected':22,'via':'cloud'}]


def test_monitor_projection_keeps_identity_source_and_available_metric_together():
    cfg=config.load_config({'CONFIG_TOML':TEXT})
    rows=onboarding.monitor_rows(cfg,ROWS+[{'locationId':7999,'locationType':'indoor','rco2':600}])
    assert [row['kind'] for row in rows]==['indoor','outdoor']
    assert rows[0]['metric']=={'key':'co2','value':1250,'unit':'ppm'}
    assert rows[0]['detected'] is True and rows[1]['detected'] is False
    assert rows[1]['metric']['value']==22 and rows[1]['via']=='cloud'
    assert not any(secret in repr(rows) for secret in ('aabbccddeeff','192.168.1.20'))
    assert onboarding.monitor_rows(cfg,[])[0]['metric'] is None
    assert onboarding.monitor_rows(cfg,[{**ROWS[0],'stale':True}])[0]['detected'] is False
    assert onboarding.monitor_rows(config.load_config({'CONFIG_TOML':'[place]\ntimezone="UTC"'}),ROWS)==[]
    from types import SimpleNamespace
    selected=config.load_config({'CONFIG_TOML':TEXT.replace('indoor_id=7001','indoor_id=7001\nindoor_serial="112233445566"')})
    old={**ROWS[0],'serialno':'aabbccddeeff'}
    poller=SimpleNamespace(state=lambda kind:'local',latest=lambda kind:old)
    monkey_rows,_=sources._selected_home_rows(selected,poller,[])
    assert not any(r.get('serialno')=='aabbccddeeff' for r in monkey_rows)


def test_status_poll_reads_local_snapshots_without_upstreams_or_new_forms(home,monkeypatch):
    c,path=home
    path.write_text(TEXT)
    server.use_config(config.load_config({'CONFIG_FILE':str(path)}))
    monkeypatch.setattr(server,'POLLER',None)
    monkeypatch.setattr(sources,'_cache',{'ag:current':(0,ROWS)})
    def refuse(*a,**k):raise AssertionError('status polling must not fetch or discover')
    monkeypatch.setattr(sources,'validate_token',refuse)
    monkeypatch.setattr(sources,'current_rows',refuse)
    monkeypatch.setattr(sources.localnet,'discover',refuse)
    state=bootstrap(c);before=len(server.token_state.nonces)
    for _ in range(3):
        state=c.get('/api/onboarding',base_url=BASE).get_json()
        assert len(state['monitors'])==2 and state['monitors'][0]['metric']['value']==1250
    assert len(server.token_state.nonces)==before and 'nonce' not in state


def test_json_token_save_keeps_accepted_token_when_account_choice_is_ambiguous(home,monkeypatch,tmp_path):
    c,path=home
    monkeypatch.setattr(server,'env_path',tmp_path/'credential')
    monkeypatch.setattr(server,'TOKEN','')
    monkeypatch.setenv('AIRGRADIENT_TOKEN','')
    monkeypatch.setattr(server,'start_alerts',lambda:None)
    monkeypatch.setattr(sources,'_cache',{})
    choices = [(9876541, 'Synthetic North Loft'), (9876543, 'Synthetic South Loft')]
    rows=[{'locationId':mid,'locationName':name,'locationType':'indoor'} for mid,name in choices]
    monkeypatch.setattr(sources,'validate_token',lambda candidate:rows)
    token='synthetic-valid-token'
    original=path.read_text()
    state=bootstrap(c)
    response=c.post('/api/token',base_url=BASE,json={'setup_nonce':state['nonce'],'token':token},headers=ORIGIN)
    assert response.status_code==200 and response.is_json
    saved=response.get_json()
    assert saved['token']['configured'] is True and saved['token']['matching']=='choice_needed'
    assert {row['id'] for row in saved['token']['candidates']} == {mid for mid, _ in choices}
    assert all(name in saved['token']['notice'] for _, name in choices)
    def check_read_only(**request_options):
        for route in ('/setup', '/api/onboarding'):
            remote = c.get(route, base_url=BASE, **request_options)
            assert remote.status_code == 200
            body = remote.get_data(as_text=True)
            assert all(str(mid) not in body and name not in body for mid, name in choices)
            if remote.is_json:
                public = remote.get_json()['token']
                assert public['matching'] == 'choice_needed' and public['notice']
                assert 'candidates' not in public

    check_read_only(headers={'X-Forwarded-For': '192.0.2.1'})
    check_read_only(environ_overrides={'REMOTE_ADDR': '192.168.1.5'})
    check_read_only(headers={'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'cors'})
    with monkeypatch.context() as hosted:
        hosted.setenv('RAILWAY_ENVIRONMENT', 'test')
        check_read_only()
    assert server.TOKEN==token and token not in response.get_data(as_text=True)
    assert 'AIRGRADIENT_TOKEN='+token in server.env_path.read_text()
    again=c.post('/api/token',base_url=BASE,json={'setup_nonce':saved['nonce'],'token':'replacement-must-not-save'},headers=ORIGIN)
    assert again.status_code==200 and server.TOKEN==token
    assert path.read_text()==original


def test_token_after_location_selects_the_same_measured_outdoor_source(home,monkeypatch,tmp_path):
    from app import publicmap
    c,path=home
    path.write_text(config.set_keys(path.read_text(),'place',{'name':'Manhattan','lat':40.7581,'lon':-73.9858,'timezone':'America/New_York','country':'US'}))
    server.use_config(config.load_config({'CONFIG_FILE':str(path)}))
    monkeypatch.setattr(server,'env_path',tmp_path/'credential')
    monkeypatch.setattr(server,'TOKEN','');monkeypatch.setenv('AIRGRADIENT_TOKEN','')
    monkeypatch.setattr(server,'POLLER',None)
    monkeypatch.setattr(server,'start_alerts',lambda:None)
    monkeypatch.setattr(sources,'_cache',{})
    monkeypatch.setattr(sources,'validate_token',lambda candidate:[{'locationId':7001,'locationType':'indoor','locationName':'Bedroom'}])
    def area(lat,lon,km):
        assert not server.token_state.lock._is_owned()
        assert (lat,lon)==(40.76,-73.99)
        return [{'locationId':9001,'latitude':40.759,'longitude':-73.986,'pm02_corrected':4,'timestamp':datetime.now(timezone.utc).isoformat()}]
    monkeypatch.setattr(publicmap,'fetch_area',area)
    state=bootstrap(c)
    response=c.post('/api/token',base_url=BASE,headers=ORIGIN,json={'setup_nonce':state['nonce'],'token':'synthetic-valid-token'})
    assert response.status_code==200
    assert server.TOKEN=='synthetic-valid-token'
    assert config.load_config({'CONFIG_FILE':str(path)}).outdoor_from==9001


def test_history_reports_stored_coverage_and_failed_then_retried_fill(tmp_path, monkeypatch):
    from app.history_store import HistoryStore
    from types import SimpleNamespace
    store=HistoryStore(tmp_path/'readings.sqlite')
    serial='aabbccddeeff'
    when=(NOW-timedelta(hours=2)).replace(microsecond=0)
    store.add(serial,{'timestamp':when.isoformat(),'rco2':600})
    coverage=store.coverage(serial,NOW-timedelta(days=7),NOW)
    assert coverage['count']==1 and coverage['from']==coverage['to']==when.strftime('%Y-%m-%dT%H:%M:%SZ')
    monkeypatch.setattr(server,'STORE',store)
    monkeypatch.setattr(sources,'_asked_until',{})
    monkeypatch.setattr(sources,'_fill_status',{})
    mon=SimpleNamespace(serial=serial,location_id=7001)
    def fail(*a,**k):raise RuntimeError('private upstream error must not reach the page')
    monkeypatch.setattr(sources,'_past',fail)
    sources._fill_one(store,mon)
    assert sources.fill_status(serial,7001)['state']=='failed'
    assert 'private' not in repr(sources.fill_status(serial,7001))
    monkeypatch.setattr(sources,'_past',lambda *a,**k:[])
    sources._fill_one(store,mon)
    assert sources.fill_status(serial,7001)['state']=='done'
    assert store.coverage(serial,NOW-timedelta(days=7),NOW)==coverage
    store.close()


@pytest.mark.parametrize('mode,token',[('no_token',''),('live','synthetic-empty-account')])
@pytest.mark.parametrize('progress_failure',[False,True])
def test_skip_without_token_opens_real_empty_home_and_connect_still_works(home,monkeypatch,mode,token,progress_failure):
    import json,re
    c,path=home
    monkeypatch.setattr(server,'MODE',mode)
    monkeypatch.setattr(server,'TOKEN',token)
    def no_account_fetch(*a,**k):
        raise AssertionError('an empty home must not fetch an unselected account')
    monkeypatch.setattr(sources,'api_get',no_account_fetch)
    state=bootstrap(c)
    if progress_failure:
        monkeypatch.setattr(onboarding,'write_progress',lambda *a,**k:(_ for _ in ()).throw(OSError('synthetic disk failure')))
    response=c.post('/api/onboarding/progress',base_url=BASE,headers=ORIGIN,
                    json={'setup_nonce':state['nonce'],'revision':state['revision'],'step':'monitors','action':'skip'})
    assert response.status_code==200
    html=c.get('/',base_url=BASE).get_data(as_text=True)
    app=json.loads(re.search(r'window.APP = (.*?);</script>',html)[1])
    assert app['state']=='empty' and app['place']['name'] is None
    current=c.get('/api/current',base_url=BASE).get_json()
    assert current==[] or (progress_failure and current=={'state':'no_token'})
    answer=c.post('/api/analyze',base_url=BASE,json={'format':'read','empty_home':True,'indoor_co2':600}).get_json()
    assert answer['summary']['all_clear'] is False and answer['summary']['empty_home'] is True
    assert 'Every reading is inside' not in answer['why']
    if not token:
        assert 'name="setup_nonce"' in c.get('/connect',base_url=BASE).get_data(as_text=True)
