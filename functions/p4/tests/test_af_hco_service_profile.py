"""T1: real CLI/factory/routes with synthetic enrollment, no company connections."""
import base64
from contextlib import ExitStack
import copy
import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from p4 import cli
from p4.pilot import create_pilot_app, AF_HCO_PROFILE_SCOPES, PREFIX
from p4.stop_proof import StopProofVerifier, TrustedSigner

APP = 'p4-anf-hco-review'


def scope(brand):
    bid, shop = AF_HCO_PROFILE_SCOPES[brand]
    return dict(brand=brand, brand_id=bid, shop_id=shop, application_id=APP,
                tool='anf', workspace_secret_env=f'OPS_P4_{brand}_WORKSPACE_SECRET')


def verifier(rows):
    return StopProofVerifier({str(i): TrustedSigner(
        (r['brand_id'], APP, r['shop_id']), bytes([i + 50]) * 32)
        for i, r in enumerate(rows)})


class Authority:
    def employee(self, request, brand, app, action):
        if request.headers.get('X-Test-Owner') != 'synthetic-employee':
            raise HTTPException(401, 'UNAUTHENTICATED')
        return 'synthetic-employee'


def body(row):
    return {**{k: row[k] for k in ('brand_id', 'application_id', 'shop_id', 'tool')},
            'operation': 'activity_review', 'standard_sha256': 'a' * 64,
            'parameters': {'activity_id': 'P123', 'sheets': ['current'], 'filters': [],
                           'product_source': 'DATA_QUERY'}}


@pytest.fixture
def client(tmp_path):
    rows = [scope('ANF'), scope('HCO')]
    app = create_pilot_app(tmp_path, Authority(), rows, stop_proof_verifier=verifier(rows),
                           af_hco_review_only=True)
    with TestClient(app, headers={'X-Test-Owner': 'synthetic-employee'}) as c:
        yield c, app.state.pilot


@pytest.mark.parametrize('brand', ['ANF', 'HCO'])
def test_new_tasks_have_server_contract_and_are_readable(client, brand):
    c, w = client
    response = c.post(PREFIX + '/tasks', json=body(scope(brand)), headers={'Idempotency-Key': brand})
    assert response.status_code == 201, response.text
    task = response.json()
    assert task['execution_contract'] == 'af-hco-review-v1'
    assert c.get(PREFIX + '/tasks/' + task['task_id']).json()['task_id'] == task['task_id']
    found = c.get(PREFIX + '/anf/task-preparations', params={
        **{k: scope(brand)[k] for k in ('brand_id', 'application_id', 'shop_id')},
        'idempotency_key': brand})
    assert found.status_code == 200 and found.json()['status'] == 'FOUND'


@pytest.mark.parametrize('mutation', [{}, {'execution_contract': 'wrong'},
    {'execution_contract': 'af-hco-review-v1', 'operation': 'anf_activity_list'},
    {'execution_contract': 'af-hco-review-v1', 'shop_id': 'wrong-shop'},
    {'execution_contract': 'af-hco-review-v1', 'brand': 'BAPE'},
    {'execution_contract': 'af-hco-review-v1', 'application_id': 'wrong-app'}])
def test_stored_old_or_forged_contract_rejected_at_all_task_boundaries(client, mutation):
    c, w = client
    fields = {**body(scope('ANF')), 'brand': 'ANF', 'pilot': 1, **mutation}
    task = w.state.create('synthetic-employee', 'old', fields)
    tid = task['task_id']
    calls = [('GET', '', None), ('POST', '/dispatch', None), ('PUT', '/original', b'old'),
             ('GET', '/input', None), ('GET', '/input/content', None),
             ('POST', '/schedule', {'due_at': '2035-01-01T00:00:00Z'}),
             ('POST', '/results', {'result_id': 'result', 'details': {}}),
             ('POST', '/progress', {'revision': 1, 'status': 'RUNNING'}),
             ('PUT', '/archive/output', b'output'), ('POST', '/archive/retry', None),
             ('GET', '/anf-review-result?authorization_id=grant', None),
             ('GET', '/anf-review-logs?authorization_id=grant', None)]
    before = copy.deepcopy(w.state.get(tid))
    for method, suffix, data in calls:
        kw = {'headers': {'X-P4-Anf-Protocol': 'AF_HCO_REVIEW_V1', 'X-P4-Filename': 'test.xlsx'}}
        if isinstance(data, dict): kw['json'] = data
        elif data is not None: kw['content'] = data
        response = c.request(method, PREFIX + '/tasks/' + tid + suffix, **kw)
        assert response.status_code >= 400, (method, suffix, response.text)
        assert w.state.get(tid) == before
    result = c.get(PREFIX + '/tasks', params={'brand_id': scope('ANF')['brand_id'], 'application_id': APP})
    assert result.status_code == 200 and result.json()['items'] == []


def test_other_scope_and_legacy_activity_creation_are_not_exposed(client):
    c, w = client
    for delta in ({'brand_id': 'other'}, {'application_id': 'other'}, {'shop_id': 'other'},
                  {'tool': 'bape'}, {'operation': 'anf_activity_list'}):
        response = c.post(PREFIX + '/tasks', json={**body(scope('ANF')), **delta},
                          headers={'Idempotency-Key': 'wrong'})
        assert response.status_code in (404, 422)
    assert c.post(PREFIX + '/anf/activity-list-tasks', json={}).status_code == 404
    assert c.get(PREFIX + '/device', params={
        'brand_id': scope('ANF')['brand_id'], 'application_id': APP,
        'task_type': 'anf_activity_list'}).status_code == 404
    assert c.get('/api/p4/v2/tasks').status_code == 404
    assert c.get('/p1/health').status_code == 404
    assert c.get('/api/p3/v1/health').status_code == 404


@pytest.mark.parametrize('method,path', [
    ('GET', '/bape/price-verifications/inspection'),
    ('GET', '/bape/price-verifications/old-task'),
    ('POST', '/bape/price-verifications/inspection'),
    ('POST', '/bape/price-verifications'),
    ('POST', '/rapido/tasks'),
    ('POST', '/columbia/tasks'),
])
def test_dedicated_profile_has_no_legacy_bape_facade(client, monkeypatch, method, path):
    c, workspace = client
    def forbidden(*args, **kwargs):
        raise AssertionError('LEGACY_BAPE_ROUTE_REACHED_STORAGE_OR_AUTHORITY')
    monkeypatch.setattr(workspace.state, 'get', forbidden)
    monkeypatch.setattr(workspace.authority, 'employee', forbidden)
    assert c.request(method, PREFIX + path).status_code == 404


@pytest.mark.parametrize('brands', [('ANF',), ('HCO',), ('ANF', 'HCO')])
def test_factory_requires_proof_for_every_enrolled_brand(tmp_path, brands):
    rows = [scope(b) for b in brands]
    for covered in ([], rows[:-1]):
        with pytest.raises(ValueError, match='P4_PORTABLE_PROOF_NOT_READY'):
            create_pilot_app(tmp_path, Authority(), rows, stop_proof_verifier=verifier(covered),
                             af_hco_review_only=True)
    app = create_pilot_app(tmp_path, Authority(), rows, stop_proof_verifier=verifier(rows),
                           af_hco_review_only=True)
    app.state.pilot.state.close()


def secret(i):
    return base64.urlsafe_b64encode(bytes([i]) * 32).decode().rstrip('=')


def configure(monkeypatch, brands):
    import uvicorn
    rows = [scope(b) for b in brands]
    trust = []
    for i, row in enumerate(rows, 2):
        monkeypatch.setenv(row['workspace_secret_env'], secret(i))
        name = f"OPS_P4_{row['brand']}_STOP_PROOF_SECRET"
        monkeypatch.setenv(name, secret(i + 10))
        trust.append(dict(key_id='synthetic-' + row['brand'], secret_env=name,
                          brand_id=row['brand_id'], application_id=APP, store_id=row['shop_id']))
    cfg = dict(public_origin='https://portal.invalid', biore_archive_core_origin='https://core.invalid',
               review_pilots=rows)
    monkeypatch.setenv('OPS_AF_HCO_REVIEW_CONFIG_JSON', json.dumps(cfg))
    monkeypatch.setenv('OPS_P4_STOP_PROOF_TRUST_JSON', json.dumps(trust))
    monkeypatch.delenv('OPS_P4_REQUIRE_PORTABLE_PROOF', raising=False)
    monkeypatch.setenv('ENV_ORIGIN', 'sit')
    monkeypatch.setattr('sys.argv', ['p4', '--container', '--af-hco-review-from-env'])
    service = SimpleNamespace(http=object(), workload_bearer=lambda: secret(1), close=lambda: None)
    monkeypatch.setattr(cli, 'configured_service_transport', lambda cfg: service)
    launched = []
    monkeypatch.setattr(uvicorn, 'run', lambda app, **kwargs: launched.append(app))
    return cfg, trust, launched


@pytest.mark.parametrize('brands', [('ANF',), ('HCO',), ('ANF', 'HCO')])
def test_real_cli_factory_has_only_selected_brand_proof_and_no_legacy_apps(monkeypatch, brands):
    cfg, trust, launched = configure(monkeypatch, brands)
    cli.main()
    assert len(launched) == 1
    with TestClient(launched[0]) as c:
        assert c.get('/api/health').json()['portable_stop_proof'] == {b.lower(): True for b in brands}
        assert c.get('/api/p4/v2/tasks').status_code == 404
        assert c.get('/api/p3/v1/health').status_code == 404
        assert c.get('/p1/health').status_code == 404


@pytest.mark.parametrize('failure', ['missing-proof', 'second-proof', 'off', 'other-brand',
                                    'wrong-brand-id', 'wrong-app', 'wrong-shop', 'daily'])
def test_real_cli_refuses_incomplete_proof_and_other_profiles(monkeypatch, failure):
    cfg, trust, launched = configure(monkeypatch, ('ANF', 'HCO'))
    if failure == 'missing-proof': monkeypatch.delenv('OPS_P4_STOP_PROOF_TRUST_JSON')
    elif failure == 'second-proof': monkeypatch.setenv('OPS_P4_STOP_PROOF_TRUST_JSON', json.dumps(trust[:1]))
    elif failure == 'off': monkeypatch.setenv('OPS_P4_REQUIRE_PORTABLE_PROOF', '0')
    elif failure == 'other-brand': cfg['review_pilots'][0]['brand'] = 'BAPE'
    elif failure == 'wrong-brand-id': cfg['review_pilots'][0]['brand_id'] = 'fake'
    elif failure == 'wrong-app': cfg['review_pilots'][0]['application_id'] = 'other'
    elif failure == 'wrong-shop': cfg['review_pilots'][0]['shop_id'] = 'other'
    elif failure == 'daily': cfg['daily_report'] = {}
    monkeypatch.setenv('OPS_AF_HCO_REVIEW_CONFIG_JSON', json.dumps(cfg))
    with pytest.raises(ValueError): cli.main()
    assert launched == []


def test_original_factory_still_reads_original_contract(tmp_path):
    row = scope('ANF')
    app = create_pilot_app(tmp_path, Authority(), [row])
    task = app.state.pilot.state.create('synthetic-employee', 'legacy',
                                       {**body(row), 'brand': 'ANF', 'pilot': 1})
    with TestClient(app, headers={'X-Test-Owner': 'synthetic-employee'}) as c:
        assert c.get(PREFIX + '/tasks/' + task['task_id']).status_code == 200


def test_original_first_profile_proof_rule_is_unchanged(monkeypatch, tmp_path):
    """Synthetic config replaces only the missing fixture, not product behavior."""
    import uvicorn
    base = tmp_path / 'synthetic-base.json'
    base.write_text(json.dumps(dict(mode='biore_web', public_origin='https://portal.invalid',
                                   biore_archive_core_origin='https://core.invalid')))
    monkeypatch.setattr(cli, 'Path', lambda _: base)
    monkeypatch.setattr('sys.argv', ['p4', '--container', '--first-pilots-from-env'])
    monkeypatch.setenv('ENV_ORIGIN', 'sit')
    monkeypatch.setenv('OPS_P4_REQUIRE_PORTABLE_PROOF', '1')
    monkeypatch.setenv('OPS_P4_BIORE_WORKSPACE_SECRET', secret(9))
    rows = [scope('ANF')]
    service = SimpleNamespace(http=object(), workload_bearer=lambda: secret(1), close=lambda: None)
    monkeypatch.setattr(cli, 'configured_service_transport', lambda _: service)
    launched = []
    monkeypatch.setattr(uvicorn, 'run', lambda app, **kwargs: launched.append(app))
    trust = []
    def set_rows():
        monkeypatch.setenv('OPS_FIRST_PILOTS_CONFIG_JSON', json.dumps({'review_pilots': rows}))
        for i, row in enumerate(rows, 2):
            monkeypatch.setenv(row['workspace_secret_env'], secret(i))
            env = f"OPS_P4_{row['brand']}_STOP_PROOF_SECRET"
            monkeypatch.setenv(env, secret(i + 10))
            trust.append(dict(key_id='synthetic-' + row['brand'], secret_env=env,
                              brand_id=row['brand_id'], application_id=row['application_id'],
                              store_id=row['shop_id']))
        monkeypatch.setenv('OPS_P4_STOP_PROOF_TRUST_JSON', json.dumps(trust))
    set_rows()
    with pytest.raises(SystemExit): cli.main()
    assert launched == []  # Original profile still needs BAPE as well as ANF.
    rows.append(dict(tool='bape', brand='BAPE', brand_id='synthetic-bape', shop_id='bape-shop',
                     application_id='p4-bape-price-verification',
                     workspace_secret_env='OPS_P4_BAPE_WORKSPACE_SECRET'))
    trust.clear()
    set_rows()
    import functions_listener
    monkeypatch.setenv('OPS_FUNCTIONS_P3_PREVIEW', '0')
    monkeypatch.setenv('OPS_FUNCTIONS_UNIFIED', '0')
    wrapped = []
    original = functions_listener.compose_listener
    def legacy_wrapper(app):
        wrapped.append(app)
        return original(app)
    monkeypatch.setattr(functions_listener, 'compose_listener', legacy_wrapper)
    functions_listener.main()
    assert len(wrapped) == 1
    assert len(launched) == 1


def test_old_idempotency_key_cannot_upgrade_and_lookup_rejects(client):
    from p4.platform import digest
    c, w = client
    row = scope('ANF')
    old = w.state.create('synthetic-employee', digest([row['brand_id'], APP, row['shop_id'], 'old-key']),
                         {**body(row), 'brand': 'ANF', 'pilot': 1})
    response = c.post(PREFIX + '/tasks', json=body(row), headers={'Idempotency-Key': 'old-key'})
    assert response.status_code == 409
    response = c.get(PREFIX + '/anf/task-preparations', params={
        **{k: row[k] for k in ('brand_id', 'application_id', 'shop_id')},
        'idempotency_key': 'old-key'})
    assert response.status_code == 404
    assert 'execution_contract' not in w.state.get(old['task_id'])


def test_new_listing_filters_before_projection_and_keeps_next_page(client):
    c, w = client
    row = scope('ANF')
    created = c.post(PREFIX + '/tasks', json=body(row), headers={'Idempotency-Key': 'new'}).json()
    for i in range(51):
        w.state.create('synthetic-employee', 'old-' + str(i), {**body(row), 'brand': 'ANF', 'pilot': 1})
    query = dict(brand_id=row['brand_id'], application_id=APP)
    first = c.get(PREFIX + '/tasks', params=query).json()
    assert first['items'] == [] and first['next_cursor'] == 50
    second = c.get(PREFIX + '/tasks', params={**query, 'cursor': first['next_cursor']}).json()
    assert [t['task_id'] for t in second['items']] == [created['task_id']]
    assert second['next_cursor'] is None


def test_container_profile_selects_only_dedicated_cli():
    text = (Path(__file__).parents[2] / 'delivery/p4/container-entrypoint.sh').read_text(encoding='utf-8')
    section = text.split('af-hco-review-shanghai-sit)', 1)[1].split(';;', 1)[0]
    assert '--af-hco-review-from-env' in section and 'ENV_ORIGIN' in section
    assert '--first-pilots-from-env' not in section
    dockerfile = (Path(__file__).parents[2] / 'Dockerfile').read_text(encoding='utf-8')
    dedicated = dockerfile.split('FROM p4-runtime AS af-hco-review', 1)[1].split('FROM ', 1)[0]
    assert 'ENV OPS_P4_CONTAINER_PROFILE=af-hco-review-shanghai-sit' in dedicated
    assert 'ENV_ORIGIN=' not in dedicated
    assert dockerfile.rstrip().endswith('FROM p4-runtime AS p4-only')



def test_prepared_input_image_has_exact_source_and_context_allowlist():
    import re
    root = Path(__file__).parents[2]
    text = (root / 'Dockerfile').read_text(encoding='utf-8')
    copied = re.search(r'^COPY (p4/tools/anf/anf/domain.py .+) /app/p4/tools/anf/anf/$', text, re.M).group(1).split()
    required = {'p4/tools/anf/anf/' + name + '.py' for name in ('domain', 'workbooks', 'prepared_input')}
    assert set(copied) == required and len(copied) == len(required)
    rules = (root / '.dockerignore').read_text(encoding='utf-8').splitlines()
    for path in ('p4/', 'p4/tools/', 'p4/tools/anf/', 'p4/tools/anf/anf/', *sorted(required)):
        assert rules.count('!' + path) == 1
    assert [line for line in rules if line.startswith('!p4/tools/anf/anf/')] == [
        '!p4/tools/anf/anf/', '!p4/tools/anf/anf/domain.py',
        '!p4/tools/anf/anf/workbooks.py', '!p4/tools/anf/anf/prepared_input.py']


def test_prepared_input_imports_from_cropped_actual_image_sources(tmp_path):
    import re
    import shutil
    import subprocess
    import sys
    root = Path(__file__).parents[2]
    text = (root / 'Dockerfile').read_text(encoding='utf-8')
    copied = re.search(r'^COPY (p4/tools/anf/anf/domain.py .+) /app/p4/tools/anf/anf/$', text, re.M).group(1).split()
    for path in copied:
        destination = tmp_path / path
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(root / path, destination)
    script = """import pathlib, sys
root=pathlib.Path(sys.argv[1]).resolve();sys.path.insert(0,str(root))
from p4.tools.anf.anf import prepared_input
assert pathlib.Path(prepared_input.__file__).resolve().is_relative_to(root)
assert callable(prepared_input.prepared_binding) and callable(prepared_input.validate_prepared_input)
print('PREPARED_INPUT_IMPORT_OK')
"""
    result = subprocess.run([sys.executable, '-I', '-B', '-c', script, str(tmp_path)],
                            cwd=tmp_path, capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
    assert result.stdout == 'PREPARED_INPUT_IMPORT_OK\n'
