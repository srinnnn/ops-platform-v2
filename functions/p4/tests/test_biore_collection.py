"""Synthetic xlsx, leased employee transport, original receipts and stop-proof readback."""
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
from threading import Event
from urllib.parse import urlencode

from fastapi import HTTPException
from fastapi.testclient import TestClient
import httpx
import pytest

from p4 import cli
from p4.biore_collection import SCOPE, SHOP
from p4.biore_device import BioreDevice, OMS_CODE, OMS_SHOP, validate_sources
from p4.collector_stop_receipts import CollectorStopControl
from p4.core_files import APP, BRAND, digest
from p4.core_service_files import CoreServiceFileTransport
from p4.portable_review import parse_start_url, start_portable_review
from p4.stop_proof import StopProofVerifier, TrustedSigner
from p4.tests.test_enrolled_review_profile import enrolled, secret
from p4.tests.test_web_employee_flow import CoreArchive, CoreWorkspaceFixture, synthetic_workbook
from p4.tests.test_web_review import Authority
from p4.web_authority import WebAuthority
from p4.web_device_authority import CoreReviewDevices
from p4.web_device_worker import ExecutionReconciliationRequired
from p4.web_review import create_web_app
from p4.web_workspace import CoreWorkspace

LEASE = dict(resource_id='resource', resource_generation=1, fencing_token=3, lease_id='lease')
TOKEN = 'synthetic-device-' + 'z' * 32
SIGNER = ((BRAND, APP, SCOPE['shop_id']), 'synthetic-collector', bytes(range(32)))


def test_explicit_enrollment_only(monkeypatch):
    af, cfg, trust, launched = enrolled(monkeypatch)
    cfg['review_pilots'].append(SCOPE)
    monkeypatch.setenv('OPS_FIRST_PILOTS_CONFIG_JSON', json.dumps(cfg))
    monkeypatch.setenv('OPS_P4_BIORE_WORKSPACE_SECRET', secret(91))
    monkeypatch.setenv('OPS_P4_BIORE_STOP_PROOF_SECRET', secret(92))
    trust.append(dict(brand_id=BRAND, application_id=APP, store_id=SCOPE['shop_id'], key_id='synthetic-biore',
                      secret_env='OPS_P4_BIORE_STOP_PROOF_SECRET'))
    monkeypatch.setenv('OPS_P4_STOP_PROOF_TRUST_JSON', json.dumps(trust))
    cli.main()
    with TestClient(launched[0]) as client:
        assert client.get('/api/health').json()['portable_stop_proof']['biore']
        paths = [r.path for r in launched[0].routes]
        assert paths.count('/api/p4/v2/tasks/{tid}/collector-captures') == 1
        assert paths.count('/api/p4/v1/tasks/{tid}/stop-proof') == 1
    cfg['review_pilots'][-1] = {**SCOPE, 'shop_id':'other'}
    monkeypatch.setenv('OPS_FIRST_PILOTS_CONFIG_JSON', json.dumps(cfg))
    with pytest.raises(ValueError):
        cli.create_enrolled_review_profile(json.dumps(af), json.dumps(cfg), None)


def evidence(items):
    at = datetime.now(timezone.utc).isoformat()
    rows = []
    for item in items:
        price = dict(sku_id='99' + item[2:], title='test', origin_price='102', activity_price='100',
                     price='100', discounts=[], extra_discounts=[])
        payload = dict(item_id=item, can_show=True, sku_present=True, skus=[price])
        query = dict(endpoint='https://shell.mkt.taobao.com/oneclick/getSkuList',
                     method='GET', params={'itemId': item})
        permission = dict(endpoint='https://shell.mkt.taobao.com/coupon/getActivities', method='POST',
                          body=dict(tagList=None, itemIds=[item], curPage=1, pageSize=10))
        rows.append(dict(item_id=item, shop_name=SHOP, shop_after=SHOP, captured_at=at,
                         seller_session=dict(query=permission, success=True, received_at=at),
                         price_receipt=dict(query=query, received_at=at, payload=payload, fields_sha256=digest(payload))))
    now = datetime.now(timezone(timedelta(hours=8)))
    slot = dict(tsStartTime=(now-timedelta(hours=2)).strftime('%Y-%m-%d %H:%M:%S'),
                tsEndTime=(now+timedelta(hours=2)).strftime('%Y-%m-%d %H:%M:%S'))
    activity = dict(id='a'*24, spDocNo='PM90000001', shopCode=OMS_CODE, shopName=OMS_SHOP,
                    spName='合成加赠', status='7', orderType='2', spApply='2', spInfoTimeSlotList=[slot])
    data = dict(page=0, total=1, activities=[activity])
    body = dict(params=dict(spInfoOrderExtList=[dict(specialType=None)], _submitted=True, _submitting=False),
                page=dict(size=20, start=0, skip=0), httpOptions=dict(responseType='json'), _cache=False,
                _loading=False, _noEmitOnError=False, sorts=[dict(field='createTime', type='desc')])
    page = dict(shop_name=OMS_SHOP, shop_code=OMS_CODE, query=dict(endpoint='searchSpInfoList', body=body),
                data=data, received_at=at, fields_sha256=digest(data))
    gift = dict(once=1, giftApply='1', spGiftSkuList=[dict(skuCode='TEST', skuName='合成礼品')])
    rule = dict(id='rule-1', rulePrice=99, spRuleDetailList=[dict(rdSkuType='4')], spGiftList=[gift])
    obj = dict(activity, spRuleList=[rule])
    detail = dict(page, query=dict(endpoint='searchSingleSpInfo',
                  body={k: activity[k] for k in ('spDocNo','shopCode','id')}), data=obj, fields_sha256=digest(obj))
    return dict(merchant=rows, oms=dict(scope='oms_tail_readonly_v1', shop_name=OMS_SHOP, shop_after=OMS_SHOP,
                                      pages=[page], after_pages=[page],
                                      details=[detail], after_details=[detail]))


class DeviceAuthority(Authority):
    read_execution = WebAuthority.read_execution

    def lease(self, request, task):
        if (request.headers.get('authorization') != 'Bearer ' + TOKEN or self.revoked
                or request.headers.get('X-P4-Execution-Id') != task['execution_id']
                or request.headers.get('X-P4-Lease-Id') != LEASE['lease_id']):
            raise HTTPException(403, 'NO_LEASE')
        return LEASE


class Files(CoreArchive):
    def certify_review_stop(self, scope, receipt):
        assert receipt['output_file_id'] == 'result-file' and receipt['result_id'] == scope['task_id']
        self.stop = receipt
        return dict(task_id=scope['task_id'], execution_id=receipt['execution_id'], proof_sha256=receipt['proof_sha256'])


def prepare(remote, provider):
    raw = synthetic_workbook()
    draft = remote.post('/api/p4/v2/tasks/drafts', headers={'Idempotency-Key':'synthetic-upload'},
        json=dict(filename='synthetic.xlsx', size=len(raw), sha256=sha256(raw).hexdigest(), calculation_owner='functions'))
    draft.raise_for_status()
    tid = draft.json()['task_id']
    doc = provider.documents[tid]
    assert doc['summary']['pilot'] == 1 and doc['summary']['shop_id'] == 'biore-official'
    path = '/api/p4/v2/tasks/' + tid
    remote.put(path+'/original', content=raw, headers={'Content-Type':'application/octet-stream'}).raise_for_status()
    now = datetime.now(timezone.utc)
    form = dict(sheet='活动', start_row=2, end_row=4,
                columns=dict(item_id='A', sku_id='B', activity_price='C', target_price='D'),
                absent_fields=['official_discount','coupon_discount','item_discount','gift'],
                phase_start=(now-timedelta(hours=1)).isoformat(), phase_end=(now+timedelta(hours=1)).isoformat())
    assert remote.post(path+'/preview', json=dict(form, shop_id='wrong')).status_code == 422
    preview = remote.post(path+'/preview', json=dict(form, shop_id=SHOP))
    preview.raise_for_status()
    remote.put(path+'/confirmation', json={'input_manifest_ref':preview.json()['input_manifest_ref']}).raise_for_status()
    assert doc['summary']['review_result']['standard_sha256'] == preview.json()['standard']['sha256']
    assert doc['payload']['archive']['inputs']['files'][0]['sha256'] == draft.json()['source']['sha256']
    assert doc['summary']['collection'] == {
        'state': 'NOT_COLLECTED', 'complete': None, 'recordCount': None, 'fileCount': None,
    }
    remote.post(path+'/dispatch').raise_for_status()
    assert remote.get(path+'/collector-context').status_code == 403
    return tid


@pytest.mark.parametrize('disconnect', ['none', 'ack', 'post', 'before-post', 'archive', 'reserve',
                                        'browser-timeout', 'close-unconfirmed', 'replay', 'pending-recovery'])
def test_employee_assignment_through_archive_and_stop(monkeypatch, tmp_path, disconnect):
    archive = Files()
    if disconnect not in ('archive', 'replay'):
        archive.result_attempts.append(None)
    provider = CoreWorkspaceFixture()
    provider.lost_original_ack = True
    authority = DeviceAuthority()
    service = CoreServiceFileTransport('https://isolated.invalid', lambda:'isolated-archive',
                                       http_transport=httpx.MockTransport(provider.handle))
    workspace = CoreWorkspace(service, workload_bearer=lambda:'isolated-workload')
    verifier = StopProofVerifier({SIGNER[1]:TrustedSigner(SIGNER[0], SIGNER[2])})
    app = create_web_app(None, authority, archive, workspace=workspace, collector_verifier=verifier)
    with TestClient(app) as remote:
        tid = prepare(remote, provider)
        scope = dict(brand_id=BRAND, application_id=APP, task_id=tid)
        assert parse_start_url('ops-p4-review://start?' + urlencode(scope)) == scope
        calls = []
        events = []
        receipt = {}
        authority.devices = CoreReviewDevices('https://isolated.invalid')
        assignment = dict(scope, **LEASE, execution_id='execution-1', source_application='ops-p4-review',
                          message_type='EXECUTION_ASSIGNMENT', execution_target='EMPLOYEE_AGENT', payload_ref=tid)
        lost = disconnect in ('ack', 'post', 'before-post')
        packets = []

        def route(request):
            path = request.url.path
            if path.startswith('/api/p4/'):
                endpoint = path.split('/')[-1]
                calls.append(endpoint)
                if endpoint == 'collector-result' and (lost or (disconnect == 'pending-recovery' and calls.count(endpoint) <= 5)):
                    return httpx.Response(503)
                if endpoint == 'collector-captures':
                    packets.append(request.content)
                    if lost and disconnect == 'post':
                        raise httpx.ReadTimeout('request never delivered')
                reply = remote.request(request.method, path, headers=dict(request.headers), content=request.content)
                if endpoint == 'collector-captures':
                    if lost:
                        assert reply.status_code == 200, reply.text
                        raise httpx.ReadTimeout('lost response')
                    if disconnect in ('archive', 'reserve', 'replay'):
                        assert reply.status_code == 503, reply.text
                    if disconnect == 'replay':
                        # Reconciliation from the identical packet must use the reserved result, even
                        # when a second calculation would no longer be allowed.
                        with monkeypatch.context() as patch:
                            patch.setattr('p4.biore_collection.calculate', lambda *_:pytest.fail('recalculation'))
                            replay = remote.post(path, headers=dict(request.headers), content=request.content)
                        assert replay.status_code == 200 and replay.json()['file_archive']['state'] == 'VERIFIED'
                return httpx.Response(reply.status_code, content=reply.content)
            if path == '/api/core/v1/automation/my-review-executions/' + tid:
                assert request.method == 'GET' and 'authorization' not in request.headers
                assert dict(request.url.params) == dict(application_id=APP, brand_id=BRAND)
                if receipt is None:
                    raise httpx.ReadTimeout('receipt unavailable')
                return httpx.Response(200, json=receipt)
            if path.endswith('/redeem'):
                return httpx.Response(200, json=dict(scope, device_bearer=TOKEN, resource_id='resource',
                    resource_generation=1, expires_at=(datetime.now(timezone.utc)+timedelta(hours=1)).isoformat()))
            assert request.headers['authorization'] == 'Bearer ' + TOKEN
            if path.endswith('/claims'):
                return httpx.Response(200, json=dict(assignment=assignment))
            if path.endswith('/lease-checks'):
                return httpx.Response(200, json=dict(assignment, execution_revision=1))
            if path.endswith('/events'):
                data = json.loads(request.content)
                events.append(data['status'])
                return httpx.Response(200, json=dict(event_id=data['event_id'], dispatch_state=data['status'],
                    execution_revision=len(events), lease_current=True, business_validation_required=False,
                    closure_state='RECEIVED' if data['status']=='EXECUTION_COMPLETED' else None))
            assert path.endswith(('/resource', '/heartbeats','/lease-renewals')), path
            return httpx.Response(200,json={'revision':1})

        original = httpx.Client
        monkeypatch.setattr(httpx, 'Client', lambda **kw:original(**{**kw, 'transport': httpx.MockTransport(route)}))
        monkeypatch.setattr('p4.biore_device.time.sleep', lambda _:None)
        reads, closes = [], []
        def capture(packet, verify):
            verify()
            if disconnect in ('browser-timeout', 'close-unconfirmed') and not closes:
                timeout = pytest.importorskip('playwright.sync_api').TimeoutError
                raise timeout('synthetic browser timeout')
            packet['progress']('merchant','RUNNING')
            packet['progress']('oms','WAITING_LOGIN')
            assert remote.get('/api/p4/v2/tasks/' + tid).json()['progress']['oms'] == 'WAITING_LOGIN'
            packet['progress']('oms','RUNNING')
            reads.append(packet)
            return evidence(packet['item_ids'])

        def close():
            closes.append(True)
            return disconnect != 'close-unconfirmed'

        def run():
            control = CollectorStopControl(tmp_path/'proof', SIGNER, close, lambda:None, tmp_path/'closed',
                                           crypt=lambda data, decrypt=False: data[::-1])
            stop = Event()
            def wait(_):
                if disconnect == 'pending-recovery' and calls.count('collector-result') == 5:
                    return False
                if lost:
                    stop.set()
                    return True
                pytest.fail('unexpected retry: ' + str(calls))
            stop.wait = wait
            start_portable_review(scope, 'https://isolated.invalid', tmp_path/'session', '', '', stop,
                                  approved_verifier='v'*43, collector_control=control, collector_launch=capture)
        if disconnect == 'close-unconfirmed':
            for _ in range(2):
                with pytest.raises(ExecutionReconciliationRequired):
                    run()
            assert closes == [True] and not reads and events == ['RUNNING']
            assert calls.count('collector-context') == 1 and 'collector-captures' not in calls
            assert 'stop-proof' not in calls and archive.uploads == [(tid, 'original')]
            service.close()
            return
        if disconnect == 'reserve':
            # Workspace reserve committed, then Core became unreachable before upload.
            saved_receipt = archive.receipt
            def receipt(scope, operation):
                archive.receipt = saved_receipt
                raise httpx.ReadTimeout('receipt unavailable')
            monkeypatch.setattr(archive, 'receipt', receipt)
        if lost:
            with monkeypatch.context() as patch:
                if disconnect == 'before-post':
                    def crash(device):
                        raise RuntimeError('shutdown saved, POST not sent')
                    patch.setattr('p4.biore_device.BioreDevice.upload', crash)
                with pytest.raises(ExecutionReconciliationRequired):
                    run()
            assert events == ['RUNNING'] and calls.count('collector-captures') == int(disconnect != 'before-post')
            journal = next(tmp_path.rglob('assignment.json'))
            saved = journal.read_text(encoding='utf-8')
            assert 'encrypted' in saved and 'price_receipt' not in saved
            value = json.loads(saved)
            value['rituals_closed']['snapshot']['encrypted'][0] = 'AAAA'
            journal.write_text(json.dumps(value), encoding='utf-8')
            lost = False
            old_calls = calls.copy()
            with pytest.raises(ExecutionReconciliationRequired):
                run()
            assert calls == old_calls
            journal.write_text(saved, encoding='utf-8')
        run()
        runs = 2 if disconnect == 'browser-timeout' else 1
        assert events == ['RUNNING'] * runs + ['UPLOAD_PENDING', 'VALIDATING', 'EXECUTION_COMPLETED']
        assert calls.count('collector-context') == runs and len(closes) == runs + 1
        assert calls.count('collector-captures') == (2 if disconnect == 'post' else 1)
        assert len(set(packets)) == len(reads) == calls.count('stop-proof') == 1
        if disconnect in ('archive', 'replay'):
            assert len(archive.result_attempts) == 2 and len(set(archive.result_attempts)) == 1
            archived = json.loads(archive.files[archive.result_attempts[0]])
            assert archived['facts'] == json.loads(packets[0])['facts']
        assert archive.uploads == [(tid, 'original'), (tid, 'result')]
        doc = provider.documents[tid]
        summary = doc['summary']
        assert summary['review_result']['result_sha256'] == archive.stop['result_sha256']
        assert summary['state'] == 'INCOMPLETE' and summary['review_outcome'] == 'UNKNOWN'
        assert summary['archive_state'] == 'ARCHIVED'
        assert summary['collection']['state'] == 'COMPLETE' and summary['collection']['complete'] is True
        assert summary['capture_sha256'] == summary['review_result']['capture_sha256']
        assert summary['executionFinishedAt'] and summary['deliveryFinishedAt']
        path = '/api/p4/v2/tasks/' + tid
        assert remote.post(path+'/results',json={}).status_code == 409
        confirmed = dict(task_id=tid, execution_id='execution-1', source_application='ops-p4-review', revision=7,
                         dispatch_state='EXECUTION_COMPLETED', closure_state='RECEIVED', result_ref=tid,
                         output_file_id=archive.stop['output_file_id'], output_sha256=archive.stop['output_sha256'],
                         result_sha256=archive.stop['result_sha256'])
        if disconnect == 'none':
            def pending(row):
                assert row['state'] == row['execution_state'] == 'UNKNOWN' and row['review_outcome'] is None
                assert not row['findings'] and not row['result_file_id'] and 'review_result' not in row
                assert row['archive_state'] == 'PARTIAL' and row['file_archive']['state'] == 'PENDING'
                assert row['file_archive']['output']['files'] == [] and row['original_file_id'] == 'original-file'
                assert 'result-file' not in json.dumps(row)

            for receipt in (None, {}, *({**confirmed, key:'other'} for key in (
                    'execution_id', 'task_id', 'dispatch_state', 'closure_state', 'result_ref',
                    'output_file_id', 'output_sha256', 'result_sha256'))):
                pending(remote.get(path).json())
                pending(remote.get('/api/p4/v2/tasks').json()['items'][0])
            pending(remote.post(path+'/dispatch').json())
            pending(remote.put(path+'/confirmation', json={'input_manifest_ref':summary['input_manifest_ref']}).json())
            raw = next(data for key, data in archive.files.items() if archive.receipts[key].file_role == 'original')
            pending(remote.put(path+'/original', content=raw, headers={'Content-Type':'application/octet-stream'}).json())
            pending(remote.post('/api/p4/v2/tasks/drafts', headers={'Idempotency-Key':'synthetic-upload'},
                                json=dict(filename='synthetic.xlsx', size=len(raw), sha256=sha256(raw).hexdigest(),
                                          calculation_owner='functions')).json())
        receipt = confirmed
        detail = remote.get(path).json()
        assert detail['state'] == 'INCOMPLETE' and detail['archive_state'] == 'ARCHIVED'
        assert detail['result_file_id'] == 'result-file'
        assert remote.get('/api/p4/v2/tasks').json()['items'][0]['state'] == 'INCOMPLETE'
        findings = detail['findings']
        assert len([r for r in findings if r['module']=='price' and r['status']=='PASS']) == 3
        assert [r['status'] for r in findings if r.get('activity_code')=='PM90000001'] == ['UNKNOWN']
        headers = {
            'Authorization': 'Bearer ' + TOKEN,
            'X-P4-Execution-Id': 'execution-1',
            'X-P4-Lease-Id': 'lease',
        }
        assert remote.get(path+'/collector-context', headers=headers).status_code == 409
        assert remote.post(path+'/collector-captures', headers=headers, json={'facts':{}}).status_code == 409
        authority.revoked = True
        assert remote.get(path+'/collector-result', headers=headers).status_code == 403
        authority.owner = 'other'
        assert remote.get(path).status_code == 404
    service.close()


@pytest.mark.parametrize('failure', ['scope', 'lease', 'unavailable', 'received', 'malformed'])
def test_missing_packet_must_be_confirmed_for_exact_task_and_current_lease(monkeypatch, failure):
    tid = 'b' * 32
    assignment = dict(task_id=tid, payload_ref=tid, execution_target='EMPLOYEE_AGENT',
                      application_id=APP, brand_id=BRAND, execution_id='exec', **LEASE)
    scope = dict(task_id=tid, execution_id='exec', standard_sha256='a' * 64)
    calls = []
    def route(request):
        assert request.method == 'GET'
        calls.append(request.url.path)
        if request.url.path.endswith('/collector-context'):
            return httpx.Response(200, json=dict(**scope, **SCOPE, shop_name=SHOP,
                item_ids=['900001'], phase_start='start', phase_end='end', stop_proof_required=True))
        missing = dict(scope, code='BIORE_CAPTURE_NOT_RECEIVED')
        if failure == 'scope':
            missing['execution_id'] = 'other'
        if failure == 'malformed':
            return httpx.Response(409, content=b'not-json')
        return httpx.Response(503 if failure == 'unavailable' else 409, json={'detail':missing})

    def verify():
        if failure == 'lease' and calls and calls[-1].endswith('/collector-result'):
            raise ExecutionReconciliationRequired('expired lease')
    monkeypatch.setattr('p4.biore_device.time.sleep', lambda _:None)
    with httpx.Client(base_url='https://isolated.invalid', transport=httpx.MockTransport(route),
                      headers={'X-P4-Resource-Id':'resource', 'X-P4-Resource-Generation':'1'}) as remote:
        device = BioreDevice(remote, assignment, verify_lease=verify, crypt=lambda raw, decrypt=False:raw[::-1])
        facts = evidence(['900001'])
        facts['merchant'][0]['price_receipt']['payload']['skus'][0]['title'] = 'x' * 100000
        device.prepare(lambda packet, verify:facts)
        snapshot = device.snapshot()
        assert len(snapshot['encrypted']) >= 3
        device.restore(snapshot)
        device.received = failure == 'received'
        with pytest.raises(ExecutionReconciliationRequired):
            device.report()
        assert calls[-1].endswith('/collector-result')
        with pytest.raises(ExecutionReconciliationRequired):
            device.restore(dict(snapshot, encrypted=snapshot['encrypted'][::-1]))


@pytest.mark.parametrize('failure', ['seller', 'orders', 'missing', 'private', 'seller-after', 'orders-after'])
def test_refuse_cross_shop_or_extraneous_data_before_upload(failure):
    facts = evidence(['900001'])
    if failure == 'seller':
        facts['merchant'][0]['shop_name'] = 'another'
    elif failure == 'orders':
        facts['oms']['pages'][0]['shop_code'] = 'another'
    elif failure == 'seller-after':
        facts['merchant'][0]['shop_after'] = 'another'
    elif failure == 'orders-after':
        facts['oms']['shop_after'] = 'another'
    elif failure == 'missing':
        facts['merchant'].clear()
    else:
        facts['merchant'][0]['private'] = 'unrequested'
    with pytest.raises(ValueError):
        validate_sources(facts, {'900001'})
