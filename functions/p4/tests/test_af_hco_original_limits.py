"""Large approved source workbooks retain bytes and historical size boundaries."""
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from io import BytesIO
import json
from zipfile import ZipFile, ZIP_DEFLATED, ZIP_STORED

import httpx
from openpyxl import Workbook
import pytest
from fastapi import HTTPException

from p4.bape_routes import inspect_source_bytes
from p4.core_files import FileArchiveError
from p4.core_service_files import CoreServiceFileTransport
from p4.file_archive import (
    AF_HCO_SOURCE_EXPANDED_BYTES, AF_HCO_SOURCE_FILE_BYTES, ArchiveFile,
    MAX_FILE_BYTES, TaskFileArchive, original_file_limit,
)
from p4.platform import Store
from p4.tests.test_anf_preparation import api

APP = 'p4-anf-hco-review'
SCOPES = [
    dict(brand='ANF', tool='anf', brand_id='e4df136a99874a164cf5910e8f8921c9', shop_id='ANF0S01', application_id=APP),
    dict(brand='HCO', tool='anf', brand_id='ac21743329a6a4f80f7be4438c19c5ef', shop_id='HCO0S01', application_id=APP),
]


def source_book(padding, compression=ZIP_STORED):
    book = Workbook()
    book.remove(book.active)
    for i in range(7):
        sheet = book.create_sheet('stage-' + str(i + 1))
        headers = ['Brand', 'Brand2', '商品编号'] + ['field-' + str(j) for j in range(16)]
        headers[10 if i in (1, 2) else 11] = 'Price Flag-10.15'
        headers[17] = 'sale专区'
        if i in (1, 2):
            headers.pop()
        sheet.append(headers)
        for brand in ('ANF', 'HCO'):
            values = [None] * len(headers)
            values[0], values[2], values[headers.index('Price Flag-10.15')] = brand, 'SYNTHETIC01', 'RL'
            sheet.append(values)
    output = BytesIO()
    book.save(output)
    book.close()
    with ZipFile(output, 'a') as archive:
        archive.writestr('synthetic-padding.bin', b'x' * padding, compress_type=compression)
    return output.getvalue()


@pytest.fixture(scope='module')
def large_source():
    return source_book(15 * 1024**2)


@pytest.mark.parametrize('api', [SCOPES], indirect=True)
@pytest.mark.parametrize('scope', SCOPES)
def test_large_source_inspection_and_preview_keep_seven_sheets_and_original_hash(api, scope, large_source):
    client, _, _ = api
    params = {k: scope[k] for k in ('brand_id', 'application_id', 'shop_id')}
    headers = {'Origin': 'https://pilot.test', 'X-CSRF-Token': 'synthetic-csrf'}
    content = large_source
    assert MAX_FILE_BYTES < len(content) < AF_HCO_SOURCE_FILE_BYTES
    for route, selection in [('workbook-inspections', {}), ('workbook-previews', {'sheets': ['stage-1'], 'filters': []})]:
        response = client.post('/api/p4/v1/anf/' + route, params=params, headers=headers,
                               files={'file': ('source.xlsx', content)}, data={'selection': json.dumps(selection)})
        assert response.status_code == 200, response.text
        result = response.json()
        assert result['standard_sha256'] == sha256(content).hexdigest()
        assert result['file_size'] == len(content)
        if route == 'workbook-inspections':
            assert len(result['sheets']) == 7
            assert all(s['valid'] for s in result['sheets'])
            assert {s['fields']['flag'] for s in result['sheets']} == {10, 11}
        else:
            assert result['sheets'][0]['matched_rows'] == result['sheets'][0]['unique_count'] == 1


def test_large_original_archive_preserves_bytes_but_result_and_foreign_scopes_keep_ten_mib(tmp_path, large_source):
    store = Store(tmp_path)
    try:
        archive = TaskFileArchive(store)
        task = store.create('employee', 'exact', SCOPES[0])
        archive.begin(task['task_id'])
        archive.stage(task['task_id'], 'inputs', task['task_id'],
                      [ArchiveFile('original', 'frozen_plan_source', 'source.xlsx', 'application/octet-stream', large_source)])
        saved = store.db.execute('SELECT content FROM task_archive_files WHERE task_id=?', (task['task_id'],)).fetchone()[0]
        assert saved == large_source
        with pytest.raises(FileArchiveError, match='FILE_SIZE_LIMIT'):
            archive.stage(task['task_id'], 'output', 'run',
                          [ArchiveFile('output', 'audit_package', 'result.zip', 'application/zip', large_source)])
        foreign = store.create('employee', 'foreign', {**SCOPES[0], 'brand_id': 'foreign-brand'})
        archive.begin(foreign['task_id'])
        with pytest.raises(FileArchiveError, match='FILE_SIZE_LIMIT'):
            archive.stage(foreign['task_id'], 'inputs', foreign['task_id'],
                          [ArchiveFile('original', 'frozen_plan_source', 'source.xlsx', 'application/octet-stream', large_source)])
    finally:
        store.db.close()


def test_expanded_original_budget_accepts_real_shape_without_relaxing_legacy_zip_limit():
    content = source_book(96 * 1024**2, ZIP_DEFLATED)
    with pytest.raises(HTTPException) as error:
        inspect_source_bytes(content)
    assert error.value.status_code == 413
    book = inspect_source_bytes(content, max_bytes=AF_HCO_SOURCE_FILE_BYTES,
                                max_expanded_bytes=AF_HCO_SOURCE_EXPANDED_BYTES)
    try:
        assert len(book.sheetnames) == 7
    finally:
        book.close()
    with pytest.raises(HTTPException) as error:
        inspect_source_bytes(source_book(129 * 1024**2, ZIP_DEFLATED),
                             max_bytes=AF_HCO_SOURCE_FILE_BYTES, max_expanded_bytes=AF_HCO_SOURCE_EXPANDED_BYTES)
    assert error.value.status_code == 413


def test_service_original_download_retains_full_large_bytes_and_rejects_wrong_scope(large_source):
    content = large_source
    expected_hash = sha256(content).hexdigest()
    scope = {k: SCOPES[0][k] for k in ('brand_id', 'application_id')}
    scope.update(module_id='P4', task_id='synthetic-task')
    calls = []

    def respond(request):
        calls.append(request.url.path)
        if request.url.path.endswith('/service-credentials'):
            return httpx.Response(200, json={'access_token': 'synthetic-only', 'token_type': 'Bearer',
                'expires_at': (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()})
        return httpx.Response(200, content=content, headers={'Content-Type': 'application/octet-stream',
            'Content-Length': str(len(content)), 'X-File-SHA256': expected_hash})

    transport = CoreServiceFileTransport('https://core.test', lambda: 'synthetic-workload',
                                         http_transport=httpx.MockTransport(respond))
    try:
        assert transport.read_original(scope, 'source-operation', expected_size=len(content), expected_sha256=expected_hash) == content
        observed = len(calls)
        with pytest.raises(FileArchiveError, match='FILE_SIZE_LIMIT'):
            transport.read_original({**scope, 'application_id': 'p4-bape-price-verification'}, 'source-operation',
                                    expected_size=len(content), expected_sha256=expected_hash)
        assert len(calls) == observed
        assert original_file_limit({**scope, 'module_id': 'P1'}) == MAX_FILE_BYTES
    finally:
        transport.close()


@pytest.mark.parametrize('api', [SCOPES], indirect=True)
def test_preparation_rejects_overexpanded_source_before_parser(api, monkeypatch):
    from p4 import anf_preparation
    def must_not_parse(*args, **kwargs):
        raise AssertionError('unsafe archive reached parser')
    monkeypatch.setattr(anf_preparation, 'inspect_workbook', must_not_parse)
    client, _, _ = api
    response = client.post('/api/p4/v1/anf/workbook-inspections',
        params={k: SCOPES[0][k] for k in ('brand_id', 'application_id', 'shop_id')},
        headers={'Origin': 'https://pilot.test', 'X-CSRF-Token': 'synthetic-csrf'},
        files={'file': ('source.xlsx', source_book(129 * 1024**2, ZIP_DEFLATED))}, data={'selection': '{}'})
    assert response.status_code == 413
