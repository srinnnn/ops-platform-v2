"""⑤：原Worker/实际临时RPC/专用Chrome，合成商家材料与独立签名器。"""
from contextlib import ExitStack, contextmanager
import io
import json
from pathlib import Path
import struct
import sys
from importlib.metadata import version

import httpx
import pytest

from p4.collector_stop_receipts import CollectorStopControl, SCOPES
from p4.integration import three_brand_http as fixture
from p4.integration.test_three_brand_http import real_core
from p4.integration.test_bape_worker_http import approve_only
from p4.native_host import DeviceCollectorProxy, serve
from p4.pilot_worker import BrandCollectorWorker, run_brand_assignment
from p4.stop_proof import StopProofVerifier, TrustedSigner


@contextmanager
def isolated_core(tmp_path):
    try:
        with real_core(tmp_path) as manifest:
            yield manifest
    finally:
        # The live harness needs synthetic credentials. Retained evidence must
        # contain only public fixture facts after the server has exited.
        path = tmp_path / 'core-manifest.json'
        if path.exists():
            value = json.loads(path.read_text(encoding='utf-8'))
            for key in ('sessions', 'workload_bearer', 'stop_token'):
                value.pop(key, None)
            for pilot in value.get('pilots', []):
                pilot.pop('workspace_bearer', None)
            value['synthetic_credentials'] = 'REDACTED_AFTER_SHUTDOWN'
            path.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding='utf-8')


@pytest.mark.parametrize('tool', ['rapido', 'columbia'])
def test_collector_worker_real_http_rpc_chrome_close_and_trusted_completion(tmp_path, monkeypatch, tool):
    monkeypatch.setenv('P4_HTTP_FIXTURE_SCOPE', tool)
    workspace = Path(__file__).resolve().parents[3]
    import importlib.metadata
    locked = Path(importlib.metadata.distribution('playwright').locate_file('')).resolve()
    if not locked.is_dir():
        pytest.fail('NOT_RUN_EXISTING_LOCKED_PLAYWRIGHT_RUNTIME_REQUIRED')
    loaded = sys.modules.get('playwright')
    if loaded is not None and not Path(loaded.__file__).is_relative_to(locked):
        pytest.fail('NOT_RUN_FRESH_PYTEST_PROCESS_REQUIRED_FOR_LOCKED_PLAYWRIGHT')
    monkeypatch.syspath_prepend(str(locked))
    import playwright
    assert Path(playwright.__file__).is_relative_to(locked) and version('playwright') == '1.65.3'
    monkeypatch.syspath_prepend(str(workspace / 'employee-agent'))
    from browser_control import BrowserControl
    browser = BrowserControl(tmp_path / 'synthetic-browser')
    if not browser.chrome.is_file():
        pytest.fail('EXISTING_LOCAL_CHROME_REQUIRED')
    factory = fixture.create_pilot_app
    application = 'p4-' + tool + '-review'
    brand, store, _ = SCOPES[application]
    signer = ((brand, application, store), 'synthetic-' + tool, b'q' * 32)
    verifier = StopProofVerifier({signer[1]: TrustedSigner(signer[0], signer[2])})
    monkeypatch.setattr(fixture, 'create_pilot_app', lambda *a, **kw: factory(*a, **kw, stop_proof_verifier=verifier))
    trace, calls = [], []
    channel = tmp_path / 'collector.json'
    def close_browser():
        browser.close(); trace.append('chrome-closed')
        return browser.context is browser.playwright is None
    control = CollectorStopControl(tmp_path / 'receipts', signer, close_browser, lambda: None, channel)
    def stopped(tid, eid, facts):
        control.rpc_stopped(tid, eid, facts); trace.append('rpc-stopped')
    with isolated_core(tmp_path) as manifest, ExitStack() as stack:
        pilot = manifest['pilots'][0]
        origin, _ = stack.enter_context(fixture.functions_server(manifest))
        employee = stack.enter_context(fixture.session_client(origin, manifest['sessions']['user']))
        core = stack.enter_context(fixture.session_client(manifest['core_url'], manifest['sessions']['user']))
        standard, raw, expected = fixture.materials(tool)
        if tool == 'rapido':
            body = {key: pilot[key] for key in ('brand_id', 'application_id', 'shop_id')}; body['standard'] = standard
            response = employee.post(fixture.PREFIX + '/rapido/tasks', json=body, headers={'Idempotency-Key': 'stop-http'})
        else:
            response = employee.post(fixture.PREFIX + '/columbia/tasks', json=standard,
                                     params={key: pilot[key] for key in ('brand_id', 'shop_id')}, headers={'Idempotency-Key': 'stop-http'})
        task = fixture.json_result(response, (201,))
        fixture.json_result(employee.post(fixture.PREFIX + '/' + tool + '/tasks/' + task['task_id'] + '/dispatch'))
        task = fixture.json_result(employee.get(fixture.PREFIX + '/tasks/' + task['task_id']))
        grant = approve_only(core, manifest, pilot, task)
        def observe(request):
            calls.append(request.url.path)
            if request.url.path.endswith('/stop-proof'):
                assert trace[-1] == 'chrome-closed'
                trace.append('proof-posted')
        device = stack.enter_context(httpx.Client(base_url=manifest['core_url'] + '/api/core/v1/automation/', trust_env=False,
                                                  headers={'Authorization': 'Bearer ' + grant['device_bearer']}, event_hooks={'request': [observe]}))
        remote = stack.enter_context(httpx.Client(base_url=origin, trust_env=False, timeout=60,
            headers={'Authorization': 'Bearer ' + grant['device_bearer'], 'X-P4-Resource-Id': grant['resource_id'],
                     'X-P4-Resource-Generation': str(grant['resource_generation'])}, event_hooks={'request': [observe]}))
        def launch(url):
            browser.start().new_page().goto('about:blank'); trace.append('chrome-started')
            proxy = DeviceCollectorProxy(channel, tool)
            def rpc(message):
                data = json.dumps(message).encode(); output = io.BytesIO()
                serve(proxy, io.BytesIO(struct.pack('<I', len(data)) + data), output)
                reply = json.loads(output.getvalue()[4:]); assert reply['ok']
                return reply['result']
            context = rpc({'op': 'collector_context', 'task_id': task['task_id']})
            rpc({'op': 'collector_capture', 'task_id': task['task_id'], 'packet': {
                'task_id': task['task_id'], 'standard_sha256': context['standard_sha256'],
                'operation': context['operation'], 'collection_complete': True, **raw}})
            rpc({'op': 'collector_finish', 'task_id': task['task_id']})
            return True
        def runner(remote, local, assignment, *, verify_lease):
            return run_brand_assignment(remote, assignment, tool=tool, verify_lease=verify_lease, channel=channel,
                launch_url='chrome-extension://' + 'a' * 32 + '/collector.html', launch=launch, wait=lambda _: None,
                on_quiesced=stopped)
        journal = tmp_path / 'worker.json'
        def worker(controller, action):
            return BrandCollectorWorker(device, remote, None, grant['resource_id'], grant['resource_generation'], journal,
                scope=(brand, application), task_id=task['task_id'], runner=action, online=lambda _: True, collector_control=controller)
        original_post = remote.post
        unknown = [tool == 'rapido']
        def post(*args, **kwargs):
            reply = original_post(*args, **kwargs)
            if str(args[0]).endswith('/stop-proof') and unknown[0]:
                unknown[0] = False
                raise httpx.ReadTimeout('synthetic loss AFTER actual HTTP commitment')
            return reply
        monkeypatch.setattr(remote, 'post', post)
        try:
            current = worker(control, runner)
            if tool == 'rapido':
                with pytest.raises(httpx.ReadTimeout): current.step()
                assert journal.exists() and browser.context is None
                restarted = CollectorStopControl(tmp_path / 'receipts', signer, close_browser, lambda: None, channel)
                current = worker(restarted, lambda *a, **kw: pytest.fail('restart must not collect again'))
            assert current.step() is True
        finally:
            browser.close()
        assert not journal.exists() and not channel.exists()
        assert trace.index('rpc-stopped') < trace.index('chrome-closed') < trace.index('proof-posted')
        assert trace.count('chrome-started') == 1 and sum(path.endswith('/claims') for path in calls) == 1
        closure = json.loads((tmp_path / ('closure-' + task['execution_id'] + '.json')).read_bytes())
        assert closure['closure_state'] == 'RECEIVED'
        final = fixture.json_result(employee.get(fixture.PREFIX + '/tasks/' + task['task_id']))
        assert final['review_outcome'] == expected and final['file_archive']['state'] == 'VERIFIED'
        (tmp_path / 'collector-stop-http-evidence.json').write_text(json.dumps({
            'scope': 'SYNTHETIC_NODE_5_COLLECTOR_STOP', 'tool': tool, 'task_id': task['task_id'],
            'execution_id': task['execution_id'], 'closure_state': 'RECEIVED', 'trace': trace,
            'worker_executed': True, 'core_functions': 'REAL_HTTP', 'rpc': 'REAL_LOOPBACK',
            'chrome': 'REAL_SEPARATE_TEST_PROFILE_CLOSED', 'merchant_access': 'NOT_RUN',
            'signer': 'SYNTHETIC', 'installed_binary_executed': False,
            'same_journal_unknown_retry': tool == 'rapido'}, indent=2), encoding='utf-8')
