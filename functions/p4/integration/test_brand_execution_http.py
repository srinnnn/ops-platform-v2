"""Real local Core and Functions, original synthetic workbooks, no merchant/browser."""
from datetime import datetime, timedelta, timezone
from pathlib import Path
import time
import json

import httpx
import pytest

from p4.integration import three_brand_http as fixture
from p4.integration import test_three_brand_http as core_fixture
from p4.integration.columbia_examples import sample

CORE_SOURCE = core_fixture.ROOT


def prepare(employee, pilot, mode, *, key=None, variant='PASS'):
    body, _ = sample(mode, variant)
    if variant == 'UNKNOWN':
        # Original membership UNKNOWN sample: the platform export has its headers but no rows.
        body['files']['platform'] = fixture.encoded('synthetic-empty-platform', fixture.workbook({
            'Sheet0': [['商品ID', '商品编码', '商品名称', '错误信息']]}))
    query = {'brand_id': pilot['brand_id'], 'shop_id': pilot['shop_id']}
    if mode not in ('legacy', 'fixed-price'):
        preview = fixture.json_result(employee.post(fixture.PREFIX + '/columbia/preview', params=query, json=body))
        body.update(preview_sha256=preview['preview_sha256'], selection=preview['preview'], selection_confirmed=True)
    task = fixture.json_result(employee.post(fixture.PREFIX + '/columbia/tasks', params=query,
        json=body, headers={'Idempotency-Key': key or mode}), (201,))
    assert task['state'] == 'PREPARED' and not task.get('result') and not task.get('execution_id')
    return task


def wait_finished(employee, path):
    deadline = time.monotonic() + 45
    while True:
        task = fixture.json_result(employee.get(path))
        if task.get('execution_state') in ('EXECUTION_COMPLETED', 'FAILED', 'OUTCOME_UNKNOWN'):
            return task
        assert time.monotonic() < deadline, 'Local service execution did not finish'
        time.sleep(.1)


def test_columbia_existing_offline_modes_use_real_service_execution(tmp_path, monkeypatch):
    monkeypatch.setenv('P4_HTTP_FIXTURE_SCOPE', 'columbia')
    monkeypatch.setattr(core_fixture, 'ROOT', CORE_SOURCE)
    with core_fixture.real_core(tmp_path) as manifest:
        pilot = manifest['pilots'][0]
        with fixture.functions_server(manifest) as (origin, transport), fixture.session_client(
                origin, manifest['sessions']['user']) as employee:
            evidence = []
            for mode in ('legacy', 'fixed-price', 'fixed-price-custom', 'membership', 'direct'):
                task = prepare(employee, pilot, mode)
                path = fixture.PREFIX + '/tasks/' + task['task_id']
                # Preparation and owner GET create no execution and run no calculator.
                prepared = fixture.json_result(employee.get(path))
                assert prepared['execution_rejection'] == {'outcome': 'NOT_APPLIED', 'code': 'NOT_SUBMITTED'}
                submitted = fixture.json_result(employee.post(path + '/dispatch'))
                assert submitted['execution_id'] and not submitted.get('scheduled_for')
                task = wait_finished(employee, path)
                assert task['execution_state'] == 'EXECUTION_COMPLETED', (mode, task.get('execution_state'))
                assert task['review_result']['producer'] == 'FUNCTIONS' and task['review_result']['complete'] is True
                assert task['review_outcome'] == 'PASS' and task['collection']['state'] == 'NOT_REQUIRED'
                assert task['file_archive']['state'] == 'VERIFIED'
                output = task['file_archive']['output']['files'][0]
                with httpx.Client(base_url=manifest['core_url'] + '/api/core/v1/', trust_env=False,
                        headers={'Authorization': 'Bearer ' + pilot['workspace_bearer']}) as core:
                    receipt = fixture.json_result(core.get('service-task-workspaces/P4/' + pilot['application_id']
                        + '/' + pilot['brand_id'] + '/tasks/' + task['task_id'] + '/execution'))
                assert receipt['execution_id'] == task['execution_id'] and receipt['result_ref'] == output['file_id']
                assert isinstance(task['timing']['executionMs'], int)
                evidence.append({'mode': mode, 'task_id': task['task_id'], 'execution_id': task['execution_id'],
                    'outcome': task['review_outcome'], 'result_ref': receipt['result_ref'], 'timing': task['timing']})
            assert transport.request_count > 0
            (tmp_path / 'service-execution-evidence.json').write_text(json.dumps(evidence, indent=2), 'utf8')


def test_scheduled_offline_execution_and_csrf_recovery_use_real_get(tmp_path, monkeypatch):
    monkeypatch.setenv('P4_HTTP_FIXTURE_SCOPE', 'columbia')
    monkeypatch.setattr(core_fixture, 'ROOT', CORE_SOURCE)
    with core_fixture.real_core(tmp_path) as manifest:
        pilot = manifest['pilots'][0]
        with fixture.functions_server(manifest) as (origin, transport), fixture.session_client(
                origin, manifest['sessions']['user']) as employee:
            task = prepare(employee, pilot, 'direct', variant='FAIL')
            path = fixture.PREFIX + '/tasks/' + task['task_id']
            due = datetime.now(timezone.utc) + timedelta(seconds=3)
            assert employee.post(path + '/schedule', json={'due_at': due.isoformat()},
                headers={'X-CSRF-Token': ''}).status_code == 403
            prepared = fixture.json_result(employee.get(path))
            assert prepared['execution_rejection'] == {'outcome': 'NOT_APPLIED', 'code': 'NOT_SUBMITTED'}
            assert not prepared.get('scheduled_for') and not prepared.get('schedule_id')
            planned = fixture.json_result(employee.post(path + '/schedule', json={'due_at': due.isoformat()}))
            assert planned['execution_state'] == 'SCHEDULED' and planned['schedule_id']
            assert datetime.fromisoformat(planned['scheduled_for']) == due
            before_due = fixture.json_result(employee.get(path))
            assert not before_due.get('result') and before_due['review_result']['complete'] is False
            task = wait_finished(employee, path)
            assert task['execution_state'] == 'EXECUTION_COMPLETED' and task['review_outcome'] == 'FAIL'
            assert task['schedule_id'] == planned['schedule_id'] and task['review_result']['complete'] is True


def test_three_capture_brands_prepare_then_schedule_on_original_owner_routes(tmp_path, monkeypatch):
    monkeypatch.setenv('P4_HTTP_FIXTURE_SCOPE', '')
    monkeypatch.setattr(core_fixture, 'ROOT', CORE_SOURCE)
    with core_fixture.real_core(tmp_path) as manifest:
        with fixture.functions_server(manifest) as (origin, transport), fixture.session_client(
                origin, manifest['sessions']['user']) as employee:
            due = datetime.now(timezone.utc) + timedelta(minutes=5)
            for pilot in manifest['pilots']:
                tool = pilot['tool']
                standard, _, _ = fixture.materials(tool)
                common = {'Idempotency-Key': 'capture-schedule-' + tool}
                if tool == 'bape':
                    data = {key: pilot[key] for key in ('brand_id', 'application_id', 'shop_id')}
                    data['mapping'] = json.dumps(standard['mapping'])
                    response = employee.post(fixture.PREFIX + '/bape/price-verifications', data=data,
                        files={'file': ('original.xlsx', standard['original'])}, headers=common)
                elif tool == 'rapido':
                    body = {key: pilot[key] for key in ('brand_id', 'application_id', 'shop_id')}
                    response = employee.post(fixture.PREFIX + '/rapido/tasks', json={**body, 'standard': standard}, headers=common)
                else:
                    response = employee.post(fixture.PREFIX + '/columbia/tasks', json=standard,
                        params={key: pilot[key] for key in ('brand_id', 'shop_id')}, headers=common)
                task = fixture.json_result(response, (201, 202))
                assert not task.get('execution_id') and not task.get('result')
                path = fixture.PREFIX + '/tasks/' + task['task_id']
                response = employee.post(path + '/schedule', json={'due_at': due.isoformat()})
                assert response.status_code == 200, (tool, transport.failures[-3:])
                planned = fixture.json_result(response)
                assert planned['execution_state'] == 'SCHEDULED' and planned['execution_id'] and planned['schedule_id']
                read = fixture.json_result(employee.get(path))
                assert read['execution_id'] == planned['execution_id'] and read['schedule_id'] == planned['schedule_id']
                assert read['standard_sha256'] == task['standard_sha256'] and not read.get('result')
                assert datetime.fromisoformat(read['scheduled_for']) == due


def test_original_incomplete_result_stays_unknown_and_reports_failed(tmp_path, monkeypatch):
    monkeypatch.setenv('P4_HTTP_FIXTURE_SCOPE', 'columbia')
    monkeypatch.setattr(core_fixture, 'ROOT', CORE_SOURCE)
    with core_fixture.real_core(tmp_path) as manifest:
        pilot = manifest['pilots'][0]
        with fixture.functions_server(manifest) as (origin, _), fixture.session_client(
                origin, manifest['sessions']['user']) as employee:
            task = prepare(employee, pilot, 'membership', variant='UNKNOWN')
            path = fixture.PREFIX + '/tasks/' + task['task_id']
            fixture.json_result(employee.post(path + '/dispatch'))
            result = wait_finished(employee, path)
            assert result['execution_state'] == 'FAILED' and result['review_outcome'] == 'UNKNOWN'
            assert result['review_result']['complete'] is False and result['file_archive']['state'] == 'VERIFIED'
            with httpx.Client(base_url=manifest['core_url'] + '/api/core/v1/', trust_env=False,
                    headers={'Authorization': 'Bearer ' + pilot['workspace_bearer']}) as core:
                receipt = fixture.json_result(core.get('service-task-workspaces/P4/' + pilot['application_id']
                    + '/' + pilot['brand_id'] + '/tasks/' + result['task_id'] + '/execution'))
            assert receipt['error_code'] == 'REVIEW_RESULT_INCOMPLETE' and receipt['result_ref'] is None


@pytest.mark.parametrize('report_committed', [False, True])
def test_unknown_claim_and_report_reuse_keys_without_recomputation(tmp_path, monkeypatch, report_committed):
    from p4 import brand_review
    original_engine = brand_review.engine
    calls = []
    def observed(name, *args):
        if name == 'review_columbia':
            calls.append(args[0])
        return original_engine(name, *args)
    monkeypatch.setattr(brand_review, 'engine', observed)
    original_transport = fixture.LoopbackCoreTransport
    class LostReceipts(original_transport):
        def __init__(self, url):
            super().__init__(url)
            self.claim_keys = []
            self.report_keys = []
            self.lost_claim = False
            self.lost_report = False
        def handle_request(self, request):
            is_report = request.method == 'POST' and request.url.path.endswith('/execution/reports')
            if is_report:
                self.report_keys.append(request.headers['Idempotency-Key'])
                if not self.lost_report and not report_committed:
                    self.lost_report = True
                    raise httpx.ReadTimeout('synthetic report receipt unknown', request=request)
            response = super().handle_request(request)
            if request.method == 'POST' and request.url.path.endswith('/execution-claims') and response.status_code == 200:
                value = json.loads(response.read())
                if value.get('execution') is not None:
                    self.claim_keys.append(request.headers['Idempotency-Key'])
                    if not self.lost_claim:
                        self.lost_claim = True
                        raise httpx.ReadTimeout('synthetic committed claim receipt unknown', request=request)
            if is_report and not self.lost_report and report_committed and response.status_code == 200:
                response.read()
                self.lost_report = True
                raise httpx.ReadTimeout('synthetic committed report receipt unknown', request=request)
            return response
    monkeypatch.setattr(fixture, 'LoopbackCoreTransport', LostReceipts)
    monkeypatch.setenv('P4_HTTP_FIXTURE_SCOPE', 'columbia')
    monkeypatch.setattr(core_fixture, 'ROOT', CORE_SOURCE)
    with core_fixture.real_core(tmp_path) as manifest:
        with fixture.functions_server(manifest) as (origin, transport), fixture.session_client(
                origin, manifest['sessions']['user']) as employee:
            task = prepare(employee, manifest['pilots'][0], 'legacy')
            path = fixture.PREFIX + '/tasks/' + task['task_id']
            fixture.json_result(employee.post(path + '/dispatch'))
            result = wait_finished(employee, path)
            assert result['execution_state'] == 'EXECUTION_COMPLETED' and result['review_outcome'] == 'PASS'
            assert calls == ['legacy'] and len(transport.claim_keys) >= 2
            assert len(set(transport.claim_keys)) == 1
            assert transport.lost_claim and transport.lost_report
            assert len(transport.report_keys) == (1 if report_committed else 2)
            assert len(set(transport.report_keys)) == 1
