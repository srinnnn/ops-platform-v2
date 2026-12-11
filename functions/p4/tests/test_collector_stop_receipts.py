"""Synthetic collector signers and isolated shutdown facts; no company secrets."""
from datetime import datetime, timezone, timedelta
from pathlib import Path
from base64 import urlsafe_b64encode
import json

import pytest

from p4.collector_stop_receipts import CollectorStopControl, SCOPES, configured_signer, configured_tool_signer, collector_run_id
from p4.stop_proof import StopProofVerifier, TrustedSigner
from p4 import portable_review
from p4 import collector_stop_receipts
from p4.tests.test_brand_review import setup


def values(tmp_path):
    application = 'p4-rapido-review'
    brand, store, _ = SCOPES[application]
    signer = ((brand, application, store), 'synthetic-collector', b'z' * 32)
    output = {'file_id': 'synthetic-file', 'sha256': 'b' * 64, 'size': 20}
    context = {'task_id': 'task-1', 'execution_id': 'execution-1', 'brand_id': brand, 'application_id': application,
               'store_id': store, 'resource_id': 'resource-1', 'resource_generation': 1, 'lease_id': 'lease-1',
               'fencing_token': 1, 'input_sha256': 'a' * 64,
               'local_run_id': collector_run_id('task-1', 'c' * 64, output)}
    events = []
    control = CollectorStopControl(tmp_path, signer, lambda: events.append('close') or True, lambda: None, tmp_path / 'channel.json')
    return control, signer, output, context, events


def test_zero_operations_then_browser_close_before_signature_and_same_proof_restart(tmp_path):
    control, signer, output, context, events = values(tmp_path)
    with pytest.raises(ValueError, match='RECONCILIATION'):
        control.proof(context, output, 'c' * 64)
    assert not events
    control.rpc_stopped('task-1', 'execution-1', {'closed': True, 'active_operations': 0})
    proof = control.proof(context, output, 'c' * 64)
    assert events == ['close']
    verifier = StopProofVerifier({signer[1]: TrustedSigner(signer[0], signer[2])})
    assert verifier.verify(proof, context, dispatched_at=(datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat())
    restarted, _, _, _, later = values(tmp_path)
    assert restarted.proof(context, output, 'c' * 64) == proof and later == ['close']
    with pytest.raises(ValueError, match='BINDING'):
        restarted.proof({**context, 'fencing_token': 2}, output, 'c' * 64)
    current = {**output, 'sha256': 'd' * 64}
    with pytest.raises(ValueError, match='BINDING'):
        restarted.proof(context, current, 'c' * 64)


def test_failed_chrome_or_live_rpc_never_signs(tmp_path):
    control, _, output, context, _ = values(tmp_path)
    control.rpc_stopped('task-1', 'execution-1', {'closed': True, 'active_operations': 0})
    control.close_browser = lambda: False
    with pytest.raises(ValueError, match='BROWSER_STOP_UNCONFIRMED'):
        control.proof(context, output, 'c' * 64)
    assert not list(tmp_path.glob('collector-stop-*.json'))
    control.channel.write_text('synthetic active channel')
    with pytest.raises(ValueError, match='RPC_STOP_UNCONFIRMED'):
        control.proof(context, output, 'c' * 64)


def test_oversized_grant_rejects_before_dpapi_and_never_writes_oversized_cache(tmp_path):
    control, _, _, context, events = values(tmp_path)
    scope = {key: context[key] for key in ('brand_id', 'application_id', 'task_id')}
    control.crypt = lambda *a, **kw: pytest.fail('oversized grant must not reach DPAPI')
    assert control.load_grant(scope, 'https://synthetic.invalid') is None
    control.grant_path.write_bytes(b'x' * (64 * 1024 + 1))
    with pytest.raises(ValueError, match='COLLECTOR_GRANT_RECONCILIATION_REQUIRED'):
        control.load_grant(scope, 'https://synthetic.invalid')
    control.grant_path.unlink()
    with pytest.raises(ValueError, match='COLLECTOR_GRANT_RECONCILIATION_REQUIRED'):
        control.save_grant(scope, 'https://synthetic.invalid', {'synthetic': 'x' * (64 * 1024 + 1)})
    assert not control.grant_path.exists() and not events
    # An unexpectedly expanded encrypted result also cannot reach disk.
    control.crypt = lambda *a, **kw: b'x' * (64 * 1024 + 1)
    with pytest.raises(ValueError, match='COLLECTOR_GRANT_RECONCILIATION_REQUIRED'):
        control.save_grant(scope, 'https://synthetic.invalid', {'synthetic': 'small'})
    assert not control.grant_path.exists()


def test_oversized_proof_rejects_before_json_or_browser_close_and_caps_writes(tmp_path, monkeypatch):
    control, _, output, context, events = values(tmp_path)
    path = tmp_path / 'collector-stop-task-1-execution-1.json'
    path.write_bytes(b'x' * (8 * 1024 + 1))
    with monkeypatch.context() as scoped:
        scoped.setattr(collector_stop_receipts, 'strict_json', lambda *a: pytest.fail('must cap before JSON'))
        with pytest.raises(ValueError, match='COLLECTOR_STOP_RECONCILIATION_REQUIRED'):
            control.proof(context, output, 'c' * 64)
    assert not events
    path.unlink()
    control.rpc_stopped('task-1', 'execution-1', {'closed': True, 'active_operations': 0})
    with pytest.raises(ValueError, match='COLLECTOR_STOP_RECONCILIATION_REQUIRED'):
        control.proof({**context, 'resource_id': 'x' * (8 * 1024 + 1)}, output, 'c' * 64)
    assert not path.exists() and not events


def test_signer_requires_matching_brand_private_key_reference(tmp_path):
    control, signer, _, context, _ = values(tmp_path)
    key = tmp_path / 'collector-stop-signers' / 'rapido' / 'synthetic.key'
    key.parent.mkdir(parents=True); key.write_bytes(urlsafe_b64encode(signer[2]).rstrip(b'='))
    record = {key: context[key] for key in ('brand_id', 'application_id', 'store_id')}
    record.update(key_id=signer[1], key_file=str(key))
    assert configured_signer(json.dumps(record), tmp_path, context['application_id'], lambda: None) == signer
    for change in ({'key_file': str(tmp_path / 'af-hco.key')}, {'store_id': 'another-shop'}):
        with pytest.raises(ValueError, match='CONFIGURATION_REQUIRED'):
            configured_signer(json.dumps({**record, **change}), tmp_path, context['application_id'], lambda: None)


def test_same_client_selects_exact_tool_reference_without_reading_other_key(tmp_path, monkeypatch):
    records = {}
    for index, (application, (brand, store, tool)) in enumerate(SCOPES.items(), 1):
        folder = tmp_path / 'collector-stop-signers' / tool; folder.mkdir(parents=True)
        key = folder / 'synthetic.key'; key.write_bytes(urlsafe_b64encode(bytes([index]) * 32).rstrip(b'='))
        record = {'brand_id': brand, 'application_id': application, 'store_id': store,
                  'key_id': 'synthetic-' + tool, 'key_file': str(key)}
        (folder / 'signer.json').write_text(json.dumps(record))
        records[application] = record
        assert configured_tool_signer(tmp_path, application, lambda: None)[0] == (brand, application, store)
    wrong = records['p4-columbia-review']
    (tmp_path / 'collector-stop-signers' / 'rapido' / 'signer.json').write_text(json.dumps(wrong))
    original_open = Path.open
    def opened(path, *args, **kwargs):
        if path == Path(wrong['key_file']):
            pytest.fail('must not read another brand key')
        return original_open(path, *args, **kwargs)
    monkeypatch.setattr(Path, 'open', opened)
    with pytest.raises(ValueError, match='CONFIGURATION_REQUIRED'):
        configured_tool_signer(tmp_path, 'p4-rapido-review', lambda: None)


def test_existing_short_grant_restart_skips_approval_and_expiry_never_reapproves(tmp_path, monkeypatch):
    control, _, _, context, _ = values(tmp_path)
    scope = {key: context[key] for key in ('brand_id', 'application_id', 'task_id')}
    # Only synthetic test bytes use this fake protector; production passes the
    # existing current-user Windows DPAPI primitive from employee-agent.
    control.crypt = lambda value, decrypt=False: value[4:] if decrypt else b'TEST' + value
    portal = 'https://gateway.invalid'
    grant = {**scope, 'resource_id': 'resource-1', 'resource_generation': 1, 'device_bearer': 'synthetic-' + 'x' * 40,
             'expires_at': (datetime.now(timezone.utc) + timedelta(minutes=20)).isoformat()}
    control.save_grant(scope, portal, grant)
    monkeypatch.setattr(portable_review, 'await_approval', lambda *a: pytest.fail('must not reapprove'))
    calls = []
    options = dict(collector_channel=control.channel, collector_launch_url='chrome-extension://' + 'a' * 32 + '/collector.html',
                   collector_control=control, browser_open=lambda *a: pytest.fail('must not launch approval Chrome'),
                   run=lambda *a, **kw: calls.append(kw))
    portable_review.start_portable_review(scope, portal, tmp_path, None, '', None, **options)
    assert len(calls) == 1 and calls[0]['config']['P4_DEVICE_BEARER'] == grant['device_bearer']
    assert control.grant_path.exists()
    saved = {'scope': scope, 'portal': portal, 'grant': {**grant, 'expires_at': '2020-01-01T00:00:00Z'}}
    control.grant_path.write_bytes(b'TEST' + json.dumps(saved).encode())
    with pytest.raises(ValueError, match='INVALID_P4_GRANT_EXPIRY'):
        portable_review.start_portable_review(scope, portal, tmp_path, None, '', None, **options)
    assert len(calls) == 1
    control.completed()
    assert not control.grant_path.exists()


def test_portable_main_uses_current_owned_browser_callback_after_early_scope_import(tmp_path, monkeypatch):
    import sys
    control, _, _, context, _ = values(tmp_path)
    scope = {key: context[key] for key in ('brand_id', 'application_id', 'task_id')}
    from urllib.parse import urlencode
    link = 'ops-p4-review://start?' + urlencode(scope)
    opened = lambda *args, **kwargs: True
    calls = []
    monkeypatch.setattr(portable_review.webbrowser, 'open', opened)
    monkeypatch.setattr(portable_review, 'start_portable_review', lambda *a, **kw: calls.append(kw))
    monkeypatch.setattr(portable_review.signal, 'signal', lambda *a: None)
    monkeypatch.setattr(sys, 'argv', ['portable', '--portal-origin', 'https://synthetic.invalid', '--root', str(tmp_path), link])
    portable_review.main(collector_control=control)
    assert calls[0]['browser_open'] is opened and calls[0]['collector_control'] is control


def test_coupon_revision_changes_reject_old_proof_and_bind_distinct_archive_hash(setup, monkeypatch):
    from p4.tests.test_rapido_coupon_archive import capture
    from p4.tests.test_brand_review import WRITE
    from p4.platform import digest
    from p4.stop_proof import canonical
    from fastapi import HTTPException
    import hmac
    app, client, files, _ = setup
    path, initial, body = capture(client)
    first = client.post(path + '/coupon-reviews', headers=WRITE, json=body).json()
    workspace = app.state.pilot
    lease = {'resource_id': 'resource', 'resource_generation': 1, 'lease_id': 'lease', 'fencing_token': 1}
    def dispatched(task):
        task.update(execution_id='execution', dispatch_issued_at=(datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat())
    workspace.state.mutate(initial['task_id'], dispatched)
    scope = ('rapido', 'p4-rapido-review', 'rapido-shop')
    key = b's' * 32
    workspace.stop_proof_verifier = StopProofVerifier({'synthetic': TrustedSigner(scope, key)})
    def signed(current):
        output = current['file_archive']['output']['files'][0]
        payload = {**lease, 'task_id': current['task_id'], 'execution_id': 'execution', 'brand_id': scope[0],
                   'application_id': scope[1], 'store_id': scope[2], 'input_sha256': current['standard_sha256'],
                   'local_run_id': collector_run_id(current['task_id'], digest(current['result']), output),
                   'version': 'P4_STOP_V1', 'key_id': 'synthetic', 'active_operations': 0, 'control_channel': 'CLOSED',
                   'stopped_at': datetime.now(timezone.utc).isoformat()}
        return {'payload': payload, 'signature': hmac.digest(key, canonical(payload), 'sha256').hex()}
    old = signed(first)
    second = client.post(path + '/coupon-reviews', headers=WRITE, json={**body, 'expected_revision': 1,
        'reviews': [{'coupon_id': 'C1', 'status': 'problem', 'note': 'new revision'}]}).json()
    monkeypatch.setattr(workspace, 'leased_with_receipt', lambda *a:(workspace.state.get(initial['task_id']), lease))
    acknowledgements = []
    def certify(scope, fact):
        acknowledgements.append(fact)
        return {'task_id': initial['task_id'], 'execution_id': 'execution', 'proof_sha256': fact['proof_sha256']}
    monkeypatch.setattr(files, 'certify_review_stop', certify, raising=False)
    with pytest.raises(HTTPException) as error:
        workspace.certify_stop(None, initial['task_id'], old)
    assert error.value.status_code == 422 and not acknowledgements
    fresh = signed(second)
    assert workspace.certify_stop(None, initial['task_id'], fresh)['state'] == 'RECORDED'
    fact = acknowledgements[0]
    assert fact['result_sha256'] == digest(second['result'])
    assert fact['output_sha256'] == second['file_archive']['output']['files'][0]['sha256']
    assert fact['result_sha256'] != fact['output_sha256']
    assert len(second['file_archive']['coupon_history']) == 2
