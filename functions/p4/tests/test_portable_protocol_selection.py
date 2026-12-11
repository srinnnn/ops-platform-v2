"""T1 synthetic capability selection and actual ASGI capability producers."""
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import sys
from threading import Event
from types import ModuleType
from urllib.parse import urlencode

import httpx
import pytest

ROOT = Path(__file__).resolve().parents[2]
from p4 import portable_review as portable
AF, HCO = 'e4df136a99874a164cf5910e8f8921c9', 'ac21743329a6a4f80f7be4438c19c5ef'
APP = 'p4-anf-hco-review'
CAP = dict(contract_version=1, application_id=APP, brands=['ANF','HCO'], checks=['product_scope','activity_label_conflicts'])


def execute(monkeypatch, tmp_path, brand=AF, app=APP, cap=None, legacy=None, status=200):
    scope=dict(brand_id=brand, application_id=app, task_id='synthetic-task')
    local_calls, declarations, runs, browsed = [], [], [], []
    original = httpx.Client
    def local(req):
        local_calls.append(req.url.path)
        assert req.headers['authorization']=='Bearer synthetic-local-token'
        if req.url.path=='/api/review-capabilities':
            return httpx.Response(status,json=cap)
        assert req.url.path=='/api/p4-collections/capabilities'
        return httpx.Response(200 if legacy else 404,json=legacy)
    def approval(req):
        declarations.append(json.loads(req.content))
        assert req.url.path==portable.REDEEM
        return httpx.Response(200,json={**scope,'device_bearer':'synthetic-'+'x'*40,'resource_id':'resource',
            'resource_generation':1,'expires_at':(datetime.now(timezone.utc)+timedelta(minutes=5)).isoformat()})
    def client(*args, **kwargs):
        if str(kwargs.get('base_url','')).startswith('http://127.0.0.1:'):
            assert kwargs['trust_env'] is False and kwargs['follow_redirects'] is False
            kwargs['transport']=httpx.MockTransport(local)
        return original(*args,**kwargs)
    with monkeypatch.context() as m:
        m.setattr(portable.httpx,'Client',client)
        try:
            portable.start_portable_review(scope,'https://fixture.invalid',tmp_path,'http://127.0.0.1:8765',
                'synthetic-local-token',Event(),transport=httpx.MockTransport(approval),
                browser_open=lambda value:browsed.append(value) or True,
                run=lambda *args,**kwargs:runs.append(kwargs))
        except ValueError as error:
            assert str(error)=='LOCAL_REVIEW_CAPABILITY_UNCONFIRMED'
            assert not declarations and not browsed and not runs
            return None,local_calls
    return (runs[0]['config'],declarations[0]),local_calls


@pytest.mark.parametrize('brand',[AF,HCO])
def test_new_review_advertises_only_review_protocol(monkeypatch,tmp_path,brand):
    value, calls=execute(monkeypatch,tmp_path,brand,cap=CAP)
    config,redeem=value
    assert config['P4_ANF_PROTOCOL']=='AF_HCO_REVIEW_V1' and config['P4_AGENT_VERSION']=='1.0.0'
    assert set(redeem)=={'code_verifier'}
    assert calls==['/api/review-capabilities']


@pytest.mark.parametrize('activities',[True,False])
@pytest.mark.parametrize('brand',[AF,HCO])
def test_old_collector_retains_original_negotiation(monkeypatch,tmp_path,activities,brand):
    ops=['activity_review']+(['anf_activity_list'] if activities else [])
    value,calls=execute(monkeypatch,tmp_path,brand,status=404,legacy=dict(protocol='ANF_COLLECTION_V1',operations=ops))
    config,redeem=value
    assert config['P4_ANF_PROTOCOL']=='ANF_COLLECTION_V1'
    assert config['P4_AGENT_VERSION']==('1.1.0' if activities else '1.0.0')
    if activities:
        assert redeem['runtime_version']=='1.1.0' and redeem['capabilities']==['review','anf_activity_list']
    else:
        assert set(redeem)=={'code_verifier'}
    assert calls[0]=='/api/review-capabilities' and set(calls[1:])=={'/api/p4-collections/capabilities'}


@pytest.mark.parametrize('cap',[None,[],{},dict(CAP,contract_version=True),dict(CAP,contract_version=2),
    dict(CAP,application_id='other'),dict(CAP,brands=['ANF']),dict(CAP,checks=['product_scope'])])
def test_bad_new_capability_never_guesses_protocol(monkeypatch,tmp_path,cap):
    value,_=execute(monkeypatch,tmp_path,cap=cap)
    assert value is None


def test_wrong_new_shape_requires_independent_actual_legacy_contract(monkeypatch,tmp_path):
    value,_=execute(monkeypatch,tmp_path,cap={},legacy=dict(protocol='ANF_COLLECTION_V1',operations=['activity_review']))
    assert value[0]['P4_ANF_PROTOCOL']=='ANF_COLLECTION_V1'
    value,_=execute(monkeypatch,tmp_path,cap={},legacy=dict(protocol='WRONG',operations=['activity_review','anf_activity_list']))
    assert value is None


def test_bape_no_probes_no_anf_fields(monkeypatch,tmp_path):
    monkeypatch.setenv('P4_BAPE_COLLECTOR_ROOT',str(tmp_path))
    monkeypatch.setenv('P4_BAPE_STOP_SIGNER_JSON','synthetic-config')
    value,calls=execute(monkeypatch,tmp_path,'b3fcfcc319ba669fae2a92780cc62601','p4-bape-price-verification')
    assert calls==[] and 'P4_ANF_PROTOCOL' not in value[0] and value[0]['P4_AGENT_VERSION']=='1.0.0'
    assert set(value[1])=={'code_verifier'}


@pytest.mark.parametrize('entry',['ops-p4-review://start?','ops-anf-employee://review?'])
def test_url_whitelist_does_not_add_protocol_parameter(entry):
    scope=dict(brand_id=AF,application_id=APP,task_id='synthetic')
    assert portable.parse_start_url(entry+urlencode(scope))==scope
    with pytest.raises(ValueError):portable.parse_start_url(entry+urlencode({**scope,'protocol':'AF_HCO_REVIEW_V1'}))


@pytest.mark.parametrize('app,brand', [
    ('p4-rapido-review', '842552234f8c9496f6c55ba2359ae221'),
    ('p4-columbia-review', '44fb5b8cf9f4700a8ca57bd06605377e'),
])
def test_common_collector_scope_does_not_enter_anf_alias(app, brand):
    scope = dict(brand_id=brand, application_id=app, task_id='synthetic-task')
    assert portable.parse_start_url('ops-p4-review://start?' + urlencode(scope)) == scope
    with pytest.raises(ValueError, match='UNSUPPORTED_P4_REVIEW_SCOPE'):
        portable.parse_start_url('ops-anf-employee://review?' + urlencode(scope))


@pytest.mark.parametrize('version', ['1.0.0', '1.1.0'])
def test_selected_runtime_version_reaches_original_heartbeat(tmp_path, version):
    from p4.web_device_worker import Worker
    observed = []
    def core(request):
        if request.method == 'GET':
            return httpx.Response(200, json={'revision': 7})
        observed.append(json.loads(request.content))
        return httpx.Response(200, json={'revision': 8})
    with httpx.Client(base_url='https://core.synthetic.invalid/', transport=httpx.MockTransport(core)) as client:
        worker = Worker(client, None, None, 'synthetic-resource', 2, tmp_path / 'journal.json',
                        runtime_version=version)
        worker.heartbeat()
    assert len(observed) == 1
    assert observed[0]['runtime_version'] == version
    assert observed[0]['resource_generation'] == 2 and observed[0]['expected_revision'] == 7


def test_main_retains_owned_legacy_local_collector(monkeypatch,tmp_path):
    scope=dict(brand_id=AF,application_id=APP,task_id='synthetic');events=[]
    host=ModuleType('p4.anf_employee_host')
    @contextmanager
    def collector(storage):
        events.append(('open',storage));yield ('http://127.0.0.1:9999','synthetic-collector');events.append(('close',))
    host.local_collector=collector
    monkeypatch.setitem(sys.modules,host.__name__,host)
    original=Path.is_file
    monkeypatch.setattr(Path,'is_file',lambda path:True if path==ROOT/'p4/anf_employee_host.py' else original(path))
    monkeypatch.setattr(sys,'argv',['portable','--portal-origin','https://fixture.invalid','--root',str(tmp_path),
        'ops-p4-review://start?'+urlencode(scope)])
    monkeypatch.setenv('LOCALAPPDATA',str(tmp_path));monkeypatch.setattr(portable.signal,'signal',lambda *args:None)
    monkeypatch.setattr(portable,'start_portable_review',lambda *args,**kwargs:events.append(('delegated',args)))
    portable.main()
    assert [event[0] for event in events]==['open','delegated','close']
    assert events[1][1][3:5]==('http://127.0.0.1:9999','synthetic-collector')


@pytest.mark.parametrize('new',[True,False])
def test_actual_frozen_worker_consumes_selected_protocol(monkeypatch,tmp_path,new):
    import p4.pilot_worker as worker
    value,_=execute(monkeypatch,tmp_path,cap=CAP if new else None,status=200 if new else 404,
        legacy=None if new else dict(protocol='ANF_COLLECTION_V1',operations=['activity_review','anf_activity_list']))
    config=value[0];calls=[]
    class Client:
        def __init__(self,**kw):self.headers=kw.get('headers',{})
        def __enter__(self):return self
        def __exit__(self,*args):pass
        def get(self,path):
            calls.append(path)
            return httpx.Response(200,json=CAP if path=='/api/review-capabilities' else dict(protocol='ANF_COLLECTION_V1',operations=['activity_review','anf_activity_list']))
    class Worker:
        def __init__(self,core,remote,local,*args,**kw):
            self.runner=kw['runner'];self.remote=remote;self.local=local
            assert remote.headers['X-P4-Anf-Protocol']==config['P4_ANF_PROTOCOL']
            assert kw['online'](local)
        def step(self):
            self.runner(self.remote,self.local,dict(execution_id='synthetic-execution'),verify_lease=lambda:None)
            return True
    monkeypatch.setattr(worker.httpx,'Client',Client);monkeypatch.setattr(worker,'Worker',Worker)
    monkeypatch.setattr(worker,'run_af_hco_review_assignment',lambda *a,**k:calls.append('NEW_RUN'))
    monkeypatch.setattr(worker,'run_anf_assignment',lambda *a,**k:calls.append('OLD_RUN'))
    worker.serve_pilot_device(tmp_path,'http://127.0.0.1:8765',Event(),config=config,
        task_id='synthetic-task',expires_at=datetime.now(timezone.utc)+timedelta(minutes=1))
    assert calls==(['/api/review-capabilities','NEW_RUN'] if new else ['/api/p4-collections/capabilities','OLD_RUN'])



@pytest.mark.parametrize('brand', ['ANF', 'HCO'])
@pytest.mark.parametrize('change', [dict(execution_contract=None), dict(operation='anf_activity_list'),
    dict(application_id='other-app'), dict(shop_id='other-shop'), dict(task_id='other-task'),
    dict(execution_id='other-execution')])
def test_new_review_runner_rejects_mismatched_authoritative_input_before_local_use(tmp_path, brand, change):
    from p4.pilot_worker import run_af_hco_review_assignment
    scope = dict(task_id='synthetic-task', execution_id='synthetic-execution', brand_id=AF if brand=='ANF' else HCO,
        application_id=APP)
    task = dict(**scope, brand=brand, tool='anf', shop_id=brand+'0S01',
        execution_contract='af-hco-review-v1', operation='activity_review')
    task.update(change)
    assignment = dict(**scope, payload_ref=scope['task_id'], execution_target='EMPLOYEE_AGENT',
        task_type='review', lease_id='synthetic-lease', fencing_token=1)
    def remote(request):
        assert request.headers['X-P4-Anf-Protocol']=='AF_HCO_REVIEW_V1'
        assert request.method=='GET' and request.url.path.endswith('/input')
        return httpx.Response(200, json=task)
    def forbidden_local(request):
        pytest.fail('mismatched input must not use the local tool')
    with httpx.Client(base_url='https://p4.invalid', transport=httpx.MockTransport(remote)) as r, \
            httpx.Client(base_url='http://127.0.0.1:8765', transport=httpx.MockTransport(forbidden_local)) as l:
        with pytest.raises(ValueError, match='ANF_TASK_BINDING_MISMATCH'):
            run_af_hco_review_assignment(r,l,assignment,verify_lease=lambda:None,journal=tmp_path/'unused.json')
    assert not (tmp_path/'unused.json').exists()


def test_explicit_bape_configuration_works_without_global_environment(monkeypatch,tmp_path):
    import os
    for key in ('P4_BAPE_COLLECTOR_ROOT','P4_BAPE_STOP_SIGNER_JSON','P4_BAPE_LOCAL_TOOL_BEARER'):
        monkeypatch.delenv(key,raising=False)
    scope=dict(brand_id='b3fcfcc319ba669fae2a92780cc62601',application_id='p4-bape-price-verification',task_id='synthetic-task')
    settings={'P4_BAPE_COLLECTOR_ROOT':str(tmp_path),'P4_BAPE_STOP_SIGNER_JSON':'synthetic-reference','P4_LOCAL_TOOL_BEARER':'synthetic-ephemeral-'+'x'*32}
    before=dict(os.environ);runs=[];browsed=[]
    def approval(request):
        return httpx.Response(200,json={**scope,'device_bearer':'synthetic-device-'+'x'*40,'resource_id':'resource',
            'resource_generation':1,'expires_at':(datetime.now(timezone.utc)+timedelta(minutes=5)).isoformat()})
    portable.start_portable_review(scope,'https://fixture.invalid',tmp_path,'invalid-origin','',Event(),
        transport=httpx.MockTransport(approval),bape_config=settings,browser_open=lambda url:browsed.append(url) or True,
        run=lambda *a,**kw:runs.append(kw))
    assert runs[0]['config']['P4_LOCAL_TOOL_BEARER']==settings['P4_LOCAL_TOOL_BEARER']
    assert runs[0]['config']['P4_BAPE_STOP_SIGNER_JSON']==settings['P4_BAPE_STOP_SIGNER_JSON']
    assert runs[0]['task_id']=='synthetic-task' and 'P4_ANF_PROTOCOL' not in runs[0]['config']
    assert dict(os.environ)==before and len(browsed)==1


@pytest.mark.parametrize('application',['p4-rapido-review','p4-columbia-review','p4-anf-hco-review'])
def test_bape_arguments_cannot_enter_other_scope_before_browser(application,tmp_path):
    with pytest.raises(ValueError,match='BAPE_CLIENT_CONFIGURATION_REQUIRED'):
        portable.start_portable_review(dict(application_id=application),'https://fixture.invalid',tmp_path,'','',Event(),
            bape_config={'P4_BAPE_COLLECTOR_ROOT':str(tmp_path),'P4_BAPE_STOP_SIGNER_JSON':'synthetic','P4_LOCAL_TOOL_BEARER':'x'*32},
            browser_open=lambda *_:pytest.fail('Must not open a browser'))


@pytest.mark.parametrize('change',[{'P4_LOCAL_TOOL_BEARER':'short'}, {'extra':'not-allowed'}, {'P4_BAPE_STOP_SIGNER_JSON':None}])
def test_bad_explicit_bape_configuration_never_opens_portal(tmp_path,change):
    settings={'P4_BAPE_COLLECTOR_ROOT':str(tmp_path),'P4_BAPE_STOP_SIGNER_JSON':'synthetic','P4_LOCAL_TOOL_BEARER':'x'*32,**change}
    with pytest.raises(ValueError,match='BAPE_CLIENT_CONFIGURATION_REQUIRED'):
        portable.start_portable_review(dict(application_id='p4-bape-price-verification'),'https://fixture.invalid',tmp_path,'','',Event(),
            bape_config=settings,browser_open=lambda *_:pytest.fail('Invalid settings must not open a browser'))


def test_portable_main_passes_explicit_bape_settings(monkeypatch,tmp_path):
    scope=dict(brand_id='b3fcfcc319ba669fae2a92780cc62601',application_id='p4-bape-price-verification',task_id='synthetic-task')
    settings={'P4_BAPE_COLLECTOR_ROOT':str(tmp_path),'P4_BAPE_STOP_SIGNER_JSON':'synthetic','P4_LOCAL_TOOL_BEARER':'x'*32}
    calls=[]
    monkeypatch.setattr(sys,'argv',['portable','--portal-origin','https://fixture.invalid','--root',str(tmp_path),'ops-p4-review://start?'+urlencode(scope)])
    monkeypatch.setattr(portable.signal,'signal',lambda *a:None)
    monkeypatch.setattr(portable,'start_portable_review',lambda *a,**kw:calls.append(kw))
    portable.main(bape_config=settings)
    assert len(calls)==1 and calls[0]['bape_config'] is settings
