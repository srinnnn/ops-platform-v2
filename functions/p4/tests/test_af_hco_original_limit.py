"""Preserve the live AF/HCO input contract in the shared native client."""
from hashlib import sha256

import httpx
import pytest

from p4.core_files import FileArchiveError
from p4.file_archive import original_file_limit, MAX_FILE_BYTES, AF_HCO_SOURCE_FILE_BYTES
from p4.pilot_worker import run_af_hco_review_assignment


@pytest.mark.parametrize('brand,brand_id', [
    ('ANF', 'e4df136a99874a164cf5910e8f8921c9'),
    ('HCO', 'ac21743329a6a4f80f7be4438c19c5ef'),
])
@pytest.mark.parametrize('size', [MAX_FILE_BYTES + 1, AF_HCO_SOURCE_FILE_BYTES, AF_HCO_SOURCE_FILE_BYTES + 1])
def test_live_af_hco_limit_before_local_import(tmp_path, brand, brand_id, size):
    data = b'x' * size
    task = dict(task_id='synthetic-task', execution_id='synthetic-execution',
        tool='anf', brand=brand, brand_id=brand_id, application_id='p4-anf-hco-review',
        shop_id=brand+'0S01', execution_contract='af-hco-review-v1', operation='activity_review',
        parameters={}, standard_sha256=sha256(data).hexdigest(),
        file_archive={'inputs': {'files': [{'name': 'synthetic.xlsx'}]}})
    assignment = {key:task[key] for key in ('task_id', 'execution_id', 'brand_id', 'application_id')}
    assignment.update(payload_ref=task['task_id'], task_type='review',
        execution_target='EMPLOYEE_AGENT', lease_id='synthetic-lease', fencing_token=1)
    imports = []
    class ImportReached(Exception):
        pass
    def remote(request):
        assert request.headers['X-P4-Anf-Protocol'] == 'AF_HCO_REVIEW_V1'
        assert request.method == 'GET'
        if request.url.path.endswith('/input'):
            return httpx.Response(200, json=task)
        assert request.url.path.endswith('/input/content')
        return httpx.Response(200, content=data)
    def local(request):
        assert request.method == 'POST' and request.url.path == '/api/workbooks'
        imports.append(request.url.path)
        raise ImportReached
    with httpx.Client(base_url='https://functions.synthetic.invalid', transport=httpx.MockTransport(remote)) as r, \
            httpx.Client(base_url='http://127.0.0.1:8765', transport=httpx.MockTransport(local)) as l:
        error = ImportReached if size <= AF_HCO_SOURCE_FILE_BYTES else FileArchiveError
        with pytest.raises(error):
            run_af_hco_review_assignment(r, l, assignment, verify_lease=lambda:None, journal=tmp_path/'journal.json')
    assert len(imports) == (1 if size <= AF_HCO_SOURCE_FILE_BYTES else 0)


@pytest.mark.parametrize('change', [
    {'brand_id': 'b3fcfcc319ba669fae2a92780cc62601'},
    {'application_id': 'p4-columbia-review'},
    {'module_id': 'P3'},
])
def test_other_scope_keeps_original_limit(change):
    scope = dict(brand_id='e4df136a99874a164cf5910e8f8921c9', application_id='p4-anf-hco-review', module_id='P4')
    scope.update(change)
    assert original_file_limit(scope) == MAX_FILE_BYTES
