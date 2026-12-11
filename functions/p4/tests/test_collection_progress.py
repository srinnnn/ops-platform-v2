"""Synthetic source snapshots and lease-authorized collection projection tests."""
from copy import deepcopy
from datetime import datetime, timedelta
from io import BytesIO
from pathlib import Path
from threading import Event
from time import monotonic, sleep

import httpx
import pytest
from fastapi.testclient import TestClient
from openpyxl import Workbook
from pydantic import ValidationError

from p4.collection_schema import Collection, EXECUTION_CONTRACT
from p4.pilot import create_pilot_app
from p4.pilot_authority import PilotAuthority
from p4.pilot_state import projection
from p4.web_authority import CSRF, SESSION


def snapshot():
    return dict(schema_version=1, state='RUNNING', phase='PRODUCTS',
                updated_at='2026-12-07T12:00:00+08:00', started_at='2026-12-07T11:59:00+08:00',
                finished_at=None, source='DATA_QUERY', error_code=None,
                products=dict(records=1, total=2, pages=1, complete=False),
                activities=dict(records=0, total=None, details_read=0, details_total=None, complete=False))


@pytest.mark.parametrize('brand', ['ANF', 'HCO'])
@pytest.mark.parametrize('outcome', ['complete', 'login', 'changed'])
def test_source_progress_exists_during_collection_and_preserves_incomplete_facts(tmp_path, monkeypatch, brand, outcome):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / 'tools/anf'))
    from anf.app import create_review_app
    from anf.service import Settings
    from anf.domain import Activity, LoginRequired, SHANGHAI, store_for_brand
    from anf.pioneer import ProductPage

    observed, release = Event(), Event()

    class Browser:
        def __init__(self, profile):
            self.evidence, self.product_progress, self.stage = [], {}, 'synthetic'
            self.lists = 0
        def begin(self, *args):
            pass
        def set_brand(self, value):
            self.brand = value
        def collect_products(self, aid, progress, source, on_page):
            at = datetime.now(SHANGHAI)
            self.activity = Activity(aid, 'synthetic', '生效中', at-timedelta(hours=1),
                                     at+timedelta(hours=1), 'sale', (store_for_brand(self.brand),))
            on_page(ProductPage(1, 2, ('0001',), source, 'a'*64, 0, at.isoformat(), aid, store_for_brand(self.brand)))
            observed.set()
            assert release.wait(5), 'test source was not released'
            if outcome == 'login':
                raise LoginRequired('synthetic secret URL must never be in collection projection')
            on_page(ProductPage(2, 2, ('0002',), source, 'a'*64, 0, at.isoformat(), aid, store_for_brand(self.brand)))
            return self.activity, ['0001', '0002']
        def collect_activities(self, *args):
            self.lists += 1
            row = self.activity.public()
            if outcome == 'changed' and self.lists > 1:
                row['end'] = (self.activity.end+timedelta(hours=1)).isoformat()
            return [row]
        def read_activity(self, *args):
            return self.activity, None
        def close(self):
            release.set()

    settings = Settings(tmp_path/'data', tmp_path/'profile', tmp_path/'reviews')
    app = create_review_app(settings, Browser)
    with TestClient(app) as client:
        book = Workbook(); book.active.title = 'scope'
        book.active.append(['Brand', 'Price Flag', '商品编号'])
        for code in ['0001', '0002']:
            book.active.append([brand, 'RL', code])
        data = BytesIO(); book.save(data)
        wid = client.post('/api/workbooks', files={'file': ('synthetic.xlsx', data.getvalue())}).json()['workbook_id']
        rid = client.post('/api/reviews', json=dict(workbook_id=wid, sheets=['scope'], brand=brand, activity_id='P123')).json()['review_id']
        try:
            assert observed.wait(5)
            first = client.get('/api/reviews/'+rid).json()['collection']
            assert first['state'] == 'RUNNING' and first['products'] == dict(records=1, total=2, pages=1, complete=False)
            assert first['activities']['total'] is None
            assert client.get('/api/reviews/'+rid).json()['collection'] == first  # Polls do not refresh the timestamp.
            Collection.model_validate(first)
        finally:
            release.set()
        deadline = monotonic()+5
        while monotonic() < deadline:
            result = client.get('/api/reviews/'+rid).json()
            if result['collection']['finished_at'] is not None:
                break
            sleep(.01)
        collected = result['collection']
        Collection.model_validate(collected)
        assert collected['activities']['records'] == 1
        assert collected['activities']['total'] == 1
        assert collected['activities']['details_read'] == collected['activities']['details_total'] == 1
        if outcome == 'complete':
            assert collected['state'] == 'COMPLETED'
            assert collected['products'] == dict(records=2, total=2, pages=2, complete=True)
            assert collected['activities']['complete'] is True
        elif outcome == 'login':
            assert collected['state'] == 'WAITING_LOGIN'
            assert collected['products'] == first['products']
            assert collected['error_code'] == 'WAITING_FOR_OPERATOR'
            assert 'secret' not in str(collected)
        else:
            assert collected['state'] == 'INCOMPLETE'
            assert collected['products']['complete'] is True
            assert collected['activities']['complete'] is False


@pytest.mark.parametrize('change', ['negative', 'boolean', 'unsafe', 'unknown', 'naive_time', 'raw_error', 'fake_complete'])
def test_projection_schema_rejects_invalid_or_sensitive_data(change):
    value = snapshot()
    if change == 'negative': value['products']['records'] = -1
    if change == 'boolean': value['products']['records'] = True
    if change == 'unsafe': value['products']['pages'] = 2**53
    if change == 'unknown': value['password'] = 'must be rejected'
    if change == 'naive_time': value['updated_at'] = '2026-12-07T10:00:00'
    if change == 'raw_error': value['error_code'] = 'http://secret.invalid'
    if change == 'fake_complete': value['state'] = 'COMPLETED'
    with pytest.raises(ValidationError):
        Collection.model_validate(value)


@pytest.mark.parametrize('failed_details', ['omitted', None, 1])
def test_device_projection_is_leased_revisioned_and_never_upgrades_history(tmp_path, failed_details):
    app_id, brand, shop, origin = 'p4-anf-hco-review', 'anf', 'ANF-shop', 'https://pilot.test'
    def lease(request):
        import json
        data = json.loads(request.content)
        if data['fencing_token'] != 7:
            return httpx.Response(403, json={'error': 'stale'})
        return httpx.Response(200, json={**data, 'employee_id': 'owner', 'execution_id': 'exec', 'execution_target': 'EMPLOYEE_AGENT'})
    authority = PilotAuthority(origin, origin, None, httpx.MockTransport(lease))
    app = create_pilot_app(tmp_path, authority, [dict(tool='anf', brand='ANF', brand_id=brand, application_id=app_id, shop_id=shop)])
    store = app.state.pilot.state
    common = dict(tool='anf', brand='ANF', brand_id=brand, application_id=app_id, shop_id=shop, pilot=1,
                  standard_sha256='a'*64, execution_id='exec', parameters={}, operation='activity_review')
    task = store.create('owner', 'new', {**common, 'execution_contract': EXECUTION_CONTRACT})
    legacy = store.create('owner', 'old', common)
    headers = {'Authorization': 'Bearer synthetic', 'X-P4-Resource-Id': 'device', 'X-P4-Resource-Generation': '1',
               'X-P4-Execution-Id': 'exec', 'X-P4-Lease-Id': 'lease', 'X-P4-Fencing-Token': '7'}
    with TestClient(app, base_url=origin) as client:
        path = '/api/p4/v1/tasks/'+task['task_id']+'/progress'
        form = dict(revision=1, status='RUNNING', collection=snapshot())
        if failed_details != 'omitted':
            form['collection']['activities']['details_failed'] = failed_details
        if failed_details == 1:
            form['collection']['activities'].update(records=3, total=3, details_read=2, details_total=3)
        assert client.post(path, json=form).status_code == 403
        assert client.post(path, json=form, headers={**headers, 'X-P4-Fencing-Token': '6'}).status_code == 403
        response = client.post(path, json=form, headers=headers)
        assert response.status_code == 200, response.text
        assert response.json() == form
        assert client.post(path, json=form, headers=headers).status_code == 200
        assert client.post(path, json={'revision': 1, 'status': 'RUNNING'}, headers=headers).status_code == 409
        changed = deepcopy(form); changed['collection']['products']['records'] = 2
        assert client.post(path, json=changed, headers=headers).status_code == 409
        if failed_details != 'omitted':
            changed = deepcopy(form)
            changed['collection']['activities']['details_failed'] = 0
            assert client.post(path, json=changed, headers=headers).status_code == 409
        assert client.post(path, json={**form, 'revision': 3}, headers=headers).status_code == 409
        saved = store.get(task['task_id'])
        assert projection({**saved, '_pilot_archive': {}})['collection'] == form['collection']
        assert projection({**saved, '_pilot_archive': {}})['execution_contract'] == EXECUTION_CONTRACT
        old_path = '/api/p4/v1/tasks/'+legacy['task_id']+'/progress'
        assert client.post(old_path, json=form, headers=headers).status_code == 409
        assert client.post(old_path, json={'revision': 1, 'status': 'RUNNING'}, headers=headers).status_code == 200
        assert 'execution_contract' not in projection({**store.get(legacy['task_id']), '_pilot_archive': {}})
        assert 'collection' not in projection({**store.get(legacy['task_id']), '_pilot_archive': {}})


@pytest.mark.parametrize('filename', ['af_hco_collection_v1.json', 'af_hco_collection_details_v1.json'])
def test_shared_wire_fixtures_preserve_nullable_fields(filename):
    import json
    fixture = json.loads((Path(__file__).parent / 'fixtures' / filename).read_text())
    assert Collection.model_validate(fixture).model_dump() == fixture
    assert fixture['finished_at'] is None and fixture['error_code'] is None


def test_failed_final_snapshot_does_not_advertise_confirmed_collection(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / 'tools/anf'))
    from anf.service import ReviewService, Settings
    class Browser:
        evidence = []
        def __init__(self, *args): pass
        def close(self): pass
    service = ReviewService(Settings(tmp_path/'data', tmp_path/'profile', tmp_path/'reviews'), Browser)
    try:
        value = snapshot()
        value.update(state='COMPLETED', finished_at=value['updated_at'])
        value['products'] = dict(records=2, total=2, pages=2, complete=True)
        value['activities'] = dict(records=0, total=0, details_read=0, details_total=0, complete=True)
        service.jobs['synthetic'] = dict(collection=value, errors=[], state='COMPLETED', archive_status='SAVED')
        def fail_save(*args): raise OSError('synthetic disk full')
        monkeypatch.setattr(service.records, 'save', fail_save)
        service._checkpoint('synthetic')
        current = service.get_review('synthetic')['collection']
        assert current['state'] == 'UNKNOWN'
        assert current['error_code'] == 'EVIDENCE_WRITE_FAILED'
        assert current['products']['records'] == 2
        Collection.model_validate(current)
    finally:
        service.close()


def test_unknown_completeness_is_preserved_as_null():
    value = snapshot()
    value['products']['complete'] = None
    value['activities']['complete'] = None
    assert Collection.model_validate(value).model_dump() == value


def test_persisted_interruption_is_published_before_lost_workbook_registry(tmp_path, monkeypatch):
    import json
    from p4.pilot_worker import run_af_hco_review_assignment
    from p4.web_device_worker import ExecutionReconciliationRequired
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / 'tools/anf'))
    from anf.app import create_review_app
    from anf.service import Settings
    class Browser:
        evidence = []
        def __init__(self, *args): pass
        def close(self): pass
    settings = Settings(tmp_path/'data', tmp_path/'profile', tmp_path/'reviews')
    rid, old_id, wid = 'a'*32, 'b'*32, 'c'*32
    request = dict(activity_id='P123', sheets=['scope'], workbook_id=wid)
    prior = dict(review_id=rid, state='RUNNING', brand='ANF', file_sha256='d'*64,
                 request=request, collection=snapshot(), errors=[], archive_status='SAVED')
    first = create_review_app(settings, Browser)
    first.state.service.records.create(prior)
    legacy = {**prior, 'review_id': old_id}
    legacy.pop('collection')
    first.state.service.records.create(legacy)
    first.state.service.close()
    recovered_app = create_review_app(settings, Browser)
    assert not recovered_app.state.service.workbooks
    assert 'collection' not in recovered_app.state.service.get_review(old_id)
    origin, app_id = 'https://pilot.test', 'p4-anf-hco-review'
    def authority_response(req):
        data = json.loads(req.content)
        return httpx.Response(200, json={**data, 'employee_id': 'owner', 'execution_id': 'exec', 'execution_target': 'EMPLOYEE_AGENT'})
    authority = PilotAuthority(origin, origin, None, httpx.MockTransport(authority_response))
    remote_app = create_pilot_app(tmp_path/'p4', authority,
                 [dict(tool='anf', brand='ANF', brand_id='anf', application_id=app_id, shop_id='ANF0S01')])
    fields = dict(tool='anf', brand='ANF', brand_id='anf', application_id=app_id, shop_id='ANF0S01', pilot=1,
                  standard_sha256='d'*64, execution_id='exec', parameters=request,
                  operation='activity_review', execution_contract=EXECUTION_CONTRACT)
    task = remote_app.state.pilot.state.create('owner', 'new', fields)
    tid = task['task_id']
    assignment = dict(task_id=tid, payload_ref=tid, execution_id='exec', brand_id='anf', application_id=app_id,
                      execution_target='EMPLOYEE_AGENT', task_type='review', lease_id='lease', fencing_token=7)
    journal = tmp_path/'worker.json'
    journal.write_text(json.dumps(dict(execution_id='exec', review_id=rid, workbook_id=wid)))
    headers = {'Authorization': 'Bearer synthetic', 'X-P4-Resource-Id': 'device', 'X-P4-Resource-Generation': '1', 'X-P4-Anf-Protocol': 'AF_HCO_REVIEW_V1'}
    with TestClient(recovered_app) as local, TestClient(remote_app, base_url=origin, headers=headers) as remote:
        original_get = local.get
        def recovery_only(path, *args, **kwargs):
            assert path.startswith('/api/reviews/'), 'must not require lost workbook registration before publishing interruption'
            return original_get(path, *args, **kwargs)
        monkeypatch.setattr(local, 'get', recovery_only)
        monkeypatch.setattr(local, 'post', lambda *a, **k: pytest.fail('interrupted source must not run again'))
        with pytest.raises(ExecutionReconciliationRequired, match='ANF_EXECUTION_INTERRUPTED'):
            run_af_hco_review_assignment(remote, local, assignment, verify_lease=lambda: None, journal=journal)
        stored = remote_app.state.pilot.state.get(tid)
        assert stored['progress_status'] == 'UNKNOWN'
        assert stored['collection']['state'] == 'UNKNOWN'
        assert stored['collection']['error_code'] == 'INTERNAL_ERROR'
        assert stored['collection']['finished_at'] is not None
        assert stored['collection']['products'] == prior['collection']['products']
        assert projection({**stored, '_pilot_archive': {}})['collection'] == stored['collection']
