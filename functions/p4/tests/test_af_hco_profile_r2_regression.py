"""Only the two r1 findings: formal composition and public list projection."""
from copy import deepcopy
import importlib.util
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

spec = importlib.util.spec_from_file_location(
    'profile_test_helpers', Path(__file__).with_name('test_af_hco_service_profile.py'))
a = importlib.util.module_from_spec(spec)
spec.loader.exec_module(a)


@pytest.mark.parametrize('p3,unified', [('1', '0'), ('0', '1'), ('1', '1')])
def test_formal_listener_entry_never_composes_legacy_profile(monkeypatch, p3, unified):
    import functions_listener
    a.configure(monkeypatch, ('ANF',))
    monkeypatch.setenv('OPS_FUNCTIONS_P3_PREVIEW', p3)
    monkeypatch.setenv('OPS_FUNCTIONS_UNIFIED', unified)
    calls = []
    def forbidden(*args, **kwargs):
        calls.append('legacy-composition')
        raise AssertionError('DEDICATED_PROFILE_ENTERED_LEGACY_COMPOSER')
    monkeypatch.setattr(functions_listener, 'configured_authorizer', forbidden)
    monkeypatch.setattr(functions_listener, 'compose_listener', forbidden)
    launched = []
    import uvicorn
    monkeypatch.setattr(uvicorn, 'run', lambda app, **_: launched.append(app))
    functions_listener.main()
    assert calls == [] and len(launched) == 1
    with TestClient(launched[0]) as c:
        assert c.get('/api/health').status_code == 200
        for path in ('/api/p3/v1/health', '/p1/health', '/api/p2/health', '/api/p4/v2/tasks'):
            assert c.get(path).status_code == 404


class CoreWorkspace:
    """Synthetic Core storage boundary; actual CorePilotState and HTTP routes run."""
    def __init__(self): self.rows = {}
    def create(self, tid, owner, key, fingerprint, payload, summary):
        self.rows[tid] = dict(task_id=tid, employee_id=owner, idempotency_key=key,
                              request_sha256=fingerprint, revision=1,
                              payload=deepcopy(payload), summary=deepcopy(summary))
        return deepcopy(self.rows[tid])
    def get(self, tid): return deepcopy(self.rows[tid])
    def list(self, owner, cursor):
        return dict(items=[{k: deepcopy(v) for k, v in r.items() if k != 'payload'}
                           for r in self.rows.values() if r['employee_id'] == owner], next_cursor=None)


@pytest.mark.parametrize('storage', ['local-sqlite', 'core-workspace'])
@pytest.mark.parametrize('phase', ['PREPARED', 'COMPLETED'])
def test_list_matches_detail_archive_state_and_private_field_cleaning(tmp_path, storage, phase):
    from p4.pilot import create_pilot_app, PREFIX
    row = a.scope('ANF')
    extra = {}
    store = None
    if storage == 'core-workspace':
        store = CoreWorkspace()
        extra = dict(service=object(), workspace_clients={(row['brand_id'], a.APP): store})
    app = create_pilot_app(tmp_path if store is None else None, a.Authority(), [row],
                           af_hco_review_only=True, stop_proof_verifier=a.verifier([row]), **extra)
    with TestClient(app, headers={'X-Test-Owner': 'synthetic-employee'}) as c:
        created = c.post(PREFIX + '/tasks', json=a.body(row), headers={'Idempotency-Key': phase})
        assert created.status_code == 201, created.text
        tid = created.json()['task_id']
        w = app.state.pilot
        def update(t):
            t.update(_schedule_attempted=False, _schedule_rejections=[],
                     _schedule_corrections=[{'private': 'must-not-leak'}])
            if phase == 'COMPLETED': t.update(state='ARCHIVE_PENDING', result={'complete': True})
        if store is None:
            w.state.mutate(tid, update)
            with w.state.store.lock, w.state.store.db as db:
                db.execute("UPDATE task_file_archive SET staged=1 WHERE task_id=? AND phase='inputs'", (tid,))
                if phase == 'COMPLETED':
                    db.execute("UPDATE task_file_archive SET staged=1 WHERE task_id=? AND phase='output'", (tid,))
        else:
            doc = store.rows[tid]
            update(doc['payload']['task'])
            doc['payload']['archive'] = {
                'inputs': {'state': 'VERIFIED', 'local_ref': 'source', 'error': None, 'files': []},
                'output': {'state': 'VERIFIED' if phase == 'COMPLETED' else 'NOT_STAGED',
                           'local_ref': None, 'error': None, 'files': []}}
        detail_response = c.get(PREFIX + '/tasks/' + tid)
        list_response = c.get(PREFIX + '/tasks', params={'brand_id': row['brand_id'], 'application_id': a.APP})
        assert detail_response.status_code == list_response.status_code == 200
        detail = detail_response.json()
        listing = list_response.json()
        assert listing['next_cursor'] is None and len(listing['items']) == 1
        item = listing['items'][0]
        assert detail['state'] == item['state'] == phase
        assert item['file_archive'] == detail['file_archive']
        assert item['file_archive']['inputs']['state'] == 'VERIFIED'
        assert not any(k.startswith('_') for k in item)
        assert 'must-not-leak' not in list_response.text
