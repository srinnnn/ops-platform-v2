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
def api(tmp_path):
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
    app = create_pilot_app(tmp_path/'state', authority, SCOPES)
    with TestClient(app, base_url=ORIGIN) as client:
        client.cookies.update({SESSION: 'employee-one', CSRF: 'synthetic-csrf'})
        yield client, policy, app.state.pilot


def post(api, route, selection, brand='ANF', *, content=None, **kwargs):
    return api.post(PREFIX+route, params=scope(brand), headers=WRITE,
        files={'file': ('original.xlsx', workbook() if content is None else content)},
        data={'selection': json.dumps(selection)}, **kwargs)


@pytest.mark.parametrize('brand', ['ANF', 'HCO'])
def test_inspection_filters_and_additive_preview_use_original_rules(api, brand):
    client, _, state = api
    content = workbook()
    result = post(client, 'workbook-inspections', {}, brand, content=content)
    assert result.status_code == 200, result.text
    inspected = result.json()
    assert inspected['scope'] == {**scope(brand), 'brand': brand}
    assert inspected['standard_sha256'] == sha256(content).hexdigest()
    assert inspected['file_size'] == len(content) and inspected['file_name'] == 'original.xlsx'
    assert inspected['sheets'][1]['price_flag_options'] == [
        {'value': 'OTHER', 'count': 1}, {'value': 'RL', 'count': 3}]
    assert inspected['sheets'][2] == dict(name='invalid', valid=False, fields={},
        error='表头 brand 必须且只能出现一次（Brand / Price Flag / 商品编号）', headers=[],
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
        yield b''  # Starlette may obtain the generator before any request bytes are read.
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
    # An early exception inside an open XLSX iterator must also release its ZIP handle.
    assert post(client, 'workbook-filter-values', dict(sheet_name='current', column_index=3,
        columns=[dict(column_index=3, values=['s:B'])])).status_code == 422
    assert len(paths) == 3 and all(not p.exists() for p in paths)
    monkeypatch.setattr(anf_preparation, 'MAX_FILE_BYTES', 16)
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
