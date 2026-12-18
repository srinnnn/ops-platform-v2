"""Synthetic original-file preparation through the real pilot authorization routes."""
from copy import deepcopy
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory

import httpx
from fastapi import HTTPException
from fastapi.testclient import TestClient
from openpyxl import Workbook
import pytest

from p4 import anf_preparation
from p4.tools.anf.anf import workbooks
from p4.pilot import create_pilot_app
from p4.pilot_authority import PilotAuthority
from p4.pilot_state import CorePilotState
from p4.web_authority import SESSION, CSRF
from platform_task_workspace import TaskWorkspaceClient


APP = 'p4-anf-hco-review'
ORIGIN = 'https://pilot.test'
PREFIX = '/api/p4/v1/anf/'
WRITE = {'Origin': ORIGIN, 'X-CSRF-Token': 'synthetic-csrf'}
SCOPES = [dict(brand=b, tool='anf', brand_id=b.lower(), shop_id=b+'-shop', application_id=APP)
          for b in ('ANF', 'HCO')]


def scope(brand='ANF'):
    return dict(brand_id=brand.lower(), application_id=APP, shop_id=brand+'-shop')


def workbook():
    book = Workbook()
    baseline = book.active
    baseline.title = 'baseline'
    baseline.append(['Brand', 'Price Flag', '商品编号', 'Group', 'sale专区'])
    for brand in ('ANF', 'HCO'):
        baseline.append([brand, 'RL', 'SYNTHETIC01', 'A', None])
    current = book.create_sheet('current')
    current.append(['Brand', 'Price Flag', '商品编号', 'Group', 'sale专区'])
    for brand in ('ANF', 'HCO'):
        current.append([brand, 'RL', 'SYNTHETIC01', 'A', None])
        current.append([brand, 'RL', 'SYNTHETIC02', 'B', 'Y-新增'])
        current.append([brand, 'RL', 'SYNTHETIC02', 'B', 'Y-新增'])
        current.append([brand, 'OTHER', 'SYNTHETIC03', 'B', None])
    book.create_sheet('invalid').append(['unrelated'])
    output = BytesIO()
    book.save(output)
    book.close()
    return output.getvalue()


@pytest.fixture
def api(tmp_path, request):
    policy = {'actions': ['view', 'execute', 'file.upload']}
    def core(request):
        owner = request.headers.get('cookie', '').split(SESSION+'=')[-1].split(';')[0]
        if request.url.path.endswith('/me'):
            return httpx.Response(200, json={'employee_id': owner})
        if request.url.path.endswith('/me/permissions'):
            return httpx.Response(200, json={
                'employee_id': owner, 'brand_id': request.url.params['brand_id'],
                'permissions': [dict(module_id='P4', application_id=APP, action=a) for a in policy['actions']],
            })
        raise AssertionError(request.url)
    authority = PilotAuthority(ORIGIN, ORIGIN, None, transport=httpx.MockTransport(core))
    app = create_pilot_app(tmp_path/'state', authority, getattr(request, 'param', SCOPES))
    with TestClient(app, base_url=ORIGIN) as client:
        client.cookies.update({SESSION: 'employee-one', CSRF: 'synthetic-csrf'})
        yield client, policy, app.state.pilot


def post(api, route, selection, brand='ANF', *, content=None, **kwargs):
    return api.post(PREFIX+route, params=scope(brand), headers=WRITE,
        files={'file': ('original.xlsx', workbook() if content is None else content)},
        data={'selection': json.dumps(selection)}, **kwargs)


@pytest.mark.parametrize('brand', ['ANF', 'HCO'])
def test_inspection_filters_and_additive_preview_use_original_rules(api, brand, monkeypatch):
    client, _, state = api
    content = workbook()
    opened = []
    original_open = workbooks.open_read_only
    def track_open(path):
        opened.append(path)
        return original_open(path)
    monkeypatch.setattr(workbooks, 'open_read_only', track_open)
    result = post(client, 'workbook-inspections', {}, brand, content=content)
    assert result.status_code == 200, result.text
    assert len(opened) == 1
    assert not opened[0].parent.exists()
    inspected = result.json()
    assert inspected['scope'] == {**scope(brand), 'brand': brand}
    assert inspected['standard_sha256'] == sha256(content).hexdigest()
    assert inspected['file_size'] == len(content) and inspected['file_name'] == 'original.xlsx'
    assert inspected['sheets'][1]['price_flag_options'] == [
        {'value': 'OTHER', 'count': 1}, {'value': 'RL', 'count': 3}]
    assert inspected['sheets'][2] == dict(name='invalid', valid=False, fields={},
        error='表头 Brand 必须且只能出现一次', headers=[],
        estimated_rows=None, price_flag_options=[])
    values = post(client, 'workbook-filter-values', dict(sheet_name='current', column_index=3), brand)
    assert values.status_code == 200, values.text
    assert values.json()['values'] == [dict(key='s:A', label='A', count=1), dict(key='s:B', label='B', count=2)]
    selection = dict(sheets=['current'], baseline_sheet='baseline', filters=[])
    preview = post(client, 'workbook-previews', selection, brand)
    assert preview.status_code == 200, preview.text
    result = preview.json()
    assert result['additive_checked'] is True
    assert [(r['sheet_name'], r['matched_rows'], r['unique_count'], r['is_baseline']) for r in result['sheets']] == [
        ('current', 3, 2, False), ('baseline', 1, 1, True)]
    assert not any(key in json.dumps(result).lower() for key in ('backend_record_count', 'mismatch', 'match_count'))
    filtered = post(client, 'workbook-previews', dict(sheets=['current'], filters=[dict(
        sheet_name='current', price_flags=['OTHER'], columns=[dict(column_index=3, values=['s:B'])])]), brand)
    assert filtered.status_code == 200, filtered.text
    assert filtered.json()['sheets'][0]['matched_rows'] == 1
    assert filtered.json()['additive_checked'] is False
    assert state.state.store.db.execute('SELECT COUNT(*) FROM tasks').fetchone()[0] == 0


def test_inspection_price_flags_keep_normalization_types_and_brand_scope(api):
    client, _, _ = api
    book = Workbook()
    sheet = book.active
    sheet.append(['Brand', 'Price Flag', '商品编号'])
    for brand, flag in [(' HCO ', ' RL '), ('HCO', 'RL'), ('HCO', ' A '), ('HCO', ' '),
                        ('HCO', None), ('HCO', 7), ('HCO', True), (' ', 'X'), ('ANF', 'X')]:
        sheet.append([brand, flag, 'synthetic'])
    buffer = BytesIO()
    book.save(buffer)
    book.close()
    response = post(client, 'workbook-inspections', {}, 'HCO', content=buffer.getvalue())
    assert response.status_code == 200
    assert response.json()['sheets'][0]['price_flag_options'] == [
        {'value': 'A', 'count': 1}, {'value': 'RL', 'count': 2}]


def test_cascading_values_and_business_invalid_selections(api):
    client, _, _ = api
    query = dict(sheet_name='current', column_index=2, columns=[dict(column_index=3, values=['s:B'])])
    result = post(client, 'workbook-filter-values', query)
    assert result.status_code == 200, result.text
    assert result.json()['values'] == [dict(key='s:SYNTHETIC02', label='SYNTHETIC02', count=2)]
    selections = [
        ('workbook-filter-values', {**query, 'column_index': 3}),
        ('workbook-filter-values', {**query, 'price_flags': ['RL', 'RL']}),
        ('workbook-previews', dict(sheets=['current', 'current'])),
        ('workbook-previews', dict(sheets=['current'], baseline_sheet='current')),
        ('workbook-previews', dict(sheets=['missing'])),
        ('workbook-previews', dict(sheets=['current'], filters=[dict(sheet_name='current', columns=[dict(column_index=3, values=['s:missing'])])])),
    ]
    for route, selection in selections:
        rejected = post(client, route, selection)
        assert rejected.status_code == 422, rejected.text
        assert rejected.json()['detail']['code'] == 'INVALID_WORKBOOK'
    # The current stage must not silently lose a baseline product.
    broken = Workbook()
    for sheet in [broken.active, broken.create_sheet('stage')]:
        sheet.append(['Brand', 'Price Flag', '商品编号', 'sale专区'])
    broken.active.title = 'baseline'
    broken.active.append(['ANF', 'RL', 'SYNTHETIC01', None])
    broken['stage'].append(['ANF', 'RL', 'SYNTHETIC02', 'Y-新增'])
    data = BytesIO(); broken.save(data); broken.close()
    rejected = post(client, 'workbook-previews', dict(sheets=['stage'], baseline_sheet='baseline'), content=data.getvalue())
    assert rejected.status_code == 422
    assert '累计口径' in rejected.json()['detail']['message']


@pytest.mark.parametrize('action', ['view', 'execute', 'file.upload'])
def test_permissions_checked_before_any_multipart_or_xlsx_read(api, monkeypatch, action):
    client, policy, _ = api
    policy['actions'].remove(action)
    async def forbidden(*args, **kwargs):
        raise AssertionError('unauthorized file must not be parsed')
        yield  # Preserve Request.stream's lazy async-generator contract.
    monkeypatch.setattr(anf_preparation.Request, 'stream', forbidden)
    response = post(client, 'workbook-inspections', {}, content=b'not a workbook')
    assert response.status_code == 403


def test_session_csrf_and_exact_scope(api):
    client, _, _ = api
    client.cookies.clear()
    assert post(client, 'workbook-inspections', {}).status_code == 401
    client.cookies.update({SESSION: 'employee-one', CSRF: 'synthetic-csrf'})
    assert client.post(PREFIX+'workbook-inspections', params=scope(), content=b'bad multipart').status_code == 403
    for query in [{**scope(), 'shop_id': 'wrong'}, {**scope(), 'brand_id': 'hco'}, {**scope(), 'application_id': 'p1-daily'}]:
        result = client.post(PREFIX+'workbook-inspections', params=query, headers=WRITE, content=b'bad multipart')
        assert result.status_code == 404
    for query in [[*scope().items(), ('brand_id', 'hco')], {**scope(), 'extra': 'x'}]:
        result = client.post(PREFIX+'workbook-inspections', params=query, headers=WRITE, content=b'bad multipart')
        assert result.status_code == 422


@pytest.mark.parametrize('selection', ['{"x":1}', '{"x":1,"x":2}', 'null', '[]', 'true', '{'])
def test_strict_inspection_selection(api, selection):
    client, _, _ = api
    result = client.post(PREFIX+'workbook-inspections', params=scope(), headers=WRITE,
        files={'file': ('original.xlsx', workbook())}, data={'selection': selection})
    assert result.status_code == 422


def test_bounds_duplicate_fields_and_temporary_cleanup(api, monkeypatch):
    client, _, _ = api
    paths = []
    def temp(**kwargs):
        folder = TemporaryDirectory(**kwargs)
        paths.append(Path(folder.name))
        return folder
    monkeypatch.setattr(anf_preparation, 'TemporaryDirectory', temp)
    assert post(client, 'workbook-inspections', {}).status_code == 200
    assert post(client, 'workbook-inspections', {}, content=b'bad workbook').status_code == 422
    assert len(paths) == 1  # Invalid ZIP data is rejected before creating a source file.
    # An early exception inside an open XLSX iterator must also release its ZIP handle.
    assert post(client, 'workbook-filter-values', dict(sheet_name='current', column_index=3,
        columns=[dict(column_index=3, values=['s:B'])])).status_code == 422
    assert len(paths) == 2 and all(not p.exists() for p in paths)
    monkeypatch.setattr(anf_preparation, 'original_file_limit', lambda scope: 16)
    assert post(client, 'workbook-inspections', {}, content=b'x'*17).status_code == 413
    assert client.post(PREFIX+'workbook-inspections', params=scope(), headers=WRITE, content=b'x'*65553).status_code == 413
    assert post(client, 'workbook-inspections', {}, content=b'').status_code == 422
    for files in [
        [('file', ('original.xlsx', b'x')), ('selection', (None, '{}')), ('selection', (None, '{}'))],
        [('file', ('original.xlsx', b'x')), ('selection', (None, '{}')), ('brand_id', (None, 'anf'))],
        [('file', ('../original.xlsx', b'x')), ('selection', (None, '{}'))],
    ]:
        assert client.post(PREFIX+'workbook-inspections', params=scope(), headers=WRITE, files=files).status_code in (400, 422)


@pytest.mark.parametrize('brand', ['ANF', 'HCO'])
def test_lookup_preserves_existing_task_owner_scope_and_does_not_create(api, brand):
    client, _, workspace = api
    query = {**scope(brand), 'idempotency_key': 'original-key'}
    path = PREFIX+'task-preparations'
    missing = client.get(path, params=query)
    assert missing.status_code == 200 and missing.json()['status'] == 'NOT_FOUND' and missing.json()['task'] is None
    body = {**scope(brand), 'tool': 'anf', 'operation': 'activity_review',
        'standard_sha256': 'a'*64, 'parameters': dict(activity_id='P123', sheets=['current'])}
    created = client.post('/api/p4/v1/tasks', json=body, headers={**WRITE, 'Idempotency-Key': 'original-key'})
    assert created.status_code == 201, created.text
    before = workspace.state.store.db.total_changes
    found = client.get(path, params=query)
    assert found.status_code == 200, found.text
    assert found.json()['status'] == 'FOUND' and found.json()['task'] == created.json()
    assert workspace.state.store.db.total_changes == before
    client.cookies.set(SESSION, 'employee-two')
    assert client.get(path, params=query).json()['status'] == 'NOT_FOUND'
    client.cookies.set(SESSION, 'employee-one')
    assert client.get(path, params={**query, 'shop_id': 'other'}).status_code == 404


def test_core_lookup_uses_existing_owner_key_filtered_contract_and_only_gets(tmp_path):
    requests = []
    row = dict(task_id='existing', employee_id='employee', idempotency_key='key', request_sha256='a'*64,
        revision=2, summary={}, payload=dict(task=dict(task_id='existing', employee_id='employee', pilot=1,
            tool='anf', brand='ANF', brand_id='anf', application_id=APP, shop_id='ANF-shop', state='AWAITING_ORIGINAL'), archive={}))
    mode = ['found']
    def transport(request):
        requests.append(request)
        assert request.method == 'GET'
        if request.url.path.endswith('/tasks'):
            assert request.url.params['employee_id'] == 'employee' and request.url.params['idempotency_key'] == 'key'
            items = [] if mode[0] == 'missing' else [{k:v for k,v in row.items() if k != 'payload'}]
            return httpx.Response(200, json=dict(items=items, next_cursor=None))
        if mode[0] == 'wrong-owner':
            return httpx.Response(200, json={**row, 'employee_id': 'intruder'})
        return httpx.Response(200, json=row)
    with httpx.Client(base_url='https://core.invalid/api/core/v1/', transport=httpx.MockTransport(transport)) as http:
        state = CorePilotState({('anf', APP): TaskWorkspaceClient(http, 'P4', APP, 'anf', lambda:'synthetic')})
        found = state.find('employee', 'key', ('anf', APP))
        assert found['task_id'] == 'existing' and 'execution_contract' not in found
        assert 'execution_contract' not in row['payload']['task']
        mode[0] = 'missing'
        assert state.find('employee', 'key', ('anf', APP)) is None
        mode[0] = 'wrong-owner'
        with pytest.raises(HTTPException) as error:
            state.find('employee', 'key', ('anf', APP))
        assert error.value.status_code == 503
    assert len(requests) == 5


@pytest.mark.parametrize('failure', ['wrong-key', 'wrong-scope', 'duplicate', 'pagination', 'timeout'])
def test_core_lookup_fails_closed_on_inconclusive_or_mismatched_readback(failure):
    row = dict(task_id='existing', employee_id='employee', idempotency_key='key', request_sha256='a'*64,
        revision=1, summary={}, payload=dict(task=dict(task_id='existing', employee_id='employee', pilot=1,
            brand_id='anf', application_id=APP, shop_id='ANF-shop'), archive={}))
    def transport(request):
        assert request.method == 'GET'
        if failure == 'timeout':
            raise httpx.ReadTimeout('synthetic unknown readback', request=request)
        if request.url.path.endswith('/tasks'):
            item = {k:v for k,v in row.items() if k != 'payload'}
            if failure == 'wrong-key':
                item['idempotency_key'] = 'another-key'
            return httpx.Response(200, json=dict(items=[item, item] if failure == 'duplicate' else [item],
                next_cursor='1' if failure == 'pagination' else None))
        changed = deepcopy(row)
        changed['payload']['task']['brand_id'] = 'hco'
        return httpx.Response(200, json=changed)
    with httpx.Client(base_url='https://core.invalid/api/core/v1/', transport=httpx.MockTransport(transport)) as http:
        state = CorePilotState({('anf', APP): TaskWorkspaceClient(http, 'P4', APP, 'anf', lambda:'synthetic')})
        with pytest.raises(HTTPException) as error:
            state.find('employee', 'key', ('anf', APP))
        assert error.value.status_code == 503


class PreparationFiles:
    def __init__(self):
        self.data, self.receipts = {}, {}
        self.uploads = self.reads = 0
    def receipt(self, scope, operation_id):
        return self.receipts.get(operation_id)
    def upload(self, scope, operation_id, role, name, content, sha256):
        from p4.core_files import ServiceFileReceipt
        self.uploads += 1
        result = ServiceFileReceipt(operation_id, 'file'+operation_id, len(content), sha256, role, name)
        self.receipts[operation_id] = result
        self.data[operation_id] = content
        return result
    def read_original(self, scope, operation_id, **expected):
        self.reads += 1
        return self.data[operation_id]

@pytest.fixture
def stored_api(api, monkeypatch):
    client, policy, workspace = api
    files = PreparationFiles()
    workspace.scopes = {(b,a,row['brand']+'0S01'):{**row,'shop_id':row['brand']+'0S01'}
                        for (b,a,shop),row in workspace.scopes.items()}
    monkeypatch.setitem(globals(),'scope',lambda brand='ANF': dict(brand_id=brand.lower(), application_id=APP,shop_id=brand+'0S01'))
    workspace.service = files
    monkeypatch.setattr(workspace.authority, 'bind', lambda request, task: None)
    return client, policy, workspace, files

def create_stored(client, content, key='prepare-one'):
    return client.post(PREFIX+'workbook-preparations', params=scope(),
        headers={**WRITE, 'Idempotency-Key':key}, files={'file':('original.xlsx',content)},data={'selection':'{}'})


@pytest.mark.parametrize('line', [1, 2, 3, 5, 21])
def test_header_change_reuses_original_and_binds_preview(stored_api, line):
    client, _, workspace, files = stored_api
    book = Workbook()
    sheet = book.active
    for _ in range(line - 1):
        sheet.append(['标题'])
    sheet.append(['Brand', '商品编号', 'Price Flag-12.17', 'RP/RL'])
    sheet.append(['ANF', '0001', 'RL', 'RP'])
    sheet.append(['ANF', '0002', 'RP', 'RL'])
    content = BytesIO()
    book.save(content)
    raw = content.getvalue()
    initial = create_stored(client, raw).json()
    tid = initial['preparation']['task_id']
    assert initial['sheets'][0]['valid'] == (line <= 20)

    def query(operation, selection, **options):
        return client.post(PREFIX+'workbook-'+operation, params=scope(), headers=WRITE,
                           json=dict(preparation_id=tid, selection=selection, **options))

    assert query('inspections', {}, header_row=line+1).json()['sheets'][0]['valid'] is False
    inspected = query('inspections', {}, header_row=line).json()
    assert inspected['header_row'] == inspected['sheets'][0]['header_row'] == line
    assert inspected['standard_sha256'] == sha256(raw).hexdigest()
    assert not workspace.state.get(tid).get('_preparation_results')
    selected = dict(sheets=[sheet.title], filters=[])
    column = dict(sheet_name=sheet.title, column_index=3)
    assert query('filter-values', column, header_row=line).json()['values'] == [dict(key='s:RP', label='RP', count=1)]
    preview = query('previews', selected, header_row=line).json()
    assert preview['header_row'] == line and preview['sheets'][0]['unique_count'] == 1
    assert query('filter-values', column, header_row=line+1).status_code == 422
    assert query('previews', selected, header_row=line+1).status_code == 422
    if line <= 20:
        auto = query('previews', selected).json()
        assert auto['sheets'] == preview['sheets'] and auto['preview_sha256'] != preview['preview_sha256']
    else:
        assert query('previews', selected).status_code == 422
    body = dict(parameters=dict(**selected, activity_id='P1', product_source='DATA_QUERY'),
                preview_sha256=preview['preview_sha256'])
    frozen = client.post(PREFIX+'workbook-preparations/'+tid+'/freeze', params=scope(),
                         headers={**WRITE, 'Idempotency-Key':'prepare-one'}, json=body)
    assert frozen.status_code == 200, frozen.text
    assert query('inspections', {}, header_row=line).status_code == 409
    assert files.uploads == 1 and list(files.data.values()) == [raw]
    assert workspace.state.get(tid)['_prepared_input']['sheets'][0]['codes'] == ['0001']


def test_unusable_price_cells_do_not_prevent_header_correction(stored_api):
    from datetime import time
    client, _, _, files = stored_api
    book = Workbook()
    header = ['Brand', '商品编号', 'Price Flag']
    for row in (header, ['ANF','bad',time(8,30)], header, ['ANF','0001','RL']):
        book.active.append(row)
    good = book.create_sheet('good')
    good.append(header)
    good.append(['ANF','0002','RL'])
    content = BytesIO()
    book.save(content)
    initial = create_stored(client, content.getvalue()).json()
    tid = initial['preparation']['task_id']
    assert [s['valid'] for s in initial['sheets']] == [True, True]
    assert initial['sheets'][0]['price_flag_options'] == [dict(value='RL', count=1)]
    result = client.post(PREFIX+'workbook-inspections', params=scope(), headers=WRITE,
                         json=dict(preparation_id=tid, selection={}, header_row=3)).json()
    assert result['sheets'][0]['price_flag_options'] == [dict(value='RL', count=1)]
    assert files.uploads == 1


def test_header_must_be_strict_and_existing_draft_owned(stored_api):
    client, _, _, files = stored_api
    tid = create_stored(client, workbook()).json()['preparation']['task_id']
    for value in (True, 0, -1, None, '3', 1.5, 1048577):
        for route in ('inspections', 'filter-values', 'previews'):
            assert client.post(PREFIX+'workbook-'+route, params=scope(), headers=WRITE,
                json=dict(preparation_id=tid, selection={}, header_row=value)).status_code == 422
    client.cookies.set(SESSION, 'employee-two')
    assert client.post(PREFIX+'workbook-inspections', params=scope(), headers=WRITE,
        json=dict(preparation_id=tid, selection={}, header_row=1)).status_code == 404
    assert files.reads == 0


def test_large_original_read_view_never_opens_cache_parts(stored_api, monkeypatch):
    from zipfile import ZipFile, ZIP_DEFLATED
    client, _, _, files = stored_api
    content = BytesIO(workbook())
    caches = ('xl/externalLinks/externalLink1.xml', 'xl/pivotCache/pivotCacheRecords2.xml')
    with ZipFile(content, 'a', ZIP_DEFLATED) as archive:
        limit = sum(info.file_size for info in archive.infolist())
        for name in caches:
            archive.writestr(name, b'x'*2048)
    monkeypatch.setattr(anf_preparation, 'AF_HCO_SOURCE_EXPANDED_BYTES', limit)
    monkeypatch.setattr(anf_preparation, 'original_file_limit', lambda scope: 20*1024**2)
    original_open = ZipFile.open
    def guard(self, name, *args, **kwargs):
        assert getattr(name, 'filename', name) not in caches
        return original_open(self, name, *args, **kwargs)
    monkeypatch.setattr(ZipFile, 'open', guard)
    raw = content.getvalue()
    response = create_stored(client, raw)
    assert response.status_code == 200 and response.json()['standard_sha256'] == sha256(raw).hexdigest()
    assert files.uploads == 1 and list(files.data.values()) == [raw]
    with ZipFile(content, 'a', ZIP_DEFLATED) as archive:
        archive.writestr('xl/pivotCache/pivotCacheRecordsX.xml', b'x')
    assert create_stored(client, content.getvalue(), 'over').status_code == 413
    assert files.uploads == 1


def test_stored_single_archive_freeze_and_recovery(stored_api, monkeypatch):
    client, _, workspace, files = stored_api
    raw = workbook()
    initial = create_stored(client,raw)
    assert initial.status_code == 200, initial.text
    tid = initial.json()['preparation']['task_id']
    assert files.uploads == 1
    assert create_stored(client,raw).json() == initial.json() and files.uploads == 1
    assert create_stored(client,raw+b'changed').status_code == 409
    assert workspace.state.listing('employee-one','anf',APP,['ANF0S01'],0)['items'] == []
    assert client.post('/api/p4/v1/tasks/'+tid+'/dispatch',headers=WRITE).status_code == 409
    assert client.post('/api/p4/v1/tasks/'+tid+'/schedule',headers=WRITE,json={'due_at':'2099-01-01T00:00:00Z'}).status_code == 409
    selection = dict(sheets=['current'],baseline_sheet='baseline',filters=[])
    def preview():
        return client.post(PREFIX+'workbook-previews',params=scope(),headers=WRITE,
            json={'preparation_id':tid,'selection':selection})
    result = preview()
    assert result.status_code == 200, result.text
    assert preview().json() == result.json() and files.reads == 1
    params = {**selection, 'activity_id':'P1','product_source':'DATA_QUERY'}
    body = dict(parameters=params,preview_sha256=result.json()['preview_sha256'])
    def freeze(value=body,key='prepare-one'):
        return client.post(PREFIX+'workbook-preparations/'+tid+'/freeze',params=scope(),
            headers={**WRITE,'Idempotency-Key':key},json=value)
    assert freeze(key='wrong').status_code == 409
    assert freeze({**body,'preview_sha256':'0'*64}).status_code == 409
    monkeypatch.setattr(anf_preparation, 'read_selected_sheets', lambda *a,**k: pytest.fail('freeze parsed again'))
    frozen = freeze()
    assert frozen.status_code == 200, frozen.text
    assert frozen.json()['task_id'] == tid and frozen.json()['preparation_state'] == 'FROZEN'
    assert not any(k.startswith('_') for k in frozen.json())
    assert files.uploads == 1 and files.reads == 1
    from fastapi import HTTPException
    def deny(*args):
        raise HTTPException(403, 'PERMISSION_DENIED')
    monkeypatch.setattr(workspace,'leased',deny)
    assert client.get('/api/p4/v1/tasks/'+tid+'/input/prepared').status_code == 403
    monkeypatch.setattr(workspace,'leased',lambda request, task_id: workspace.state.get(task_id))
    assert client.get('/api/p4/v1/tasks/'+tid+'/input/prepared').status_code == 409
    protocol = {'X-P4-Anf-Protocol': 'AF_HCO_REVIEW_V1'}
    assert client.get('/api/p4/v1/tasks/'+tid+'/input/prepared',
                      headers={'X-P4-Anf-Protocol': 'ANF_COLLECTION_V1'}).status_code == 409
    for change in ({'execution_contract': None}, {'shop_id': 'outside'}):
        with monkeypatch.context() as wrong:
            wrong.setattr(workspace, 'leased', lambda request, task_id: {**workspace.state.get(task_id), **change})
            assert client.get('/api/p4/v1/tasks/'+tid+'/input/prepared', headers=protocol).status_code == 409
    package = client.get('/api/p4/v1/tasks/'+tid+'/input/prepared', headers=protocol)
    assert package.status_code == 200 and package.json()['sha256'] == frozen.json()['prepared_input_sha256']
    def corrupt(current):
        current['_prepared_input']['sheets'][0]['codes'] = ['TAMPERED']
    workspace.state.mutate(tid,corrupt)
    assert client.get('/api/p4/v1/tasks/'+tid+'/input/prepared', headers=protocol).status_code == 409
    assert freeze().status_code == 200
    assert freeze({**body,'parameters':{**params,'activity_id':'P2'}}).status_code == 409
    lookup = client.get(PREFIX+'workbook-preparations',params={**scope(),'idempotency_key':'prepare-one'})
    assert lookup.json()['task']['prepared_input_sha256'] == frozen.json()['prepared_input_sha256']
    assert lookup.json()['inspection']['preparation']['task_id'] == tid
    assert workspace.state.listing('employee-one','anf',APP,['ANF0S01'],0)['items'][0]['task_id'] == tid

def test_stored_preparation_ownership_scope_and_size(stored_api, monkeypatch):
    client, policy, workspace, files = stored_api
    result = create_stored(client, workbook())
    assert result.status_code == 200, result.text
    tid = result.json()['preparation']['task_id']
    body = {'preparation_id':tid,'selection':{'sheets':['current'],'filters':[]}}
    client.cookies.set(SESSION,'employee-two')
    assert client.post(PREFIX+'workbook-previews',params=scope(),headers=WRITE,json=body).status_code == 404
    client.cookies.set(SESSION,'employee-one')
    assert client.post(PREFIX+'workbook-previews',params=scope('HCO'),headers=WRITE,json=body).status_code == 404
    policy['actions'] = ['view','execute']
    assert client.post(PREFIX+'workbook-previews',params=scope(),headers=WRITE,json=body).status_code == 403
    policy['actions'] = ['view','execute','file.upload']
    original_canonical = anf_preparation.canonical
    monkeypatch.setattr(anf_preparation, 'canonical', lambda value:
        b'x'*(12*1024**2+1) if isinstance(value, dict) and set(value) == {'task', 'archive'}
        else original_canonical(value))
    assert client.post(PREFIX+'workbook-previews',params=scope(),headers=WRITE,json=body).status_code == 413
    assert not workspace.state.get(tid).get('_preparation_results')


def test_preparation_concurrent_freezes_keep_one_input(stored_api):
    from concurrent.futures import ThreadPoolExecutor
    client, _, workspace, files = stored_api
    created = create_stored(client,workbook()).json()
    tid = created['preparation']['task_id']
    selection = dict(sheets=['current'], filters=[])
    preview = client.post(PREFIX+'workbook-previews',params=scope(),headers=WRITE,
        json={'preparation_id':tid,'selection':selection})
    assert preview.status_code == 200, preview.text
    def freeze(activity):
        return client.post(PREFIX+'workbook-preparations/'+tid+'/freeze',params=scope(),
            headers={**WRITE,'Idempotency-Key':'prepare-one'},json={
                'parameters':{**selection,'activity_id':activity,'product_source':'DATA_QUERY'},
                'preview_sha256':preview.json()['preview_sha256']})
    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(freeze,['P1','P2']))
    assert sorted(r.status_code for r in responses) == [200,409]
    task = workspace.state.get(tid)
    assert task['_prepared_input']['binding']['parameters'] == task['parameters']
    assert files.uploads == 1 and files.reads == 1


def test_preparation_resumes_only_authoritative_not_staged(stored_api, monkeypatch):
    client, _, workspace, files = stored_api
    raw = workbook()
    def unavailable(request, task):
        raise HTTPException(503, 'SYNTHETIC_BIND_UNAVAILABLE')
    monkeypatch.setattr(workspace.authority,'bind',unavailable)
    assert create_stored(client,raw).status_code == 503
    lookup = client.get(PREFIX+'workbook-preparations',params={**scope(),'idempotency_key':'prepare-one'}).json()
    assert lookup['preparation']['original_state'] == 'NOT_STAGED' and files.uploads == 0
    tid = lookup['preparation']['task_id']
    monkeypatch.setattr(workspace.authority,'bind',lambda *args: None)
    resumed = create_stored(client,raw)
    assert resumed.status_code == 200, resumed.text
    assert resumed.json()['preparation']['task_id'] == tid and files.uploads == 1


def test_preparation_pending_recovery_never_resends_bytes(stored_api, monkeypatch):
    from p4.core_files import ServiceFileReceipt
    client, _, workspace, files = stored_api
    raw = workbook()
    attempts = []
    def unknown(scope, operation_id, **kwargs):
        attempts.append(operation_id)
        raise httpx.ReadTimeout('synthetic unknown upload')
    monkeypatch.setattr(files,'upload',unknown)
    assert create_stored(client,raw).status_code == 503
    query = {**scope(),'idempotency_key':'prepare-one'}
    first = client.get(PREFIX+'workbook-preparations',params=query).json()
    assert first['preparation']['original_state'] == 'PENDING'
    assert create_stored(client,raw).status_code == 503 and len(attempts) == 1
    task = workspace.state.get(first['preparation']['task_id'])
    item = workspace.state.snapshot(task)['inputs']['files'][0]
    op = item['operation_id']
    files.receipts[op] = ServiceFileReceipt(op,'file'+op,len(raw),sha256(raw).hexdigest(),'original','original.xlsx')
    files.data[op] = raw
    recovered = client.get(PREFIX+'workbook-preparations',params=query).json()
    assert recovered['preparation']['original_state'] == 'VERIFIED' and len(attempts) == 1


@pytest.mark.parametrize('reject_second', [False, True])
def test_issued_preview_survives_other_tab_and_capacity_rejection(stored_api, monkeypatch, reject_second):
    client, _, workspace, files = stored_api
    created = create_stored(client,workbook()).json()
    tid = created['preparation']['task_id']
    first_selection = dict(sheets=['current'],baseline_sheet='baseline',filters=[])
    def preview(selection):
        return client.post(PREFIX+'workbook-previews',params=scope(),headers=WRITE,
            json={'preparation_id':tid,'selection':selection})
    first = preview(first_selection)
    assert first.status_code == 200, first.text
    second_selection = dict(sheets=['current'],filters=[dict(sheet_name='current',price_flags=['OTHER'],columns=[])])
    if reject_second:
        with monkeypatch.context() as limit:
            original_canonical = anf_preparation.canonical
            limit.setattr(anf_preparation, 'canonical', lambda value:
                b'x'*(12*1024**2+1) if isinstance(value, dict) and set(value) == {'task', 'archive'}
                else original_canonical(value))
            assert preview(second_selection).status_code == 413
    else:
        second = preview(second_selection)
        assert second.status_code == 200, second.text
        assert second.json()['preview_sha256'] != first.json()['preview_sha256']
    # Tab A still owns its previously issued preview, even after tab B changed selection.
    params = {**first_selection,'activity_id':'P1','product_source':'DATA_QUERY'}
    frozen = client.post(PREFIX+'workbook-preparations/'+tid+'/freeze',params=scope(),
        headers={**WRITE,'Idempotency-Key':'prepare-one'},
        json={'parameters':params,'preview_sha256':first.json()['preview_sha256']})
    assert frozen.status_code == 200, frozen.text
    assert frozen.json()['parameters'] == params
    task = workspace.state.get(tid)
    package = task['_prepared_input']
    assert package['binding']['parameters'] == params
    assert package['sheets'][0]['codes'] == ['SYNTHETIC01','SYNTHETIC02','SYNTHETIC02']
    assert package['sheets'][0]['new_codes'] == ['SYNTHETIC02','SYNTHETIC02']
    assert package['sheets'][1]['sheet_name'] == 'baseline'
    assert package['sheets'][1]['codes'] == ['SYNTHETIC01']
    assert files.uploads == 1



@pytest.fixture
def json_core_stored_api(stored_api):
    """Run the real workspace client/state; only Core's HTTP storage is synthetic."""
    client, policy, workspace, files = stored_api
    original_state = workspace.state
    rows, requests, damage = {}, [], [False]
    prefix = '/api/core/v1/service-task-workspaces/P4/' + APP + '/'

    def core(request):
        assert request.url.path.startswith(prefix)
        brand, resource, *task_id = request.url.path[len(prefix):].split('/')
        assert resource == 'tasks'
        requests.append((request.method, request.url.path))
        if request.method == 'GET' and not task_id:
            matching = [row for (row_brand, _), row in rows.items() if row_brand == brand
                        and row['employee_id'] == request.url.params['employee_id']
                        and ('idempotency_key' not in request.url.params
                             or row['idempotency_key'] == request.url.params['idempotency_key'])]
            return httpx.Response(200, json={'items': [{k: val for k, val in row.items() if k != 'payload'}
                                                      for row in matching], 'next_cursor': None})
        # The request and response cross the JSON wire. No deepcopy echo of Python tuples.
        if request.method == 'POST':
            body = json.loads(request.content)
            key = (brand, body['task_id'])
            assert key not in rows
            rows[key] = {**body, 'revision': 1}
            return httpx.Response(201, json=rows[key])
        assert len(task_id) == 1
        key = (brand, task_id[0])
        if key not in rows:
            return httpx.Response(404, json={'error': {'code': 'TASK_WORKSPACE_NOT_FOUND'}})
        if request.method == 'PUT':
            body = json.loads(request.content)
            if body['expected_revision'] != rows[key]['revision']:
                return httpx.Response(409, json={'error': {'code': 'TASK_WORKSPACE_REVISION_CONFLICT'}})
            rows[key] = {**rows[key], 'payload': body['payload'], 'summary': body['summary'],
                         'revision': rows[key]['revision'] + 1}
            reply = deepcopy(rows[key])
            if damage[0]:
                reply['payload']['task']['standard_sha256'] = 'f' * 64
            return httpx.Response(200, json=reply)
        assert request.method == 'GET'
        return httpx.Response(200, json=rows[key])

    with httpx.Client(base_url='https://core.synthetic.invalid/api/core/v1/',
                      transport=httpx.MockTransport(core)) as http:
        workspace.state = CorePilotState({(brand, app): TaskWorkspaceClient(
            http, 'P4', app, brand, lambda: 'synthetic_workspace')
            for brand, app, _ in workspace.scopes})
        try:
            yield client, workspace, files, rows, requests, damage
        finally:
            workspace.state = original_state


@pytest.mark.parametrize('pilot', SCOPES, ids=['AF', 'HCO'])
def test_review_summary_uses_existing_task_timestamps(json_core_stored_api, monkeypatch, pilot):
    _, workspace, _, rows, requests, _ = json_core_stored_api
    state = workspace.state
    created = '2026-12-14T15:59:59.123456Z'
    updated = '2026-12-14T16:00:01.987654Z'
    monkeypatch.setattr('p4.pilot_state.stamp', lambda: created)
    task = state.create('employee', 'summary-time', dict(pilot, pilot=1, operation='activity_review'))
    tid = task['task_id']
    key = (pilot['brand_id'], tid)
    assert rows[key]['summary']['created_at'] == rows[key]['payload']['task']['created_at'] == created
    assert rows[key]['summary'].get('updated_at') is None

    monkeypatch.setattr('p4.pilot_state.stamp', lambda: updated)
    state.mutate(tid, lambda item: item.update(progress_revision=1))
    assert rows[key]['summary']['created_at'] == rows[key]['payload']['task']['created_at'] == created
    assert rows[key]['summary']['updated_at'] == rows[key]['payload']['task']['updated_at'] == updated
    state.mutate(tid, lambda item: item.update(progress_revision=1))
    assert sum(method == 'PUT' for method, _ in requests) == 1


@pytest.mark.parametrize('pilot', SCOPES, ids=['AF', 'HCO'])
def test_legacy_review_summary_never_infers_creation_time(pilot):
    from p4.pilot_state import projection
    task = dict(pilot, state='RUNNING', updated_at='2026-12-14T16:00:01Z', _pilot_archive={})
    before = deepcopy(task)
    summary = projection(task)
    assert 'created_at' not in summary
    assert summary['updated_at'] == task['updated_at']
    assert task == before


@pytest.mark.parametrize('baseline', [None, 'baseline'])
def test_stored_preview_and_freeze_cross_real_workspace_json(json_core_stored_api, monkeypatch, baseline):
    client, workspace, files, rows, requests, _ = json_core_stored_api
    created = create_stored(client, workbook())
    assert created.status_code == 200, created.text
    tid = created.json()['preparation']['task_id']
    current_filter = dict(sheet_name='current', price_flags=['RL'],
                          columns=[dict(column_index=3, values=['s:A', 's:B'])])
    selection = dict(sheets=['current'], baseline_sheet=baseline, filters=[current_filter])
    if baseline:
        selection['filters'].append(dict(sheet_name=baseline, price_flags=['RL'],
            columns=[dict(column_index=3, values=['s:A'])]))
    parsed = []
    original_parse = anf_preparation.read_selected_sheets
    def parse(*args, **kwargs):
        result = original_parse(*args, **kwargs)
        parsed.extend(result)
        return result
    monkeypatch.setattr(anf_preparation, 'read_selected_sheets', parse)
    def preview():
        return client.post(PREFIX+'workbook-previews', params=scope(), headers=WRITE,
                           json={'preparation_id': tid, 'selection': selection})
    result = preview()
    assert result.status_code == 200, result.text
    assert parsed and all(isinstance(row.codes, tuple) and isinstance(row.price_flags, tuple)
                          and isinstance(row.applied_filters, tuple) for row in parsed)
    if baseline:
        assert parsed[0].new_codes == ('SYNTHETIC02', 'SYNTHETIC02')
    task = workspace.state.get(tid)
    entry, = task['_preparation_results'].values()
    assert entry['result'] == result.json()
    current = entry['parsed'][0]
    assert current['codes'] == ['SYNTHETIC01', 'SYNTHETIC02', 'SYNTHETIC02']
    assert current['price_flags'] == entry['result']['sheets'][0]['price_flags'] == ['RL']
    assert current['applied_filters'] == entry['result']['sheets'][0]['applied_filters']
    assert current['applied_filters'][0]['values'] == [dict(key='s:A', label='A'), dict(key='s:B', label='B')]
    assert len(entry['parsed']) == (2 if baseline else 1)
    if baseline:
        assert current['new_codes'] == ['SYNTHETIC02', 'SYNTHETIC02']
        assert entry['parsed'][1]['codes'] == ['SYNTHETIC01']
    else:
        assert current['new_codes'] is None
    revision = task['revision']
    puts = sum(method == 'PUT' for method, _ in requests)
    assert preview().json() == result.json()
    assert workspace.state.get(tid)['revision'] == revision
    assert sum(method == 'PUT' for method, _ in requests) == puts
    assert files.reads == 1 and files.uploads == 1
    monkeypatch.setattr(anf_preparation, 'read_selected_sheets', lambda *a, **k: pytest.fail('freeze parsed again'))
    parameters = {key: value for key, value in selection.items() if value is not None}
    body = {'parameters': {**parameters, 'activity_id': 'P1', 'product_source': 'DATA_QUERY'},
            'preview_sha256': result.json()['preview_sha256']}
    def freeze(value):
        return client.post(PREFIX+'workbook-preparations/'+tid+'/freeze', params=scope(),
                           headers={**WRITE, 'Idempotency-Key': 'prepare-one'}, json=value)
    frozen = freeze(body)
    assert frozen.status_code == 200, frozen.text
    assert frozen.json()['task_id'] == tid and frozen.json()['preparation_state'] == 'FROZEN'
    task = workspace.state.get(tid)
    assert task['_prepared_input']['binding']['parameters'] == body['parameters']
    assert task['_prepared_input']['sheets'][0]['codes'] == current['codes']
    assert '_preparation_results' not in task
    puts = sum(method == 'PUT' for method, _ in requests)
    assert freeze(body).json() == frozen.json()
    assert freeze({**body, 'parameters': {**body['parameters'], 'activity_id': 'P2'}}).status_code == 409
    assert sum(method == 'PUT' for method, _ in requests) == puts
    assert files.reads == 1 and files.uploads == 1


def test_workspace_json_still_rejects_changed_response_payload(json_core_stored_api):
    client, workspace, _, _, _, damage = json_core_stored_api
    result = create_stored(client, workbook())
    assert result.status_code == 200, result.text
    tid = result.json()['preparation']['task_id']
    damage[0] = True
    with pytest.raises(HTTPException) as rejected:
        workspace.state.mutate(tid, lambda task: task.update(synthetic_change='expected'))
    assert rejected.value.status_code == 503
    assert rejected.value.__cause__.code == 'TASK_WORKSPACE_RESPONSE_INVALID'


BROWSER_SCOPES = [
    dict(brand='ANF', tool='anf', brand_id='e4df136a99874a164cf5910e8f8921c9', shop_id='ANF0S01', application_id=APP),
    dict(brand='HCO', tool='anf', brand_id='ac21743329a6a4f80f7be4438c19c5ef', shop_id='HCO0S01', application_id=APP),
]
COMPARISONS = PREFIX + 'browser-comparisons'


@pytest.mark.parametrize('api', [BROWSER_SCOPES], indirect=True)
@pytest.mark.parametrize('flags,period', [([], ''), (['RL'], '12.18-12.20')])
def test_browser_only_scope_is_not_silently_sent_to_an_old_worker(stored_api, flags, period):
    client, _, workspace, files = stored_api
    book = Workbook()
    book.active.append(['Brand', '商品编号', 'Price Flag', '生效时间'])
    book.active.append(['ANF', 'KIC_A', 'RL', period])
    content = BytesIO()
    book.save(content)
    params = {k: BROWSER_SCOPES[0][k] for k in ('brand_id','application_id','shop_id')}
    initial = client.post(PREFIX+'workbook-preparations', params=params, headers={**WRITE,'Idempotency-Key':'prepare-one'},
                          files={'file':('input.xlsx',content.getvalue())},data={'selection':'{}'}).json()
    tid = initial['preparation']['task_id']
    sheet = initial['sheets'][0]['name']
    selected = dict(sheets=[sheet], filters=[dict(sheet_name=sheet, price_flags=flags, columns=[])])
    preview = client.post(PREFIX+'workbook-previews', params=params, headers=WRITE,
        json=dict(preparation_id=tid, selection=selected)).json()
    body = dict(parameters=dict(**selected, activity_id='P1', product_source='DATA_QUERY'),
                preview_sha256=preview['preview_sha256'])
    url = PREFIX+'workbook-preparations/'+tid+'/freeze'
    headers = {**WRITE, 'Idempotency-Key':'prepare-one'}
    denied = client.post(url, params=params, headers=headers, json=body)
    assert denied.status_code == 422 and '浏览器插件' in denied.json()['detail']['message']
    assert workspace.state.get(tid)['preparation_state'] == 'DRAFT'
    frozen = client.post(url, params=params, headers=headers, json=dict(body,execution_device='browser'))
    assert frozen.status_code == 200 and files.uploads == 1


def browser_request(client, brand='ANF', baseline=None):
    params = {k: v for row in BROWSER_SCOPES if row['brand'] == brand
              for k, v in row.items() if k in ('brand_id', 'application_id', 'shop_id')}
    created = client.post(PREFIX + 'workbook-preparations', params=params, headers={**WRITE, 'Idempotency-Key': 'draft'},
                          files={'file': ('source.xlsx', workbook())}, data={'selection': '{}'})
    assert created.status_code == 200, created.text
    tid = created.json()['preparation']['task_id']
    selection = dict(sheets=['current'], baseline_sheet=baseline, filters=[])
    preview = client.post(PREFIX + 'workbook-previews', params=params, headers=WRITE,
                          json=dict(preparation_id=tid, selection=selection))
    assert preview.status_code == 200, preview.text
    first, last = ['SYNTHETIC01', 'SYNTHETIC01'], ['EXTRA']
    capture = dict(brand=brand, shop_id=params['shop_id'], activity_id='P33659', total=3,
                   pages=[dict(number=1, codes=first), dict(number=2, codes=last)],
                   first_codes=first.copy(), last_codes=last.copy())
    return params, dict(preparation_id=tid, preview_sha256=preview.json()['preview_sha256'],
                        activity_id='P33659', capture=capture)


@pytest.mark.parametrize('api', [BROWSER_SCOPES], indirect=True)
class TestBrowserComparisons:
    @pytest.mark.parametrize('brand,baseline', [('ANF', 'baseline'), ('HCO', None)])
    def test_current_draft_read_only(self, json_core_stored_api, brand, baseline):
        client, _, files, rows, requests, _ = json_core_stored_api
        params, body = browser_request(client, brand, baseline)
        before = deepcopy(rows)
        requests.clear()
        headers = {'X-Anf-Preparation': body['preparation_id'], 'X-Anf-Preview': body['preview_sha256']}
        check = client.get(COMPARISONS, params=params, headers=headers)
        assert check.status_code == 200 and check.headers['Cache-Control'] == 'no-store'
        assert check.json() == dict(authorized=True, brand=brand, preparation_id=body['preparation_id'],
                                    preview_sha256=body['preview_sha256'])
        response = client.post(COMPARISONS, params=params, headers=WRITE, json=body)
        assert response.status_code == 200, response.text
        assert response.headers['Cache-Control'] == 'no-store'
        result = response.json()
        sheet, = result.pop('sheets')
        assert result == dict(activity_id='P33659', preview_sha256=body['preview_sha256'], total=3,
                              label_status='NOT_CHECKED', official=False)
        assert sheet['sheet_name'] == 'current' and sheet['status'] == 'MISMATCH'
        assert sheet['missing_in_activity'] == ['SYNTHETIC02'] and sheet['extra_in_activity'] == ['EXTRA']
        assert sheet['backend_duplicates'] == {'SYNTHETIC01': 2} and sheet['file_duplicates'] == {'SYNTHETIC02': 2}
        if baseline:
            assert sheet['stage']['missing_new'] == ['SYNTHETIC02'] and sheet['stage']['matched_baseline_count'] == 1
        else:
            assert 'stage' not in sheet
        codes = ['SYNTHETIC01', 'SYNTHETIC02']
        body['capture'].update(total=2, pages=[dict(number=1, codes=codes)], first_codes=codes, last_codes=codes)
        matched = client.post(COMPARISONS, params=params, headers=WRITE, json=body).json()
        assert matched['sheets'][0]['status'] == 'MATCH' and matched['official'] is False
        assert requests and all(method == 'GET' for method, _ in requests)
        assert rows == before and files.uploads == files.reads == 1

    def test_preflight_headers_owner_scope_and_revocation(self, stored_api, monkeypatch):
        client, policy, workspace, _ = stored_api
        params, body = browser_request(client)
        before = workspace.state.store.db.total_changes
        headers = {'X-Anf-Preparation': body['preparation_id'], 'X-Anf-Preview': body['preview_sha256']}
        def check(sent=headers, query=params):
            return client.get(COMPARISONS, params=query, headers=sent).status_code
        for name, value in headers.items():
            assert check({name: value}) == 422
            assert check({**headers, name: 'invalid!'}) == 422
            assert check([*headers.items(), (name, value)]) == 422
        assert check({**headers, 'X-Anf-Preview': 'f' * 64}) == 409
        assert check(query={**params, 'shop_id': 'HCO0S01'}) == 404
        assert check(query={**params, 'brand_id': BROWSER_SCOPES[1]['brand_id'], 'shop_id': 'HCO0S01'}) == 404
        assert check(query={**params, 'preview_sha256': body['preview_sha256']}) == 422
        client.cookies.set(SESSION, 'someone-else')
        assert check() == 404
        client.cookies.set(SESSION, 'employee-one')
        assert check() == 200
        for action in policy['actions'].copy():
            policy['actions'].remove(action)
            assert check() == 403
            assert client.post(COMPARISONS, params=params, headers=WRITE, json=body).status_code == 403
            policy['actions'].append(action)
        monkeypatch.setattr(workspace.state, 'snapshot', lambda task: {'inputs': {'state': 'PENDING'}})
        assert check() == 409
        assert workspace.state.store.db.total_changes == before

    def test_no_truncation(self, stored_api):
        client, _, _, _ = stored_api
        params, body = browser_request(client)
        codes = [f'ITEM-{i:04}' for i in range(235)]
        pages = [dict(number=i // 100 + 1, codes=codes[i:i+100]) for i in range(0, len(codes), 100)]
        body['capture'].update(total=len(codes), pages=pages, first_codes=pages[0]['codes'], last_codes=pages[-1]['codes'])
        result = client.post(COMPARISONS, params=params, headers=WRITE, json=body)
        assert result.status_code == 200, result.text
        assert result.json()['sheets'][0]['extra_in_activity'] == codes

    def test_permissions_and_scope(self, stored_api):
        client, policy, workspace, _ = stored_api
        params, body = browser_request(client)
        before = workspace.state.store.db.total_changes
        def post_capture(payload, headers=WRITE, query=params):
            return client.post(COMPARISONS, params=query, headers=headers, json=payload)
        assert post_capture(body, headers={}).status_code == 403
        for action in policy['actions'].copy():
            policy['actions'].remove(action)
            assert post_capture(body).status_code == 403
            policy['actions'].append(action)
        client.cookies.set(SESSION, 'another-employee')
        assert post_capture(body).status_code == 404
        client.cookies.set(SESSION, 'employee-one')
        assert post_capture(body, query={**params, 'shop_id': 'HCO0S01'}).status_code == 404
        for field, value in [('brand', 'HCO'), ('shop_id', 'HCO0S01'), ('activity_id', 'P999')]:
            response = post_capture({**body, 'capture': {**body['capture'], field: value}})
            assert response.status_code == 409 and response.json()['detail'] == 'BROWSER_CAPTURE_MISMATCH'
        assert post_capture({**body, 'preview_sha256': '0' * 64}).status_code == 409
        assert post_capture(body).status_code == 200
        assert workspace.state.store.db.total_changes == before

    def test_refuses_incomplete_or_replayed_pages(self, stored_api):
        client, _, workspace, _ = stored_api
        params, body = browser_request(client)
        before = workspace.state.store.db.total_changes
        first, last = body['capture']['pages']
        for override in [
            dict(first_codes=['CHANGED']), dict(last_codes=['CHANGED']), dict(total=4), dict(total=2),
            dict(pages=[first]), dict(pages=[first, {**last, 'number': 3}]),
            dict(pages=[first, {**last, 'number': 1}]),
            dict(pages=[first, {**first, 'number': 2}], last_codes=first['codes'], total=4),
            dict(pages=[first, last, dict(number=3, codes=['END'])], last_codes=['END'], total=4),
        ]:
            result = client.post(COMPARISONS, params=params, headers=WRITE,
                                 json={**body, 'capture': {**body['capture'], **override}})
            assert result.status_code == 409 and result.json()['detail'] == 'BROWSER_CAPTURE_INCOMPLETE'
        assert workspace.state.store.db.total_changes == before

    def test_limits_and_no_client_conclusion(self, stored_api):
        client, _, _, _ = stored_api
        params, body = browser_request(client)
        def submit(payload):
            return client.post(COMPARISONS, params=params, headers=WRITE, json=payload)
        for code in ['', ' ', 'A B', 'A\x00B', '#REF!', 42, None, 'a' * 129]:
            invalid = dict(total=1, pages=[dict(number=1, codes=[code])], first_codes=[code], last_codes=[code])
            assert submit({**body, 'capture': {**body['capture'], **invalid}}).status_code == 422
        for override in [dict(total=True), dict(total=0), dict(total=100001), dict(pages=[]),
                         dict(first_codes=['X'] * 101), dict(outcome='PASS')]:
            assert submit({**body, 'capture': {**body['capture'], **override}}).status_code == 422
        assert submit({**body, 'official': True}).status_code == 422
        assert submit({**body, 'activity_id': '123'}).status_code == 422
        raw = b'{"activity_id":"P33659",' + json.dumps(body).encode()[1:]
        assert client.post(COMPARISONS, params=params, headers=WRITE, content=raw).status_code == 422
        assert client.post(COMPARISONS, params=params, headers=WRITE, content=b' ' * (4 * 1024**2 + 1)).status_code == 413

    def test_refuses_frozen_or_damaged_preview(self, json_core_stored_api):
        client, _, _, rows, requests, _ = json_core_stored_api
        params, body = browser_request(client)
        task = rows[params['brand_id'], body['preparation_id']]['payload']['task']
        entry, = task['_preparation_results'].values()
        requests.clear()
        def rejected(reason):
            headers = {'X-Anf-Preparation': body['preparation_id'], 'X-Anf-Preview': body['preview_sha256']}
            check = client.get(COMPARISONS, params=params, headers=headers)
            assert check.status_code == 409 and check.json()['detail'] == reason
            response = client.post(COMPARISONS, params=params, headers=WRITE, json=body)
            assert response.status_code == 409 and response.json()['detail'] == reason
        task['preparation_state'] = 'FROZEN'
        rejected('PREPARATION_ALREADY_FROZEN')
        task['preparation_state'] = 'DRAFT'
        entry['parsed'][0]['codes'][0] = 'CHANGED'
        rejected('PREVIEW_BINDING_MISMATCH')
        task['_preparation_results'].clear()
        rejected('PREVIEW_BINDING_MISMATCH')
        assert all(method == 'GET' for method, _ in requests)


def job_post(client, params, action, body, **fields):
    return client.post(COMPARISONS, params=params, headers={**WRITE, 'X-Anf-Job': action},
                       json={**body, **fields})


def job_get(client, params, tid=None):
    headers = {'X-Anf-Job': 'list'} if tid is None else {'X-Anf-Job': 'get', 'X-Anf-Preparation': tid}
    return client.get(COMPARISONS, params=params, headers=headers)


@pytest.mark.parametrize('api', [BROWSER_SCOPES], indirect=True)
class TestBrowserJobs:
    @pytest.mark.parametrize('running', [False, True])
    def test_cancel_owned_job_is_final_and_idempotent(self, json_core_stored_api, running):
        client, workspace, _, _, _, _ = json_core_stored_api
        params, binding = browser_request(client)
        capture = binding.pop('capture')
        capture['first_codes'][1] = capture['pages'][0]['codes'][1] = 'OTHER'
        tid = binding['preparation_id']
        job_post(client, params, 'create', binding, task_name='取消核对').raise_for_status()
        worker = dict(**binding, claim_id='a'*32)
        if running:
            job_post(client, params, 'claim', worker).raise_for_status()
            job_post(client, params, 'progress', worker, stage='READ', read=2, total=3).raise_for_status()
        for action in ('cancel', 'resume'):
            assert job_post(client, params, action, worker).status_code == 422
            assert job_post(client, params, action, binding, activity_id='P2').status_code == 409
            assert job_post(client, params, action, binding, preview_sha256='f'*64).status_code == 409
            client.cookies.set(SESSION, 'different-employee')
            assert job_post(client, params, action, binding).status_code == 404
            client.cookies.set(SESSION, 'employee-one')
        assert job_post(client, params, 'resume', binding).status_code == 409
        cancelled = job_post(client, params, 'cancel', binding).json()
        assert cancelled['status'] == cancelled['stage'] == 'CANCELLED'
        assert cancelled['read'] == (2 if running else 0) and 'result' not in cancelled
        snapshot = workspace.state.get(tid)
        assert 'claim_digest' not in snapshot['_browser_job']
        assert job_post(client, params, 'cancel', binding).json() == cancelled
        assert job_get(client, params, tid).json() == cancelled
        assert job_get(client, params).json() == {'jobs': [cancelled]}
        assert job_post(client, params, 'resume', binding).status_code == 409
        assert job_post(client, params, 'claim', worker).status_code == 409
        assert job_post(client, params, 'progress', worker, stage='READ').status_code == 409
        assert job_post(client, params, 'fail', worker, stage='FAILED').status_code == 409
        assert job_post(client, params, 'finish', worker, capture=capture).status_code == 409
        assert workspace.state.get(tid) == snapshot

    def test_cancel_and_finish_cannot_both_win(self, stored_api):
        from concurrent.futures import ThreadPoolExecutor
        client, _, workspace, _ = stored_api
        params, binding = browser_request(client)
        capture = binding.pop('capture')
        capture['first_codes'][1] = capture['pages'][0]['codes'][1] = 'OTHER'
        tid = binding['preparation_id']
        job_post(client, params, 'create', binding, task_name='取消与完成').raise_for_status()
        worker = dict(**binding, claim_id='a'*32)
        job_post(client, params, 'claim', worker).raise_for_status()
        revision = workspace.state.get(tid)['revision']
        with ThreadPoolExecutor(max_workers=2) as pool:
            cancel = pool.submit(job_post, client, params, 'cancel', binding)
            finish = pool.submit(job_post, client, params, 'finish', worker, capture=capture)
        responses = [cancel.result(), finish.result()]
        assert sorted(r.status_code for r in responses) == [200, 409]
        winner, = [r.json() for r in responses if r.is_success]
        assert job_get(client, params, tid).json() == winner
        assert ('result' in winner) == (winner['status'] == 'COMPLETED')
        assert workspace.state.get(tid)['revision'] == revision + 1

    def test_resume_same_preparation_rejects_stale_claim_and_archives_evidence(self, json_core_stored_api):
        client, workspace, files, rows, _, _ = json_core_stored_api
        params, binding = browser_request(client, 'HCO')
        capture = binding.pop('capture')
        tid = binding['preparation_id']
        queued = job_post(client, params, 'create', binding, task_name='恢复核对').json()
        old = dict(**binding, claim_id='a'*32)
        job_post(client, params, 'claim', old).raise_for_status()
        job_post(client, params, 'progress', old, stage='READ', read=7600, total=8137).raise_for_status()
        job_post(client, params, 'fail', old, stage='FAILED').raise_for_status()
        assert job_post(client, params, 'cancel', binding).status_code == 409
        task = rows[params['brand_id'], tid]['payload']['task']
        entry, = task['_preparation_results'].values()
        original = entry['parsed'][0]['codes'][0]
        entry['parsed'][0]['codes'][0] = 'CHANGED'
        assert job_post(client, params, 'resume', binding).status_code == 409
        entry['parsed'][0]['codes'][0] = original
        assert job_post(client, params, 'resume', binding).json() == queued
        saved = workspace.state.get(tid)
        attempt, = saved['_browser_job']['failed_attempts']
        assert attempt['read'] == 7600 and attempt['total'] == 8137
        assert 'claim_digest' not in saved['_browser_job'] and 'failed_attempts' not in queued
        assert job_post(client, params, 'resume', binding).json() == queued
        assert job_post(client, params, 'claim', old).status_code == 409
        assert workspace.state.get(tid) == saved
        worker = dict(**binding, claim_id='b'*32)
        job_post(client, params, 'claim', worker).raise_for_status()
        assert job_post(client, params, 'resume', binding).status_code == 409
        assert job_post(client, params, 'fail', old, stage='FAILED').status_code == 409
        assert job_post(client, params, 'progress', old, stage='READ').status_code == 409
        capture['first_codes'][1] = capture['pages'][0]['codes'][1] = 'OTHER'
        target = dict(id=binding['activity_id'], start='2026-12-01 00:00:00', end='2026-12-31 23:59:59',
                      label='示例', sharable=True, shareType='PRICE', kind=2, all_products=False)
        peer = dict(target, id='P2', codes=['OTHER', 'X'])
        capture['evidence'] = dict(target=target, peers=[peer], list_total=2, elapsed_ms=1024)
        assert job_post(client, params, 'finish', old, capture=capture).status_code == 409
        done = job_post(client, params, 'finish', worker, capture=capture).json()
        assert done['status'] == 'COMPLETED' and done['total'] == done['read'] == 3
        review = done['result']['review']
        assert review['activity'] == target and review['label_validity'] == 'UNCONFIRMED'
        assert 'duplicate_check' not in review
        overlap, = review['overlaps']
        assert overlap['same_label'] and overlap['shared_count'] == 1
        assert overlap['rule_status'] == 'REVIEW_REQUIRED' and 'codes' not in overlap
        assert job_post(client, params, 'finish', worker, capture=capture).json() == done
        assert job_post(client, params, 'cancel', binding).status_code == 409
        assert job_post(client, params, 'resume', binding).status_code == 409
        assert job_get(client, params, tid).json() == done
        assert job_get(client, params).json() == {'jobs': [{k: v for k, v in done.items() if k != 'result'}]}
        assert files.uploads == files.reads == len(rows) == 1

    def test_unique_spus_and_complete_pages_before_comparison(self, stored_api, monkeypatch):
        import asyncio

        client, _, workspace, _ = stored_api
        params, binding = browser_request(client, 'HCO')
        capture = binding.pop('capture')
        tid = binding['preparation_id']
        job_post(client, params, 'create', binding, task_name='商品核对').raise_for_status()
        worker = dict(**binding, claim_id='b'*32)
        job_post(client, params, 'claim', worker).raise_for_status()
        revision = workspace.state.get(tid)['revision']
        codes = ['SYNTHETIC01', 'SYNTHETIC02'] + [f'SPU{i}' for i in range(8135)]
        pages = [dict(number=i//100 + 1, codes=codes[i:i+100]) for i in range(0, len(codes), 100)]
        capture.update(total=len(codes), pages=pages, first_codes=codes[:100], last_codes=codes[8100:])
        compare = anf_preparation.compare_preview
        calls = []

        def verify_worker(entry, products):
            with pytest.raises(RuntimeError):
                asyncio.get_running_loop()
            assert products == codes
            calls.append(len(products))
            return compare(entry, products)

        monkeypatch.setattr(anf_preparation, 'compare_preview', verify_worker)
        def middle_page(replacement):
            changed = pages.copy()
            changed[75] = dict(number=76, codes=replacement)
            return changed

        for override in (
            dict(pages=middle_page([codes[7501], *codes[7501:7600]])),
            dict(pages=middle_page([codes[7499], *codes[7501:7600]])),
            dict(pages=middle_page(codes[7500:7599])),
            dict(pages=pages[:76], last_codes=pages[75]['codes']),
            dict(first_codes=capture['first_codes'][::-1]),
            dict(last_codes=capture['last_codes'][::-1]),
            dict(total=len(codes)-1),
        ):
            response = job_post(client, params, 'finish', worker, capture={**capture, **override})
            assert response.status_code == 409 and response.json()['detail'] == 'BROWSER_CAPTURE_INCOMPLETE'
        assert not calls and workspace.state.get(tid)['revision'] == revision
        response = job_post(client, params, 'finish', worker, capture=capture)
        assert response.status_code == 200, response.text
        assert calls == [len(codes)]
        result = job_get(client, params, tid).json()
        assert result == response.json() and result['status'] == 'COMPLETED'
        sheet, = result['result']['sheets']
        assert sheet['backend_unique_count'] == len(codes) and sheet['matched_count'] == 2
        assert sheet['file_duplicates'] == {'SYNTHETIC02': 2} and not sheet['backend_duplicates']

    @pytest.mark.parametrize('brand', ['ANF', 'HCO'])
    def test_independent_job_core_roundtrip(self, json_core_stored_api, brand):
        client, workspace, files, rows, requests, _ = json_core_stored_api
        params, binding = browser_request(client, brand)
        capture = binding.pop('capture')
        capture['first_codes'][1] = capture['pages'][0]['codes'][1] = 'OTHER'
        tid = binding['preparation_id']
        task = dict(**binding, task_name='商品核对')
        submitted = job_post(client, params, 'create', task)
        assert submitted.status_code == 200, submitted.text
        assert submitted.json() == dict(**task, brand=brand, status='QUEUED', stage='QUEUED', read=0, total=0)
        assert submitted.headers['Cache-Control'] == 'no-store'
        assert job_post(client, params, 'create', task).json() == submitted.json()
        assert job_post(client, params, 'create', task, activity_id='P9').status_code == 409
        assert job_post(client, params, 'create', task, task_name='其他').status_code == 409
        claim = job_post(client, params, 'claim', binding, claim_id='b'*32).json()
        assert claim['status'] == 'RUNNING' and claim['stage'] == 'CHECK_LOGIN'
        assert claim['claim_id'] == 'b'*32
        assert job_post(client, params, 'claim', binding, claim_id='b'*32).json() == claim
        assert job_post(client, params, 'claim', binding).status_code == 422
        lookup = client.get(PREFIX+'workbook-preparations',params={**params, 'idempotency_key':'draft'}).json()
        assert lookup['browser_job'] is lookup['inspection']['browser_job'] is True
        assert lookup['task'] is None and lookup['preparation']['task_id'] == tid
        assert job_post(client, params, 'claim', binding, claim_id='c'*32).status_code == 409
        assert client.get(COMPARISONS, params=params, headers={'X-Anf-Preparation': tid,
            'X-Anf-Preview': binding['preview_sha256']}).json()['authorized']
        worker = dict(**binding, claim_id=claim['claim_id'])
        assert job_post(client, params, 'progress', worker, stage='READ', read=2, total=3).json()['read'] == 2
        assert job_post(client, params, 'progress', worker, stage='VERIFY', read=1, total=3).status_code == 409
        assert job_post(client, params, 'finish', worker, capture={**capture, 'total': 2}).status_code == 409
        assert job_post(client, params, 'finish', worker, capture={**capture, 'last_codes': ['WRONG']}).status_code == 409
        assert job_post(client, params, 'finish', worker, capture=capture, official=True).status_code == 422
        done = job_post(client, params, 'finish', worker, capture=capture)
        assert done.status_code == 200, done.text
        full = done.json()
        assert full['stage'] == full['status'] == 'COMPLETED' and full['read'] == full['total'] == 3
        assert full['result']['official'] is False and full['result']['label_status'] == 'NOT_CHECKED'
        assert full['result']['sheets'][0]['missing_in_activity'] == ['SYNTHETIC02']
        assert job_get(client, params, tid).json() == full
        assert job_post(client, params, 'finish', worker, capture=capture).json() == full
        assert job_post(client, params, 'fail', worker, stage='FAILED').status_code == 409
        assert job_post(client, params, 'create', task).json() == full
        assert 'claim_id' not in full and 'claim_digest' not in full
        assert claim['claim_id'] not in json.dumps(rows[params['brand_id'], tid])
        assert '_browser_job' not in workspace.public(workspace.state.get(tid))
        assert workspace.state.listing('employee-one',params['brand_id'],APP,[params['shop_id']],0)['items'] == []
        assert files.uploads == files.reads == 1
        requests.clear()
        summary = job_get(client, params)
        assert summary.json() == {'jobs': [{k: v for k,v in full.items() if k != 'result'}]}
        assert len(requests) == 1 and requests[0][0] == 'GET'
        assert 'SYNTHETIC' not in summary.text

    def test_owner_scope_origin_permissions_and_expiry(self, stored_api, monkeypatch):
        client, policy, workspace, _ = stored_api
        params, binding = browser_request(client)
        capture = binding.pop('capture')
        tid = binding['preparation_id']
        task = dict(**binding, task_name='test')
        assert client.post(COMPARISONS,params=params,headers={'X-Anf-Job':'create'},json=task).status_code == 403
        assert job_post(client, params, 'create', task, task_name='   ').status_code == 422
        assert job_post(client, params, 'create', task, preview_sha256='f'*64).status_code == 409
        assert job_get(client, params).json() == {'jobs': []}
        queued = job_post(client, params, 'create', task).json()
        assert job_get(client, params).json() == {'jobs': [queued]}
        other = {k:v for k,v in BROWSER_SCOPES[1].items() if k in params}
        assert job_get(client, other, tid).status_code == 404
        assert job_get(client, other).json() == {'jobs': []}
        client.cookies.set(SESSION,'someone-else')
        assert job_post(client, params, 'claim', binding, claim_id='c'*32).status_code == 404
        assert job_get(client, params, tid).status_code == 404
        assert job_get(client, params).json() == {'jobs': []}
        client.cookies.set(SESSION,'employee-one')
        claim_id = job_post(client, params, 'claim', binding, claim_id='b'*32).json()['claim_id']
        def check_claim(*values, query=params):
            return client.get(COMPARISONS, params=query, headers=[
                ('X-Anf-Job','get'), ('X-Anf-Preparation',tid), *[('X-Anf-Claim', v) for v in values]])
        checked = check_claim(claim_id)
        assert checked.status_code == 200 and checked.json() == job_get(client, params, tid).json()
        assert claim_id not in checked.text and 'claim_digest' not in checked.text
        assert check_claim(claim_id, claim_id).status_code == 409
        assert check_claim('').status_code == 409
        assert check_claim('f'*32).status_code == 409
        assert check_claim(claim_id, query=other).status_code == 404
        client.cookies.set(SESSION,'someone-else')
        assert check_claim(claim_id).status_code == 404
        client.cookies.set(SESSION,'employee-one')
        for action in policy['actions'].copy():
            policy['actions'].remove(action)
            assert job_get(client, params).status_code == job_get(client, params, tid).status_code == 403
            assert check_claim(claim_id).status_code == 403
            assert job_post(client, params, 'finish', binding, capture=capture, claim_id=claim_id).status_code == 403
            policy['actions'].append(action)
        start = workspace.state.get(tid)['_browser_job']['expires_at'] - 90
        monkeypatch.setattr(anf_preparation, 'time', lambda: start + 80)
        assert job_post(client, params, 'progress', binding, claim_id=claim_id, stage='SHOP').status_code == 200
        monkeypatch.setattr(anf_preparation, 'time', lambda: start + 165)
        assert check_claim(claim_id).status_code == 200
        monkeypatch.setattr(anf_preparation, 'time', lambda: start + 170)
        assert job_post(client, params, 'claim', binding, claim_id=claim_id).status_code == 409
        assert job_post(client, params, 'progress', binding, claim_id=claim_id, stage='SHOP').status_code == 409
        assert check_claim(claim_id).status_code == 409
        assert job_get(client, params).json()['jobs'][0]['status'] == 'FAILED'
        assert job_get(client, params, tid).json()['stage'] == 'FAILED'
        assert job_post(client, params, 'finish', binding, capture=capture, claim_id=claim_id).status_code == 409
        assert job_post(client, params, 'claim', binding, claim_id='c'*32).status_code == 409
        assert workspace.state.get(tid)['preparation_state'] == 'DRAFT'
        assert job_post(client, params, 'resume', binding).json() == queued
        assert job_post(client, params, 'claim', binding, claim_id=claim_id).status_code == 409
        assert job_post(client, params, 'claim', binding, claim_id='c'*32).json()['status'] == 'RUNNING'

    def test_browser_and_employee_cannot_share_preparation(self, stored_api):
        client, _, workspace, _ = stored_api
        params, binding = browser_request(client)
        binding.pop('capture')
        tid = binding['preparation_id']
        assert job_post(client, params, 'create', binding, task_name='test').status_code == 200
        freeze = client.post(PREFIX+'workbook-preparations/'+tid+'/freeze', params=params,
            headers={**WRITE,'Idempotency-Key':'draft'}, json=dict(preview_sha256=binding['preview_sha256'],
            parameters=dict(activity_id='P33659', sheets=['current'],filters=[],product_source='DATA_QUERY')))
        assert freeze.status_code == 409 and freeze.json()['detail'] == 'BROWSER_JOB_CONFLICT'
        assert client.post('/api/p4/v1/tasks/'+tid+'/dispatch',headers=WRITE).status_code == 409
        assert job_post(client, params, 'progress', binding, stage='READ', claim_id='a'*32).status_code == 409
        claim = job_post(client, params, 'claim', binding, claim_id='b'*32).json()
        assert job_post(client, params, 'fail', binding, stage='FAILED', claim_id='a'*32).status_code == 409
        worker = dict(**binding, claim_id=claim['claim_id'])
        assert job_post(client, params, 'progress', worker, stage='LOGIN_REQUIRED').status_code == 200
        assert job_post(client, params, 'progress', worker, stage='READ', read=5, total=4).status_code == 409
        assert job_post(client, params, 'progress', worker, stage='COMPLETED').status_code == 422
        assert job_post(client, params, 'fail', worker, stage='FAILED').json()['status'] == 'FAILED'
        assert job_post(client, params, 'claim', binding, claim_id='c'*32).status_code == 409
        assert job_post(client, params, 'progress', worker, stage='READ').status_code == 409
        assert 'result' not in job_get(client, params, tid).json()
        assert workspace.state.get(tid)['preparation_state'] == 'DRAFT'

    def test_single_winner_and_replay_after_lost_response(self, stored_api):
        from concurrent.futures import ThreadPoolExecutor
        client, _, workspace, _ = stored_api
        params, binding = browser_request(client)
        binding.pop('capture')
        tid = binding['preparation_id']
        job_post(client, params, 'create', binding, task_name='concurrency').raise_for_status()
        def claim(value):
            return job_post(client, params, 'claim', binding, claim_id=value)
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(claim,['a'*32, 'b'*32]))
        assert sorted(r.status_code for r in results) == [200,409]
        winner, = [r.json() for r in results if r.is_success]
        revision = workspace.state.get(tid)['revision']
        assert claim(winner['claim_id']).json() == winner
        assert workspace.state.get(tid)['revision'] == revision

    def test_list_skips_other_drafts_and_checks_core_cursor_and_owner(self, json_core_stored_api, monkeypatch):
        client, workspace, _, rows, _, _ = json_core_stored_api
        params, binding = browser_request(client)
        binding.pop('capture')
        assert job_get(client, params).json() == {'jobs': []}
        submitted = job_post(client, params, 'create', binding, task_name='summary').json()
        client_store = workspace.state.clients[params['brand_id'],APP]
        task = rows[params['brand_id'],binding['preparation_id']]
        pages = {'0': {'items':[], 'next_cursor':'42'}, '42': {'items':[task], 'next_cursor':None}}
        monkeypatch.setattr(client_store,'list',lambda employee,cursor: pages[cursor])
        assert job_get(client, params).json() == {'jobs':[submitted]}
        pages['42']['next_cursor'] = '42'
        assert job_get(client, params).status_code == 503
        pages['42']['next_cursor'] = None
        task['summary']['employee_id'] = 'different'
        assert job_get(client, params).status_code == 503


@pytest.mark.parametrize('api', [BROWSER_SCOPES], indirect=True)
class TestFormalBrowserJobs:
    def freeze(self, client, brand='ANF'):
        params, binding = browser_request(client, brand)
        capture = binding.pop('capture')
        capture['first_codes'][1] = capture['pages'][0]['codes'][1] = 'OTHER'
        tid = binding['preparation_id']
        body = dict(parameters=dict(activity_id=binding['activity_id'], sheets=['current'], filters=[]),
                    preview_sha256=binding['preview_sha256'])

        def freeze(**extra):
            return client.post(PREFIX+'workbook-preparations/'+tid+'/freeze', params=params,
                               headers={**WRITE, 'Idempotency-Key': 'draft'}, json={**body, **extra})

        assert freeze(execution_device='invalid').status_code == 422
        result = freeze(execution_device='browser')
        assert result.status_code == 200, result.text
        assert result.json()['execution_device'] == 'browser'
        assert freeze().status_code == 409
        assert freeze(execution_device='browser').json() == result.json()
        return params, binding, capture

    @pytest.mark.parametrize('route', ['dispatch', 'schedule'])
    @pytest.mark.parametrize('brand,notification', [
        ('ANF', None),
        ('HCO', dict(enabled=True, kind='person', recipient_id='496682c5-5ba0-4016-8bc8-710569041bb4', include_result=True)),
    ])
    def test_browser_setup_registers_only_after_confirmation(self, json_core_stored_api, monkeypatch, route, brand, notification):
        from datetime import datetime, timedelta, timezone

        client, workspace, _, rows, *_ = json_core_stored_api
        params, binding, _ = self.freeze(client, brand)
        tid = binding['preparation_id']
        key = params['brand_id'], tid
        original = deepcopy(rows[key]['payload']['task'])
        path = '/api/p4/v1/tasks/' + tid
        setup = dict(display_name='活动复查', notification=notification)
        scheduled = route == 'schedule'
        due = datetime.now(timezone.utc).replace(microsecond=0) + timedelta(days=1)
        options = {'due_at': due.isoformat()} if scheduled else {}
        form = dict(**options, browser_setup=setup)
        execution = dict(task_id=tid, execution_id='exec', source_application='ops-p4-review', dispatch_state='QUEUED')
        plan = dict(task_id=tid, execution_id='exec', schedule_id='sched', due_at=due.isoformat(), status='SCHEDULED',
                    brand_id=params['brand_id'], application_id=APP)
        posts, saved = [], {}

        def core(request):
            resource = request.url.path.split('/automation/')[-1]
            if request.method == 'GET':
                if resource == 'my-review-schedules':
                    return httpx.Response(200, json={'items': [plan] if scheduled and saved else []})
                assert resource == 'my-review-executions/' + tid
                if not saved:
                    return httpx.Response(404, json={'error': {'code': 'RESOURCE_NOT_FOUND'}})
                return httpx.Response(200, json=execution)
            assert request.method == 'POST'
            assert resource == ('my-review-schedules' if scheduled else 'my-review-executions')
            body = json.loads(request.content)
            envelope = body['envelope'] if scheduled else body
            assert envelope['task_type'] == 'review_browser' and envelope['browser_setup'] == setup
            assert envelope['task_id'] == envelope['payload_ref'] == envelope['idempotency_key'] == tid
            assert envelope['brand_id'] == params['brand_id'] and envelope['application_id'] == APP
            posts.append(body)
            if len(posts) == 1 and notification is not None:
                return httpx.Response(503, json={'error': {'code': 'SAVE_FAILED'}})
            assert saved.setdefault(envelope['idempotency_key'], body) == body
            if len(posts) == 1:
                raise httpx.ReadTimeout('lost receipt')
            return httpx.Response(200, json=plan if scheduled else execution)

        devices = workspace.authority.devices(params['brand_id'], APP)
        devices.transport = httpx.MockTransport(core)
        monkeypatch.setattr(workspace.authority, 'devices', lambda *_: devices)

        def submit(body):
            return client.post(path + '/' + route, headers=WRITE, json=body)

        worker = dict(binding, claim_id='d'*32)
        assert submit(options or None).json()['detail'] == 'BROWSER_SETUP_REQUIRED'
        assert not posts
        assert client.get(path, params={'check_browser_setup':1}).json()['browser_handoff'] == 'unsubmitted'
        assert submit(form).status_code == 503
        pending = rows[key]['payload']['task']
        assert not pending.get('execution_id') and not pending.get('_browser_job')
        observed = client.get(path).json()
        assert observed['browser_handoff'] == 'pending'
        if saved and scheduled:
            assert observed['execution_id'] == 'exec' and observed['schedule_id'] == 'sched'
        # A deadline alone is insufficient. An authorized 404 or a matching
        # expired execution permits local archival but never a second dispatch.
        with monkeypatch.context() as late:
            late.setattr(anf_preparation, 'time', lambda: due.timestamp() + 7201)
            assert submit(form).status_code == 409 and len(posts) == 1
            if saved:
                assert client.get(path).json()['browser_handoff'] == 'pending'
                late.setitem(execution, 'dispatch_state', 'EXPIRED')
            assert client.get(path).json()['browser_handoff'] == 'expired'
        assert job_get(client, params).json()['jobs'] == []
        assert job_post(client, params, 'claim', worker).status_code == 409
        assert job_post(client, params, 'register', dict(preparation_id=tid, execution_id='exec',
                                                        task_name=setup['display_name'])).status_code == 409
        for expected_writes in (1, 2):
            assert submit(options or None).status_code == 409
            assert submit(dict(form, browser_setup=dict(setup, display_name='另一个任务'))).status_code == 409
            changed = None if notification else dict(enabled=True, kind='person', recipient_id='other')
            assert submit(dict(form, browser_setup=dict(setup, notification=changed))).status_code == 409
            assert len(posts) == expected_writes
            result = submit(form)
            assert result.status_code == 200, result.text
            task = result.json()
            assert task['browser_handoff'] == 'registered' and task['execution_id'] == 'exec' and task['task_id'] == tid
            assert not {'_browser_setup_digest', '_browser_job', 'browser_setup'} & task.keys()

        assert posts == [posts[0]] * 2 and list(saved) == [tid] and list(rows) == [key]
        current = rows[key]['payload']['task']
        for field in ('parameters', 'standard_sha256', '_preparation_results', '_freeze_sha256', 'employee_id'):
            assert current[field] == original[field]
        job, = job_get(client, params).json()['jobs']
        assert all(job[k] == v for k, v in binding.items())
        assert job['task_name'] == setup['display_name'] and job['status'] == 'QUEUED'
        if scheduled:
            monkeypatch.setattr(anf_preparation, 'time', lambda: due.timestamp() - 1)
            for status in ('SCHEDULED', 'DISPATCHED'):
                plan['status'] = status
                assert job_post(client, params, 'claim', worker).status_code == 409
            monkeypatch.setattr(anf_preparation, 'time', due.timestamp)
        claimed = job_post(client, params, 'claim', worker)
        assert claimed.status_code == 200 and claimed.json()['status'] == 'RUNNING'
        assert submit(form).status_code == 200
        assert job_get(client, params, tid).json()['status'] == 'RUNNING'
        assert len(posts) == 2 and list(rows) == [key]

    @pytest.mark.parametrize('brand', ['ANF', 'HCO'])
    def test_scan_is_bound_to_authorized_shop_and_original_result(self, json_core_stored_api, brand, monkeypatch):
        monkeypatch.setattr(anf_preparation, 'time', lambda: 1797465601)
        client, workspace, _, rows, _, _ = json_core_stored_api
        params, binding, capture = self.freeze(client, brand)
        tid = binding['preparation_id']
        workspace.state.mutate(tid, lambda current: current.update(
            execution_id='exec', state='QUEUED', dispatch_issued_at='2026-12-17T00:00:00Z'))
        registration = dict(preparation_id=tid, execution_id='exec', task_name='同期活动复查')
        job_post(client, params, 'register', registration).raise_for_status()
        worker = dict(**binding, claim_id='a'*32)
        job_post(client, params, 'claim', worker).raise_for_status()

        target = dict(id=binding['activity_id'], start='2028-12-01 00:00:00', end='2028-12-31 23:59:59',
                      label='示例', sharable=True, shareType='PRICE', kind=2, all_products=False)
        peer = dict(target, id='P2', start=target['end'], end='2029-01-01 00:00:00', codes=['EXTRA', 'OTHER'])
        row = dict(id=target['id'], shop=params['shop_id'], sub_type='ITEM_ACTIVITY',
                   start=target['start'], end=target['end'], kind=2, status=2, final_status=2)
        scan = [row, dict(row, id='P2', start=peer['start'], end=peer['end']), dict(row, id='P3', kind=None)]
        evidence = dict(target=target, peers=[peer], scan=scan, list_total=3, elapsed_ms=123)

        def finish(**updates):
            return job_post(client, params, 'finish', worker, capture=dict(capture, evidence=evidence | updates))

        before = deepcopy(rows)
        other = 'ANF0S01' if brand == 'HCO' else 'HCO0S01'
        assert finish(checked_at='2028-10-15 13:45:00').status_code == 409
        assert finish(checked_at='2025-10-15 13:45:00').status_code == 409
        assert finish(scan=[dict(r, shop=other) for r in scan]).status_code == 409
        assert finish(scan=[row, scan[1], dict(scan[2], shop=other)]).status_code == 422
        assert finish(duplicate_check={'matches': [], 'pending_ids': []}).status_code == 422
        assert finish(scan=scan[:-1]).status_code == 422
        with monkeypatch.context() as limit:
            limit.setattr(anf_preparation, 'MAX_PREPARATION_BYTES', 8)
            limit.setattr(anf_preparation, 'evaluate_evidence', lambda *args: pytest.fail('expanded oversized result'))
            storewide = {k: v for k, v in peer.items() if k != 'codes'} | dict(all_products=True)
            assert finish(peers=[storewide]).status_code == 413
        assert rows == before

        result = finish()
        assert result.status_code == 200, result.text
        done = result.json()
        assert done['status'] == 'COMPLETED' and done['result']['sheets'][0]['status'] == 'MISMATCH'
        assert rows[params['brand_id'], tid]['summary']['state'] == 'INCOMPLETE'
        assert done['result']['review']['duplicate_check'] == {
            'matches': [dict(id='P2', start=target['end'], end=target['end'], codes=['OTHER', 'EXTRA'])],
            'pending_ids': ['P3'],
        }
        saved = deepcopy(rows)
        assert finish().json() == done
        assert finish(scan=[row, scan[1], dict(scan[2], kind=3)]).status_code == 409
        assert job_get(client, params, tid).json() == done and rows == saved

    @pytest.mark.parametrize('brand', ['ANF','HCO'])
    def test_register_after_dispatch(self, json_core_stored_api, brand, monkeypatch):
        monkeypatch.setattr(anf_preparation, 'time', lambda: 1797465601)
        client, workspace, _, rows, _, _ = json_core_stored_api
        params, binding, capture = self.freeze(client, brand)
        tid = binding['preparation_id']
        recorded = rows[params['brand_id'], tid]
        assert recorded['summary']['execution_device'] == 'browser'
        assert list(recorded['payload']['task']['_preparation_results']) == [binding['preview_sha256']]
        registration = dict(preparation_id=tid, execution_id='exec', task_name='正式复查')
        assert job_post(client, params, 'register', registration).status_code == 409
        assert job_post(client, params, 'create', binding, task_name='草稿').status_code == 409
        task = workspace.state.mutate(tid, lambda c:c.update(execution_id='exec',state='QUEUED',
                                                              dispatch_issued_at='2026-12-17T00:00:00Z'))
        devices = workspace.authority.devices(params['brand_id'], APP)
        from unittest.mock import MagicMock, patch
        gateway = MagicMock()
        gateway.get.return_value.status_code = 404
        gateway.post.return_value.json.return_value = dict(
            task_id=tid, execution_id='exec', source_application='ops-p4-review', dispatch_state='QUEUED')
        with patch.object(devices, 'session') as session:
            session.return_value.__enter__.return_value = gateway
            assert devices.dispatch(None, task) == 'exec'
        gateway.post.assert_called_once_with('my-review-executions', json=devices.envelope(task))
        assert gateway.post.call_args.kwargs['json']['task_type'] == 'review_browser'
        assert job_post(client, params, 'register', registration, execution_id='other').status_code == 409
        created = job_post(client, params, 'register', registration)
        assert created.status_code == 200, created.text
        assert created.json()['execution_id'] == 'exec'
        assert job_post(client, params, 'register', registration).json() == created.json()
        assert job_post(client, params, 'register', registration, task_name='改名').status_code == 409
        assert job_get(client, params).json()['jobs'] == [created.json()]
        def assert_state(expected):
            row = rows[params['brand_id'], tid]
            assert row['summary']['state'] == row['payload']['task']['state'] == expected
            assert client.get('/api/p4/v1/tasks/'+tid).json()['state'] == expected

        worker = {**binding, 'claim_id':'e'*32}
        assert_state('QUEUED')
        assert job_post(client, params, 'claim', worker).json()['status'] == 'RUNNING'
        assert_state('RUNNING')
        assert job_post(client, params, 'progress', worker, stage='LOGIN_REQUIRED').status_code == 200
        assert_state('WAITING_FOR_USER')
        assert job_post(client, params, 'progress', worker, stage='READ').status_code == 200
        assert_state('RUNNING')
        result = job_post(client, params, 'finish', worker, capture=capture)
        assert_state('INCOMPLETE')
        assert result.status_code == 200, result.text
        assert result.json()['status'] == 'COMPLETED'
        assert job_get(client, params, tid).json() == result.json()
        assert job_post(client, params, 'resume', binding).status_code == 409
        assert job_post(client, params, 'register', registration).json() == result.json()
        assert len(rows) == 1

    def test_cancel_dispatched_before_claim(self, json_core_stored_api, monkeypatch):
        monkeypatch.setattr(anf_preparation, 'time', lambda: 1797465601)
        client, workspace, _, rows, *_ = json_core_stored_api
        params, binding, _ = self.freeze(client)
        tid = binding['preparation_id']
        workspace.state.mutate(tid, lambda c: c.update(execution_id='exec', state='QUEUED',
            dispatch_issued_at='2026-12-17T00:00:00Z'))
        registration = dict(preparation_id=tid, execution_id='exec', task_name='正式复查')
        assert job_post(client, params, 'register', registration).status_code == 200
        for _ in range(2):
            result = job_post(client, params, 'cancel', binding)
            assert result.status_code == 200 and result.json()['status'] == 'CANCELLED'
        assert rows[params['brand_id'], tid]['summary']['state'] == 'CANCELLED'
        assert job_post(client, params, 'claim', binding, claim_id='e'*32).status_code == 409

    @pytest.mark.parametrize('action,expected', [('fail','FAILED'), ('finish','INCOMPLETE'), ('cancel','CANCELLED')])
    def test_schedule_requires_live_dispatch(self, json_core_stored_api, monkeypatch, action, expected):
        client, workspace, _, rows, *_ = json_core_stored_api
        params, binding, capture = self.freeze(client)
        tid = binding['preparation_id']
        due = '2035-01-01T00:00:00Z'
        monkeypatch.setattr(anf_preparation,'time',lambda: 2051222400 - 3600)
        receipt = dict(task_id=tid, execution_id='exec', brand_id=params['brand_id'], application_id=APP,
                       schedule_id='sched', due_at=due, status='SCHEDULED')
        workspace.state.mutate(tid,lambda c:c.update(state='SCHEDULED', execution_id='exec',
            scheduled_for=due, schedule_id='sched', schedule_status='SCHEDULED',dispatch_issued_at='2026-12-17T00:00:00Z'))
        def core(request):
            if request.url.path.endswith('/my-review-schedules'):
                return httpx.Response(200,json={'items':[receipt]})
            assert request.url.path.endswith('/my-review-executions/'+tid)
            return httpx.Response(200,json=dict(task_id=tid,execution_id='exec',source_application='ops-p4-review',
                                                dispatch_state='QUEUED'))
        devices = workspace.authority.devices(params['brand_id'], APP)
        devices.transport = httpx.MockTransport(core)
        monkeypatch.setattr(workspace.authority, 'devices', lambda *_: devices)
        registration = dict(preparation_id=tid, execution_id='exec', task_name='定时复查')
        created = job_post(client, params, 'register', registration)
        assert created.status_code == 200, created.text
        assert created.json()['scheduled_for'] == due
        assert job_post(client, params, 'cancel', binding).status_code == 409
        worker = {**binding,'claim_id':'e'*32}
        for state,status in [('SCHEDULED','QUEUED'),('BLOCKED','FAILED'),('CANCELLED','CANCELLED'),('DISPATCHED','QUEUED')]:
            receipt['status'] = state
            assert job_get(client,params).json()['jobs'][0]['status'] == status
            assert job_get(client,params,tid).json()['status'] == status
            assert job_post(client,params,'claim',worker).status_code == 409
        monkeypatch.setattr(anf_preparation, 'time', lambda: 2051222400 + 7201)
        for state, status in [('CANCELLED', 'CANCELLED'), ('DISPATCHED', 'FAILED')]:
            receipt['status'] = state
            for view in (job_get(client, params).json()['jobs'][0], job_get(client, params, tid).json()):
                assert view['status'] == view['stage'] == status
            assert job_post(client, params, 'claim', worker).status_code == 409
        monkeypatch.setattr(anf_preparation,'time',lambda:2051222401)
        receipt['status']='SCHEDULED'
        assert job_post(client,params,'claim',worker).status_code == 409
        receipt['status']='DISPATCHED'
        assert 'scheduled_for' not in job_get(client,params).json()['jobs'][0]
        assert job_post(client,params,'claim',worker).json()['status'] == 'RUNNING'
        def assert_projection(state):
            summary = rows[params['brand_id'], tid]['summary']
            assert summary['state'] == state and summary['schedule_status'] == 'DISPATCHED'
            assert client.get('/api/p4/v1/tasks/'+tid).json()['state'] == state
            query = {'brand_id':params['brand_id'], 'application_id':APP}
            assert client.get('/api/p4/v1/tasks',params=query).json()['items'][0]['state'] == state

        assert_projection('RUNNING')
        payload = {'cancel':binding, 'finish':{**worker,'capture':capture}, 'fail':{**worker,'stage':'FAILED'}}
        assert job_post(client,params,action,payload[action]).status_code == 200
        assert_projection(expected)
        assert job_post(client,params,'resume',binding).status_code == 409
