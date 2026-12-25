"""AF/HCO rules and browser workflow against a simulated Core workspace."""
from copy import deepcopy
from hashlib import sha256
from io import BytesIO
import json

from fastapi import HTTPException
from fastapi.testclient import TestClient
import httpx
from openpyxl import Workbook
import pytest

from p4.af_hco.domain import (
    APPLICATION_ID, BRAND_IDS, BRAND_SHOPS, ReviewError, compare_stage_products, normalize_product_code,
)
from p4.af_hco.evidence import Promotion, ReviewEvidence, SCHEDULED, evaluate_evidence
from p4.af_hco.periods import check_periods
from p4.af_hco.service import AfHcoReviewModule
from p4.af_hco.sit_runtime import ReviewTransport, create_sit_app
from p4.af_hco.tasks import public, summary
from p4.af_hco.workbooks import (
    AF_HCO_SOURCE_FILE_BYTES, ColumnFilter, SheetFilter, WorkbookTooLarge,
    inspect_workbook, read_filter_values, read_selected_sheets,
)
from p4.core_files import FileArchiveError, canonical, digest
from p4.runtime_base import ReviewServiceConfig, create_review_service_app
from p4.web_auth import CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE
from p4.workspace_store import CoreWorkspaceStore, ReviewFileGateway

PUBLIC = 'https://portal.example.invalid'
CORE = 'https://core.example.invalid'
BASE = '/api/p4/v1'
ANF = BASE + '/anf/'
CREATE = ANF + 'workbook-preparations'
JOBS = ANF + 'browser-comparisons'
START = '2026-12-21 00:00:00'
END = '2026-12-24 23:59:59'
CLOSE = '2026-12-22 23:59:59'
NEXT = '2026-12-23 00:00:00'
KEY = {'Idempotency-Key': 'one'}
SELECTION = dict(sheets=['本期', '副表'], baseline_sheet='上期')


def scope(brand):
    return dict(brand_id=BRAND_IDS[brand], application_id=APPLICATION_ID, shop_id=BRAND_SHOPS[brand])


def workbook(new='0002'):
    book = Workbook()
    book.remove(book.active)
    for title in ('上期', '本期', '副表'):
        sheet = book.create_sheet(title)
        sheet.append(['标题'])
        sheet.append(['Brand', 'KIC', 'Price Flag', 'sale专区', '促销生效时间', '颜色'])
        for brand in BRAND_IDS:
            sheet.append([brand, '0001', 'RL', '', '12.21-12.22', '白'])
            if title != '上期':
                sheet.append([brand, new, 'RL', 'Y-新增', '12.21-12.22', '红'])
            sheet.append([brand, '0099', '折扣', '', '', '白'])
    buf = BytesIO()
    book.save(buf)
    return buf.getvalue()


def test_header_filters_stage_and_input_limits(monkeypatch):
    data = workbook()
    inspection = inspect_workbook(data, brand='HCO')
    assert [row['header_row'] for row in inspection] == [2, 2, 2]
    assert not inspect_workbook(data, header_row=1)[0]['valid']
    assert read_filter_values(data, '本期', 2, 'ANF')['values'][0]['count'] == 2
    rule = SheetFilter('本期', ('RL',), (ColumnFilter(5, ('s:红',)),))
    selected, = read_selected_sheets(data, ['本期'], 'HCO', ['本期'], (rule,), header_row=2)
    assert selected.codes == selected.new_codes == ('0002',)
    with pytest.raises(ReviewError):
        compare_stage_products('本期', '上期', ['0001'], ['0002'], ['0002'], [])
    with pytest.raises(ReviewError):
        normalize_product_code(12)
    with pytest.raises(ReviewError):
        read_selected_sheets(workbook(12), ['本期'])
    with pytest.raises(ReviewError):
        inspect_workbook(b'invalid')
    with pytest.raises(WorkbookTooLarge):
        inspect_workbook(b'x' * (AF_HCO_SOURCE_FILE_BYTES + 1))
    monkeypatch.setattr('p4.af_hco.workbooks.AF_HCO_SOURCE_EXPANDED_BYTES', 1000)
    with pytest.raises(WorkbookTooLarge):
        inspect_workbook(data)


def window(pid, scheduled=True):
    item = dict(id=pid, start=START, end=END, kind=2)
    if scheduled:
        item.update(original_end=END, timing_end=CLOSE, deadline_status=SCHEDULED, cus_service_id=pid)
    return item


def detail(pid='P1', scheduled=True):
    return dict(**window(pid, scheduled), label='活动', sharable=True, shareType='PRICE', all_products=False)


def scan(brand='ANF', pid='P1', scheduled=True):
    return dict(**window(pid, scheduled), shop=BRAND_SHOPS[brand], sub_type='ITEM_ACTIVITY',
                status=2, final_status=6)


def evidence(brand='ANF'):
    return dict(target=detail(), scan=[scan(brand)], peers=[], list_total=1, checked_at=CLOSE, elapsed_ms=25)


@pytest.mark.parametrize('conflict', [
    {'timing_end': NEXT}, {'timing_end': None}, {'timing_end': 'invalid'},
    {'timing_end': '2026-12-20 23:59:59'}, {'timing_end': '2026-12-25 00:00:00'},
    {'cus_service_id': 'P9'}, {'cus_service_id': None}, {'deadline_status': 'ORIGINAL'},
    {'deadline_status': 'UNCONFIRMED'},
])
def test_ambiguous_target_cannot_match(conflict):
    source = evidence()
    source['scan'][0].update(conflict)
    review = ReviewEvidence(**source)
    result = evaluate_evidence(review, 'P1', ['0001'])
    assert result['deadline_review_status'] == 'UNCONFIRMED'
    assert result['duplicate_check']['pending_ids'] == ['P1']
    groups = check_periods([dict(codes=['0001'], periods=['12.21-12.24'])], ['0001'], review.target)
    assert groups == [dict(codes=['0001'], value='12.21-12.24', status='UNCONFIRMED')]


def test_both_sides_confirm_effective_end_inclusive_and_peer_conflict():
    source = evidence()
    source['scan'][0]['end'] = CLOSE
    source['scan'].append(scan(pid='P2'))
    source.update(peers=[dict(detail('P2'), codes=['0001'])], list_total=2)
    result = evaluate_evidence(ReviewEvidence(**source), 'P1', ['0001'])
    assert result['activity']['original_end'] == END
    assert result['activity']['end'] == result['duplicate_check']['matches'][0]['end'] == CLOSE
    assert not result['target_expired']
    source['checked_at'] = NEXT
    result = evaluate_evidence(ReviewEvidence(**source), 'P1', ['0001'])
    assert result['target_expired'] and not result['overlaps']
    source.update(target=detail(scheduled=False))
    source['scan'][0] = scan(scheduled=False)
    assert not evaluate_evidence(ReviewEvidence(**source), 'P1', ['0001'])['overlaps']
    source['peers'][0]['timing_end'] = NEXT
    result = evaluate_evidence(ReviewEvidence(**source), 'P1', ['0001'])
    duplicate = result['duplicate_check']
    assert duplicate['unconfirmed_deadline_ids'] == duplicate['pending_ids'] == ['P2']
    assert result['deadline_review_status'] == 'UNCONFIRMED'


def test_original_dates_never_infer_close_and_legacy_year_rollover():
    source = evidence()
    source.update(target=detail(scheduled=False), scan=[dict(scan(scheduled=False), end=CLOSE)])
    assert ReviewEvidence(**source).target.deadline_status == 'UNCONFIRMED'
    promo = Promotion(**dict(detail(scheduled=False), end='2027-01-01 23:59:59'))
    rows = [dict(codes=['01', '02', '03'], periods=['12.21-1.1', '', 'bad'])]
    statuses = [g['status'] for g in check_periods(rows, rows[0]['codes'], promo)]
    assert statuses == ['MATCH', 'NOT_PROVIDED', 'UNCONFIRMED']


class Core:
    """Enforce revision and JSON wire semantics of TaskWorkspaceClient."""
    def __init__(self):
        self.rows = {}

    def create(self, tid, owner, key, fingerprint, payload, summary):
        assert not self.rows
        self.rows[tid] = dict(task_id=tid, employee_id=owner, idempotency_key=key,
                              request_sha256=fingerprint, payload=payload, summary=summary, revision=1)
        return self.get(tid)

    def get(self, tid):
        if tid not in self.rows:
            raise HTTPException(404)
        return deepcopy(self.rows[tid])

    def list(self, owner, *, cursor, idempotency_key):
        return dict(items=[r for r in self.rows.values() if r['employee_id'] == owner
                          and idempotency_key in (None, r['idempotency_key'])], next_cursor=None)

    def replace(self, tid, revision, payload, summary):
        assert revision == self.rows[tid]['revision']
        assert json.loads(canonical(payload)) == payload
        assert len(canonical(summary)) < 32 * 1024
        self.rows[tid].update(payload=payload, summary=summary, revision=revision + 1)
        return self.get(tid)


class Files:
    pending = False
    uploads = 0
    expired = False

    def upload_archived(self, task, item, content):
        self.uploads += 1
        self.operation = item['operation_id']
        self.content = content
        if self.pending:
            raise httpx.ReadTimeout('unknown')
        return 'file-1'

    def recover_receipt(self, task, item):
        assert item['operation_id'] == self.operation
        return None if self.pending else 'file-1'

    def download_original(self, task, *, operation_id, expected_size, expected_sha256):
        if self.expired:
            raise FileArchiveError('FILE_RETENTION_EXPIRED')
        assert operation_id == self.operation
        return self.content


class Auth:
    owner = 'employee'
    allowed = set(BRAND_IDS.values())

    def authenticate(self, request, *, brand_id, application_id, actions):
        assert 'view' in actions and application_id == APPLICATION_ID
        if brand_id not in self.allowed:
            raise HTTPException(403)
        return self.owner


@pytest.fixture()
def service():
    auth, files = Auth(), Files()
    cores = {(bid, APPLICATION_ID): Core() for bid in BRAND_IDS.values()}
    config = ReviewServiceConfig(PUBLIC, CORE, frozenset(cores))
    app = create_review_service_app(config, modules=[AfHcoReviewModule()], authorizer=auth,
                                    store=CoreWorkspaceStore(cores), files=files)
    with TestClient(app, headers={'Origin': PUBLIC}) as client:
        yield client, auth, files, cores


def upload(client, query, data, path=CREATE, selection=None):
    return client.post(path, params=query, files={'file': ('原表.xlsx', data)},
                       data={'selection': json.dumps(selection or {})}, headers=KEY)


def ok(response):
    assert response.status_code == 200, response.text
    return response.json()


def test_browser_snapshot_projects_bound_execution_and_lease():
    job = dict(preparation_id='task', activity_id='P1', preview_sha256='a' * 64, brand='ANF',
               execution_id='execution-1', expires_at=4102444800, status='RUNNING',
               stage='READ', read=1, total=2)
    task = dict(execution_device='browser', preparation_state='FROZEN', execution_id=job['execution_id'],
                _browser_job=dict(job, claim_digest='b' * 64))
    projected = summary(task)
    assert projected['execution_id'] == task['execution_id']
    assert projected['browser_job'] == job


def test_public_preserves_legacy_browser_job_result():
    legacy = dict(activity_id='P1', sheets=[dict(missing_in_activity=['0002'])])
    assert public({'_browser_job': dict(status='COMPLETED', result=legacy)})['result'] == legacy


@pytest.fixture()
def frozen_job(service):
    client, _, _, cores = service
    query, data = scope('ANF'), workbook()
    tid = ok(upload(client, query, data))['preparation']['task_id']
    row = cores[BRAND_IDS['ANF'], APPLICATION_ID].rows[tid]
    preview = ok(upload(client, query, data, ANF + 'workbook-previews', SELECTION))
    binding = dict(preparation_id=tid, activity_id='P1', preview_sha256=preview['preview_sha256'])
    issued = '2026-12-25T00:00:00.123456789Z'
    due = '2026-12-25T08:01:00+08:00'
    plan = dict(parameters=dict(SELECTION, activity_id='P1'), preview_sha256=binding['preview_sha256'],
                dispatch_issued_at=issued, scheduled_for=due)
    freeze = CREATE + '/' + tid + '/freeze'
    ok(client.post(freeze, params=query, headers=KEY, json=plan))
    task = row['payload']['task']
    assert task['dispatch_issued_at'] == issued
    assert task['scheduled_for'] == row['summary']['scheduled_for'] == due
    assert 'execution_id' not in task

    def post(action, **fields):
        return client.post(JOBS, params=query, headers={'X-ANF-Job': action}, json=dict(binding, **fields))

    return row, post


def test_formal_browser_execution_and_heartbeat(frozen_job, monkeypatch):
    row, post = frozen_job
    now = 1800000000
    monkeypatch.setattr('p4.af_hco.jobs.time', lambda: now)
    request = dict(task_name='核对', execution_id='execution-1')

    def check(status, expires):
        task, projected = row['payload']['task'], row['summary']
        job, view = task['_browser_job'], projected['browser_job']
        assert task['execution_id'] == projected['execution_id'] == 'execution-1'
        assert job['execution_id'] == view['execution_id'] == 'execution-1'
        assert job['status'] == view['status'] == status
        assert job['expires_at'] == view['expires_at'] == expires
        assert 'claim_digest' not in view

    queued = ok(post('create', **request))
    check('QUEUED', now + 1800)
    now += 60
    assert ok(post('create', **request)) == ok(post('create', task_name='核对')) == queued
    conflict = post('create', task_name='核对', execution_id='other')
    assert conflict.status_code == 409 and conflict.json()['detail'] == 'BROWSER_JOB_CONFLICT'
    claim = 'a' * 32
    ok(post('claim', claim_id=claim))
    check('RUNNING', now + 300)
    now += 20
    ok(post('progress', claim_id=claim, stage='READ', read=1, total=2))
    check('RUNNING', now + 300)
    now += 20
    assert ok(post('claim', claim_id=claim))['stage'] == 'READ'
    check('RUNNING', now + 300)
    codes = ['0001', '0002']
    capture = dict(brand='ANF', shop_id='ANF0S01', activity_id='P1', total=2,
                   pages=[dict(number=1, codes=codes)], first_codes=codes, last_codes=codes)
    ok(post('finish', claim_id=claim, capture=capture))
    check('COMPLETED', now + 300)
    assert post('cancel').status_code == 409


@pytest.mark.parametrize('running', [False, True])
def test_cancel_prebound_browser_job(frozen_job, running):
    row, post = frozen_job
    row['payload']['task']['execution_id'] = row['summary']['execution_id'] = 'execution-1'
    conflict = post('create', task_name='核对', execution_id='other')
    assert conflict.status_code == 409 and conflict.json()['detail'] == 'BROWSER_JOB_CONFLICT'
    assert '_browser_job' not in row['payload']['task']
    assert ok(post('create', task_name='核对'))['execution_id'] == 'execution-1'
    claim = 'b' * 32
    if running:
        ok(post('claim', claim_id=claim))
        assert 'claim_digest' in row['payload']['task']['_browser_job']
    cancelled = ok(post('cancel'))
    assert cancelled['status'] == 'CANCELLED' and cancelled['expires_at'] == 0
    assert row['summary']['browser_job'] == cancelled
    assert 'claim_digest' not in row['payload']['task']['_browser_job']
    assert post('progress', claim_id=claim, stage='READ').status_code == 409


def test_resume_refreshes_queue_timeout(frozen_job, monkeypatch):
    _, post = frozen_job
    claim = 'c' * 32
    ok(post('create', task_name='核对'))
    ok(post('claim', claim_id=claim))
    ok(post('fail', claim_id=claim, stage='FAILED'))
    monkeypatch.setattr('p4.af_hco.jobs.time', lambda: 1800000000)
    resumed = ok(post('resume'))
    assert resumed['status'] == 'QUEUED' and resumed['expires_at'] == 1800001800
    assert post('claim', claim_id=claim).status_code == 409


@pytest.mark.parametrize('brand', ['ANF', 'HCO'])
def test_browser_workflow_and_retention(service, brand):
    client, auth, files, cores = service
    query, data = scope(brand), workbook()
    core = cores[BRAND_IDS[brand], APPLICATION_ID]
    assert ok(client.get(BASE + '/pilot-shops', params=query))['items'][0]['shop_id'] == query['shop_id']
    ok(upload(client, query, data, ANF + 'workbook-inspections'))
    ok(upload(client, query, data, ANF + 'workbook-filter-values', dict(sheet_name='本期', column_index=2)))
    preview = ok(upload(client, query, data, ANF + 'workbook-previews', SELECTION))
    assert preview['additive_checked'] and not core.rows and not files.uploads
    prep = ok(upload(client, query, data))['preparation']
    tid = prep['task_id']
    assert ok(upload(client, query, data))['preparation'] == prep
    assert upload(client, query, workbook('0033')).status_code == 409
    row = core.rows[tid]
    assert row['summary']['retention_lifecycle'] == 'DRAFT'
    stored = ok(client.post(ANF + 'workbook-previews', params=query,
                            json=dict(preparation_id=tid, selection=SELECTION)))
    assert stored['preview_sha256'] == preview['preview_sha256']
    freeze = CREATE + '/' + tid + '/freeze'
    plan = dict(parameters=dict(SELECTION, activity_id='P1'), preview_sha256=preview['preview_sha256'])
    assert client.post(freeze, params=query, headers=KEY, json=dict(plan, preview_sha256='0'*64)).status_code == 409
    fingerprint = plan['preview_sha256']
    stub = {fingerprint: {'result': {'preview_sha256': fingerprint}}}
    row['payload']['task']['_preparation_results'] = {fingerprint: {'result': preview}, '0' * 64: {}}
    for _ in range(2):
        assert ok(client.post(freeze, params=query, headers=KEY, json=plan))['retention_lifecycle'] == 'COMMITTED'
        assert row['payload']['task']['_preparation_results'] == stub
    frozen = row['payload']['task']
    assert 'dispatch_issued_at' not in frozen and 'scheduled_for' not in row['summary']
    assert frozen['_freeze_sha256'] == digest(dict(parameters=frozen['parameters'], header_row=None,
                                                  preview_sha256=fingerprint, execution_device='browser'))
    binding = dict(preparation_id=tid, activity_id='P1', preview_sha256=plan['preview_sha256'])

    def post(action, **fields):
        return client.post(JOBS, params=query, headers={'X-ANF-Job': action}, json=dict(binding, **fields))

    queued = ok(post('create', task_name='核对'))
    assert queued['status'] == 'QUEUED' and 'execution_id' not in queued
    assert 'execution_id' not in row['payload']['task']
    assert len(ok(client.get(JOBS, params=query))['jobs']) == 1
    claim = 'a' * 32
    ok(post('claim', claim_id=claim))
    assert post('claim', claim_id='b'*32).status_code == 409
    assert post('resume').status_code == 409
    ok(post('progress', claim_id=claim, stage='READ', read=1, total=2))
    codes = ['0001', '0009']
    capture = dict(brand=brand, shop_id=query['shop_id'], activity_id='P1', total=2, evidence=evidence(brand),
                   pages=[dict(number=1, codes=codes)], first_codes=codes, last_codes=codes)
    for bad in (dict(last_codes=['foo']), dict(shop_id='ANF0S01' if brand == 'HCO' else 'HCO0S01')):
        assert post('finish', claim_id=claim, capture=dict(capture, **bad)).status_code == 409
    row['payload']['task']['_preparation_results'][fingerprint]['result'] = preview
    for _ in range(2):
        result = ok(post('finish', claim_id=claim, capture=capture))['result']
        assert result['review']['period_check'][0]['status'] == 'MATCH'
        assert len(result['sheets']) == 2
        for sheet in result['sheets']:
            assert sheet['missing_in_activity'] == ['0002'] and sheet['extra_in_activity'] == ['0009']
            assert sheet['stage']['missing_new'] == ['0002']
    task = row['payload']['task']
    assert files.uploads == 1
    assert task['_preparation_results'] == stub
    assert task['_browser_job']['result'] == dict(preview_sha256=fingerprint, activity_id='P1', total=2)
    assert task['result'] == public(task)['result'] == result
    assert 'result' not in row['summary']['browser_job']
    assert row['summary']['retention_lifecycle'] == 'TERMINAL'
    assert b'0009' not in canonical(row['summary']['summary'])
    url = BASE + '/tasks/' + tid
    assert client.get(url + '/original', params=query).content == data
    assert ok(client.get(url, params=query))['result'] == result
    files.expired = True
    assert client.get(url + '/original', params=query).status_code == 410
    row['payload'] = {'retention_state': 'DETAIL_PRUNED'}
    summary = ok(client.get(BASE + '/tasks', params=query))['items'][0]['summary']
    assert ok(client.get(url, params=query))['summary'] == summary
    assert summary['sheets'][0]['missing_count'] == 1 and summary['activity']['end'] == CLOSE
    assert client.get(url + '/original', params=query).status_code == 410


def test_uncertain_upload_recovers_only_the_reserved_operation(service):
    client, _, files, cores = service
    files.pending = True
    data = workbook()
    for _ in range(2):
        assert upload(client, scope('ANF'), data).status_code == 503
    row, = cores[BRAND_IDS['ANF'], APPLICATION_ID].rows.values()
    assert row['summary']['state'] == 'ORIGINAL_PENDING'
    query = dict(scope('ANF'), idempotency_key='one')
    pending = ok(client.get(CREATE, params=query))['preparation']
    assert pending['task_id'] == row['task_id'] and pending['original_state'] == 'PENDING'
    files.pending = False
    lookup = ok(client.get(CREATE, params=query))
    assert lookup['preparation']['file_id'] == 'file-1' and files.uploads == 1
    assert ok(client.get(ANF+'task-preparations', params=query))['task']['task_id'] == row['task_id']


def test_owner_permissions_shop_and_historical_results(service):
    client, auth, files, cores = service
    tid = ok(upload(client, scope('ANF'), workbook()))['preparation']['task_id']
    row = cores[BRAND_IDS['ANF'], APPLICATION_ID].rows[tid]
    task = row['payload']['task']
    legacy = dict(activity=dict(end=END), status='MATCH')
    task.pop('retention_lifecycle')
    task.update(state='COMPLETED', review_result=legacy)
    row['payload']['archive'] = dict(inputs=dict(state='VERIFIED', files=[task.pop('original_file')]))
    path = BASE + '/tasks/' + tid
    assert ok(client.get(path, params=scope('ANF')))['review_result'] == legacy
    assert client.get(path+'/original', params=scope('ANF')).content == files.content
    assert client.get(path, params=scope('HCO')).status_code == 404
    assert client.get(path, params=dict(scope('ANF'), shop_id='HCO0S01')).status_code == 404
    auth.owner = 'other'
    assert client.get(path+'/original', params=scope('ANF')).status_code == 404
    auth.allowed = {BRAND_IDS['ANF']}
    for url in (BASE+'/tasks', path, path+'/original', JOBS, CREATE):
        assert client.get(url, params=dict(scope('HCO'), idempotency_key='one')).status_code == 403
    assert upload(client, scope('HCO'), workbook()).status_code == 403
    assert files.uploads == 1


def sit_env():
    pilots, trust = [], []
    env = {'ENV_ORIGIN': 'sit', 'OPS_BUSINESS_CORE_WORKLOAD_SECRET': 'w'*64}
    for i, brand in enumerate(BRAND_IDS):
        workspace, signer = f'OPS_P4_{brand}_WORKSPACE_SECRET', f'OPS_P4_{brand}_STOP_PROOF_SECRET'
        pilots.append(dict(scope(brand), brand=brand, tool='anf', workspace_secret_env=workspace))
        trust.append(dict(brand_id=BRAND_IDS[brand], store_id=BRAND_SHOPS[brand], application_id=APPLICATION_ID,
                          key_id=brand, secret_env=signer))
        env[workspace], env[signer] = str(i)*64, str(i+2)*64
    trust.extend(dict(brand_id=str(i), application_id='other', store_id=str(i),
                      key_id=str(i), secret_env='UNAVAILABLE') for i in range(3))
    env['OPS_AF_HCO_REVIEW_CONFIG_JSON'] = json.dumps(dict(public_origin=PUBLIC, core_origin=CORE,
                                                          review_pilots=pilots))
    env['OPS_P4_STOP_PROOF_TRUST_JSON'] = json.dumps(trust)
    return env


def test_sit_ignores_unenrolled_secrets_and_rejects_reuse():
    env = sit_env()
    app = create_sit_app(env)
    with TestClient(app) as client:
        assert ok(client.get('/api/health'))['modules'] == ['af-hco-review']
        assert client.get(BASE + '/tasks', params=scope('ANF')).status_code == 401
        clients = app.state.review_runtime.store.clients
        for brand in BRAND_IDS:
            assert clients[BRAND_IDS[brand], APPLICATION_ID].bearer() == env[f'OPS_P4_{brand}_WORKSPACE_SECRET']
    assert app.state.review_runtime.files.transport.http.is_closed
    for bad in (dict(ENV_ORIGIN='unknown'), dict(OPS_P4_STOP_PROOF_TRUST_JSON='[]'),
                dict(OPS_P4_HCO_WORKSPACE_SECRET=env['OPS_P4_ANF_WORKSPACE_SECRET'])):
        with pytest.raises(ValueError):
            create_sit_app(dict(env, **bad))


def test_large_original_read_uses_task_scope_and_verified_bytes():
    data = b'x' * AF_HCO_SOURCE_FILE_BYTES
    fingerprint = sha256(data).hexdigest()

    def handle(request):
        if request.url.path.endswith('/service-credentials'):
            assert json.loads(request.content)['task_id'] == 'task'
            return httpx.Response(200, json=dict(token_type='Bearer', access_token='test',
                                                expires_at='2099-01-01T00:00:00Z'))
        assert request.url.path.endswith('/service-file-uploads/op/content')
        return httpx.Response(200, content=data, headers={'content-type': 'application/octet-stream',
                                                         'x-file-sha256': fingerprint})

    transport = ReviewTransport(CORE, lambda: 'test', http_transport=httpx.MockTransport(handle))
    try:
        gateway = ReviewFileGateway(transport)
        args = dict(task=dict(scope('ANF'), task_id='task'), operation_id='op', expected_size=len(data))
        assert gateway.download_original(**args, expected_sha256=fingerprint) == data
        with pytest.raises(FileArchiveError):
            gateway.download_original(**args, expected_sha256='0'*64)
    finally:
        transport.close()


def test_sit_http_binding_and_archive_are_isolated(monkeypatch):
    env, store, calls = sit_env(), {}, []
    data = workbook()
    query = scope('ANF')
    task_path = f"service-task-workspaces/P4/{APPLICATION_ID}/{BRAND_IDS['ANF']}/tasks"

    def handle(self, request):
        path = request.url.path.removeprefix('/api/core/v1/')
        assert request.url.host == 'core.example.invalid'
        method = request.method
        calls.append((method, path))
        if path.startswith('me') or path.startswith('service-task-bindings/'):
            assert 'authorization' not in request.headers and SESSION_COOKIE in request.headers['cookie']
        else:
            assert 'cookie' not in request.headers
        if path == 'me':
            return httpx.Response(200, json={'employee_id': 'employee'})
        if path == 'me/permissions':
            assert request.url.params['brand_id'] == query['brand_id']
            return httpx.Response(200, json={'permissions': [
                dict(action=a) for a in ('view', 'execute', 'file.upload', 'file.download')
            ]})
        if path.startswith(task_path):
            assert request.headers['authorization'] == 'Bearer ' + env['OPS_P4_ANF_WORKSPACE_SECRET']
            if method == 'POST':
                store.update(json.loads(request.content), revision=1)
            elif path == task_path:
                return httpx.Response(200, json={'items': [store] if store else []})
            elif method == 'PUT':
                body = json.loads(request.content)
                assert store['revision'] == body.pop('expected_revision')
                store.update(body, revision=store['revision']+1)
            return httpx.Response(200, json=store)
        tid = store['task_id']
        archive_scope = dict(module_id='P4', brand_id=query['brand_id'], application_id=APPLICATION_ID, task_id=tid)
        if path == 'service-task-intents':
            assert json.loads(request.content) == dict(archive_scope, employee_id='employee')
            return httpx.Response(200, json=dict(state='PENDING', binding_id='binding'))
        if path == 'service-task-bindings/' + tid:
            assert request.headers[CSRF_HEADER] == 'echo' and request.headers['origin'] == PUBLIC
            return httpx.Response(200, json=dict(state='ACTIVE', binding_id='binding'))
        if path == 'service-credentials':
            assert calls[-2] == ('PUT', 'service-task-bindings/' + tid)
            assert json.loads(request.content) == archive_scope
            return httpx.Response(200, json=dict(token_type='Bearer', access_token='test',
                                                expires_at='2099-01-01T00:00:00Z'))
        assert path == 'service-file-uploads/' + store['payload']['task']['original_file']['operation_id']
        if method == 'GET':
            return httpx.Response(404, json={'error': {'code': 'ARCHIVE_RECEIPT_NOT_FOUND'}})
        assert request.content == data and method == 'PUT'
        return httpx.Response(201, json=dict(scope=archive_scope, file_id='file-1', size=len(data),
                                            sha256=sha256(data).hexdigest(), original_name='原表.xlsx',
                                            file_role='original'))

    monkeypatch.setattr(httpx.HTTPTransport, 'handle_request', handle)
    headers = {'Origin': PUBLIC, CSRF_HEADER: 'echo', 'Cookie': f'{SESSION_COOKIE}=user; {CSRF_COOKIE}=echo'}
    with TestClient(create_sit_app(env), headers=headers) as client:
        assert ok(upload(client, query, data))['preparation']['file_id'] == 'file-1'
        store.update(retention_state='DETAIL_PRUNED', detail_pruned_at='2027-07-01T00:00:00Z')
        assert ok(client.get(BASE + '/tasks', params=query))['items'][0]['retention_state'] == 'DETAIL_PRUNED'
