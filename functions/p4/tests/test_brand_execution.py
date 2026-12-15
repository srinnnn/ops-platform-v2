"""Existing owner task routes prepare first; execution is explicitly confirmed."""
from hashlib import sha256
from types import SimpleNamespace
import json
from datetime import datetime, timedelta, timezone

import httpx
import pytest

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from p4.bape_routes import install_bape_routes
from p4.tests.test_brand_review import setup, WRITE, xlsx, create
from p4.tests.test_bape_collector_engine import fixture


def test_offline_columbia_prepares_and_resumes_without_computation(setup):
    app, client, _, calls = setup
    body = {'operation': 'legacy', 'confirmed': True,
            'files': {'brand': xlsx(), 'platform': xlsx()}}
    path = '/api/p4/v1/columbia/tasks?brand_id=columbia&shop_id=columbia-shop'
    response = client.post(path, headers=WRITE, json=body)
    assert response.status_code == 201, response.text
    task = response.json()
    assert not calls
    assert task['state'] == 'PREPARED' and task['file_archive']['inputs']['state'] == 'VERIFIED'
    assert task.get('execution_id') is None and task['review_result']['complete'] is False
    restored = client.post('/api/p4/v1/columbia/tasks/' + task['task_id'] + '/resume', headers=WRITE)
    assert restored.status_code == 200 and restored.json()['task_id'] == task['task_id']
    assert not calls and not app.state.pilot.state.get(task['task_id']).get('review_started')


def test_bape_preparation_does_not_dispatch():
    _, content, _, _ = fixture()
    mapping = {'grain': 'PLU', 'sheet': 'Prices', 'header_row': 1, 'code_column': 1, 'price_column': 2}
    calls = []
    task = {'task_id': 'synthetic-task', 'standard_sha256': sha256(content).hexdigest(), 'state': 'PREPARED'}
    class Workspace:
        def employee(self, *args):
            return 'synthetic-owner'
        def create(self, request, body, key):
            assert body['parameters'] == {'mapping': mapping}
            return task
        def original(self, request, tid, raw, name):
            assert raw == content
        def dispatch(self, *args):
            calls.append('dispatch')
        def detail(self, *args):
            return task
    app = FastAPI()
    app.state.pilot = Workspace()
    install_bape_routes(app)
    with TestClient(app) as client:
        response = client.post('/api/p4/v1/bape/price-verifications',
            headers={'Idempotency-Key': 'original'}, data={
                'brand_id': 'synthetic-brand', 'application_id': 'p4-bape-price-verification',
                'shop_id': '22', 'mapping': json.dumps(mapping)},
            files={'file': ('source.xlsx', content)})
        assert response.status_code == 202
        assert response.json() == task and calls == []


class Devices:
    def claim_service_execution(self, client, key):
        # The simultaneous Columbia service poll has no offline work in this fixture.
        return {"execution": None}

    def __init__(self):
        self.calls = 0
        self.receipt = None
        self.failure = None
        self.read_failure = None
        self.plan = None

    def read_execution(self, request, task):
        if self.read_failure:
            raise self.read_failure
        return self.receipt

    def dispatch(self, request, task):
        self.calls += 1
        assert task['dispatch_issued_at'].endswith('Z')  # Core's existing envelope time pattern.
        if self.failure:
            raise self.failure
        self.receipt = {'task_id': task['task_id'], 'execution_id': 'synthetic-execution',
                        'source_application': 'ops-p4-review', 'revision': 1, 'dispatch_state': 'QUEUED'}
        return self.receipt['execution_id']

    def schedule(self, request, task, due):
        self.dispatch(request, task)
        self.receipt['dispatch_state'] = 'SCHEDULED'
        self.plan = {**self.receipt, 'brand_id': task['brand_id'], 'application_id': task['application_id'],
                     'due_at': due.isoformat(), 'schedule_id': 'synthetic-schedule', 'status': 'SCHEDULED'}
        return self.plan

    def schedules(self, request):
        return {'synthetic-execution': self.plan} if self.plan else {}


@pytest.mark.parametrize('scheduled', [False, True])
def test_definite_rejection_requires_current_core_absence_and_reuses_task(setup, monkeypatch, scheduled):
    app, client, files, calls = setup
    devices = Devices()
    monkeypatch.setattr(app.state.pilot.authority, 'devices', lambda *args: devices)
    task = create(client).json()
    path = '/api/p4/v1/tasks/' + task['task_id']
    suffix = '/schedule' if scheduled else '/dispatch'
    due = (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()
    body = {'due_at': due} if scheduled else None
    devices.failure = HTTPException(403, 'PERMISSION_DENIED')
    rejected = client.post(path + suffix, headers=WRITE, json=body)
    assert rejected.status_code == 403
    saved_files = list(files.names)
    read = client.get(path)
    assert read.status_code == 200
    restored = read.json()
    assert restored['state'] == 'PREPARED' and restored['file_archive']['inputs']['state'] == 'VERIFIED'
    assert restored['execution_rejection']['outcome'] == 'NOT_APPLIED'
    assert restored['execution_rejection']['code'] == 'PERMISSION_DENIED'
    assert '_execution_submission' not in restored and not restored.get('execution_id')
    if scheduled:
        assert datetime.fromisoformat(restored['execution_rejection']['due_at']) == datetime.fromisoformat(due)
    else:
        assert 'due_at' not in restored['execution_rejection'] and not restored.get('scheduled_for')
    devices.failure = None
    result = client.post(path + suffix, headers=WRITE, json=body)
    assert result.status_code == 200, result.text
    assert result.json()['execution_id'] == 'synthetic-execution'
    assert result.json()['task_id'] == task['task_id'] and devices.calls == 2
    assert files.names == saved_files and not calls


@pytest.mark.parametrize('committed', [False, True])
def test_unknown_submit_only_reads_and_never_submits_twice(setup, monkeypatch, committed):
    app, client, _, calls = setup
    devices = Devices()
    task = create(client).json()
    path = '/api/p4/v1/tasks/' + task['task_id']
    def unknown(request, raw):
        devices.calls += 1
        if committed:
            devices.receipt = {'task_id': raw['task_id'], 'execution_id': 'synthetic-execution',
                'source_application': 'ops-p4-review', 'revision': 1, 'dispatch_state': 'QUEUED'}
        raise httpx.ReadTimeout('synthetic response unknown')
    devices.dispatch = unknown
    monkeypatch.setattr(app.state.pilot.authority, 'devices', lambda *args: devices)
    assert client.post(path + '/dispatch', headers=WRITE).status_code == 503
    restored = client.get(path).json()
    assert 'execution_rejection' not in restored
    assert restored['state'] == ('QUEUED' if committed else 'UNKNOWN')
    assert client.post(path + '/dispatch', headers=WRITE).status_code == 200
    assert devices.calls == 1 and not calls


@pytest.mark.parametrize('scheduled', [False, True])
def test_not_submitted_proof_needs_core_absence_even_when_local_csrf_was_missing(setup, monkeypatch, scheduled):
    app, client, _, calls = setup
    devices = Devices()
    monkeypatch.setattr(app.state.pilot.authority, 'devices', lambda *args: devices)
    task = create(client).json()
    path = '/api/p4/v1/tasks/' + task['task_id']
    body = {'due_at': (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()} if scheduled else None
    assert client.post(path + ('/schedule' if scheduled else '/dispatch'), json=body).status_code == 403
    restored = client.get(path).json()
    assert restored['execution_rejection'] == {'outcome': 'NOT_APPLIED', 'code': 'NOT_SUBMITTED'}
    assert 'scheduled_for' not in restored and not restored.get('execution_id') and devices.calls == 0
    devices.read_failure = HTTPException(503, 'EXECUTION_RECEIPT_UNCONFIRMED')
    assert 'execution_rejection' not in client.get(path).json()
    assert not calls


def offline_prepared(client):
    response = client.post('/api/p4/v1/columbia/tasks?brand_id=columbia&shop_id=columbia-shop',
        headers=WRITE, json={'operation': 'legacy', 'confirmed': True,
                            'files': {'brand': xlsx(), 'platform': xlsx()}})
    assert response.status_code == 201
    return response.json()


def claim_for(task, *, expired=False):
    return {'task_id': task['task_id'], 'execution_id': 'service-' + task['task_id'],
        'source_application': 'ops-p4-review', 'dispatch_state': 'RUNNING', 'revision': 2,
        'workspace_revision': task['revision'], 'lease_id': 'synthetic-lease', 'fencing_token': 1,
        'lease_expires_at': (datetime.now(timezone.utc) + timedelta(seconds=-1 if expired else 120)).isoformat()}


def test_expired_claim_is_rejected_before_reading_original_or_running_engine(setup, monkeypatch):
    app, client, _, calls = setup
    task = offline_prepared(client)
    execution = app.state.pilot.executions
    scope = ('columbia', 'p4-columbia-review')
    claim = claim_for(task, expired=True)
    execution.pending[scope] = claim
    def forbidden(*args):
        raise AssertionError('expired claim reached a Core read or original bytes')
    monkeypatch.setattr(execution, 'devices', forbidden)
    monkeypatch.setattr(app.state.brand_reviews, 'load', forbidden)
    execution._finish(scope, claim)
    assert scope not in execution.pending and not calls
    assert not app.state.pilot.state.get(task['task_id']).get('review_started')


def test_current_lease_mismatch_rejected_before_computation(setup, monkeypatch):
    app, client, _, calls = setup
    task = offline_prepared(client)
    execution = app.state.pilot.executions
    claim = claim_for(task)
    current = {**claim, 'lease_id': 'different-lease'}
    monkeypatch.setattr(execution, 'devices', lambda _: SimpleNamespace(service_execution=lambda *args: current))
    with pytest.raises(HTTPException, match='SERVICE_EXECUTION_LEASE_MISMATCH'):
        execution._finish(('columbia', 'p4-columbia-review'), claim)
    assert not calls and not app.state.pilot.state.get(task['task_id']).get('review_started')


def test_wrong_success_report_receipt_keeps_pending_and_never_recomputes(setup, monkeypatch):
    app, client, _, calls = setup
    task = offline_prepared(client)
    raw = app.state.pilot.state.get(task['task_id'])
    frozen, files = app.state.brand_reviews.load(raw)
    app.state.brand_reviews.evaluate(raw, frozen, files, None)
    before = len(calls)
    execution = app.state.pilot.executions
    claim = claim_for(task)
    scope = ('columbia', 'p4-columbia-review')
    execution.pending[scope] = claim
    monkeypatch.setattr(execution, 'devices', lambda _: SimpleNamespace(
        service_execution=lambda *args: claim,
        report_service_execution=lambda *args: claim))  # HTTP success, still RUNNING.
    with pytest.raises(HTTPException, match='EXECUTION_REPORT_UNCONFIRMED'):
        execution._finish(scope, claim)
    assert scope in execution.pending and len(calls) == before
    assert claim['_report']['status'] == 'EXECUTION_COMPLETED'
