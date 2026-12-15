"""Owned real loopback HTTP server; remote authority and merchant work synthetic."""
from datetime import datetime, timedelta, timezone
from pathlib import Path
from contextlib import redirect_stderr
import io
import json
from hashlib import sha256
import os
import socket
from tempfile import TemporaryDirectory
from threading import Event, enumerate as threads
from time import monotonic, sleep
from urllib.parse import urlencode, urlsplit
import unittest
from unittest.mock import patch

import httpx

from p4.review_employee import main, run_review_employee


BRANDS = ('e4df136a99874a164cf5910e8f8921c9', 'ac21743329a6a4f80f7be4438c19c5ef')
PORTAL = 'https://fixture.invalid'
TOKEN = 'fixture-local-review-authority'


def link(brand=BRANDS[0], **extra):
    return 'ops-anf-employee://review?' + urlencode(dict(
        brand_id=brand, application_id='p4-anf-hco-review', task_id='fixture-task', **extra))


class Browser:
    closed = []

    def __init__(self, profile):
        self.profile = profile
        profile.mkdir(parents=True, exist_ok=True)
        self.stopping = Event()

    def close(self):
        self.closed.append(str(self.profile))

    def set_brand(self, brand):
        self.brand = brand

    def connect(self):
        from p4.tools.anf.anf.domain import store_for_brand
        return dict(status='CONNECTED', brand=self.brand, store=store_for_brand(self.brand))


class EmployeeRuntimeTests(unittest.TestCase):
    def test_login_wait_heartbeat_interruptions(self):
        from p4.review_employee import _prepare_merchant
        from p4.tools.anf.anf.domain import store_for_brand
        from unittest.mock import Mock
        from datetime import datetime, timedelta, timezone
        ready = {'state': 'READY'}
        timeout = httpx.ReadTimeout('interrupted')
        for brand, name in zip(BRANDS, ('ANF', 'HCO')):
            for steps, error, count in (
                    ([ready, timeout, ready], None, 2),
                    ([ready] + [timeout] * 4, httpx.ReadTimeout, 1),
                    ([ready, {'state':'OFFLINE'}], ValueError, 1),
                    ([ready, httpx.HTTPStatusError('denied', request=None,
                            response=httpx.Response(403))], httpx.HTTPStatusError, 1),
                    ([timeout], httpx.ReadTimeout, 0)):
                with self.subTest(brand=name, error=error, count=count):
                    stop = Mock()
                    stop.is_set.return_value = False
                    post = Mock(side_effect=[
                        httpx.Response(200, request=httpx.Request('POST', PORTAL),
                                       json={'status':'WAITING_FOR_OPERATOR'}),
                        httpx.Response(200, request=httpx.Request('POST', PORTAL),
                                       json={'status':'CONNECTED','brand':name,'store':store_for_brand(name)})])
                    args = ({'brand_id':brand}, PORTAL, PORTAL, TOKEN, stop,
                            {'P4_DEVICE_BEARER':TOKEN,'P4_RESOURCE_ID':'a'*32,'P4_RESOURCE_GENERATION':1},
                            datetime.now(timezone.utc)+timedelta(minutes=1), None, 1)
                    with patch('p4.review_employee.Worker.heartbeat', side_effect=steps), \
                            patch.object(httpx.Client,'post',post):
                        if error:
                            with self.assertRaises(error):
                                _prepare_merchant(*args)
                        else:
                            _prepare_merchant(*args)
                    self.assertEqual(post.call_count, count)

    def test_explicit_login_required_http_response_can_wait_then_continue(self):
        from p4.tools.anf.anf.domain import LoginRequired
        class LoginNeeded(Browser):
            def __init__(self, profile):
                super().__init__(profile); self.connected = False
            def connect(self):
                if not self.connected:
                    self.connected = True
                    raise LoginRequired('synthetic login required')
                return super().connect()
        ran = []
        with TemporaryDirectory() as folder:
            self.execute(Path(folder), browser_factory=LoginNeeded,
                         runner=lambda *args, **kwargs:ran.append(True))
        self.assertEqual(ran,[True])

    def test_shutdown_exception_is_unknown_and_quarantines_profile(self):
        class CloseFails(Browser):
            def close(self): raise RuntimeError('synthetic close body '+TOKEN)
        with TemporaryDirectory() as folder:
            root = Path(folder)
            with self.assertRaisesRegex(ValueError, 'LOCAL_REVIEW_STOP_UNKNOWN'):
                self.execute(root, runner=lambda *args, **kwargs:None, browser_factory=CloseFails)
            self.assertEqual((root/BRANDS[0]/'.review-stop-unknown').read_text(), 'LOCAL_REVIEW_STOP_UNKNOWN\n')
            with self.assertRaisesRegex(ValueError, 'REVIEW_PROFILE_STOP_UNKNOWN'):
                self.execute(root, runner=lambda *args, **kwargs:None)

    def test_merchant_wait_cancel_and_wrong_store_never_start_worker(self):
        stop = Event()
        class Waiting(Browser):
            def connect(self):
                stop.set()
                return {'status':'WAITING_FOR_OPERATOR'}
        class WrongStore(Browser):
            def connect(self):
                return {'status':'CONNECTED', 'brand':'HCO', 'store':'HCO微信小程序旗舰店'}
        for browser, code in ((Waiting,'REVIEW_LOGIN_CANCELLED_OR_EXPIRED'), (WrongStore,'REVIEW_MERCHANT_SCOPE_MISMATCH')):
            stop.clear()
            with self.subTest(code=code), TemporaryDirectory() as folder:
                with self.assertRaisesRegex(ValueError,code):
                    self.execute(Path(folder), browser_factory=browser, stop=stop,
                                 runner=lambda *args, **kwargs:self.fail('merchant not ready'))

    def test_default_worker_waits_for_first_login_then_executes_and_returns_real_local_review(self):
        self._exercise_review(None)

    def test_bound_device_runs_exactly_once_without_portal_after_login(self):
        self._exercise_review("device-proof-" + "z"*30)

    def _exercise_review(self, proof):
        from openpyxl import Workbook
        from p4.platform import digest
        from p4.tools.anf.anf.domain import Activity, SHANGHAI, store_for_brand
        from p4.tools.anf.anf.pioneer import ProductPage
        calls, instances = [], []
        class FirstLoginBrowser(Browser):
            def __init__(self, profile):
                super().__init__(profile)
                self.evidence, self.product_progress, self.stage = [], {}, 'synthetic'
                self.connect_count, self.review_count = 0, 0
                instances.append(self)
            def connect(self):
                self.connect_count += 1
                return {'status': 'WAITING_FOR_OPERATOR'} if self.connect_count == 1 else super().connect()
            def begin(self, *args): pass
            def collect_products(self, aid, progress, source, on_page):
                self.review_count += 1
                at = datetime.now(SHANGHAI)
                on_page(ProductPage(1, 1, ('0001',), source, 'a'*64, 0, at.isoformat(), aid, store_for_brand(self.brand)))
                return Activity(aid, 'synthetic', '生效中', at-timedelta(hours=1), at+timedelta(hours=1),
                                'sale', (store_for_brand(self.brand),)), ['0001']
            def collect_activities(self, *args): return []
            def close_review_control(self): self.close()
        book = Workbook(); book.active.title = 'scope'
        book.active.append(['Brand', 'Price Flag', '商品编号']); book.active.append(['ANF', 'RL', '0001'])
        original = io.BytesIO(); book.save(original); content = original.getvalue()
        task = dict(task_id='fixture-task', execution_id='fixture-execution', tool='anf', brand='ANF',
                    execution_contract='af-hco-review-v1', operation='activity_review',
                    brand_id=BRANDS[0], application_id='p4-anf-hco-review', shop_id='ANF0S01',
                    standard_sha256=sha256(content).hexdigest(), state='RUNNING', stop_proof_required=True,
                    parameters=dict(sheets=['scope'], activity_id='P123'),
                    file_archive={'inputs': {'files': [{'name': 'synthetic.xlsx'}]}})
        assignment = dict(task_id=task['task_id'], execution_id=task['execution_id'], brand_id=BRANDS[0],
                          application_id=task['application_id'], source_application='ops-p4-review',
                          message_type='EXECUTION_ASSIGNMENT', task_type='review', execution_target='EMPLOYEE_AGENT',
                          payload_ref=task['task_id'], lease_id='fixture-lease', fencing_token=7)
        from p4.stop_proof import StopProofVerifier, TrustedSigner
        verifier = StopProofVerifier({"original": TrustedSigner((BRANDS[0], task["application_id"], task["shop_id"]), b"t"*32)})
        private = {}
        def remote(request):
            path = request.url.path; calls.append(path)
            data = json.loads(request.content) if request.content and 'json' in request.headers.get('content-type', '') else {}
            if path.endswith('/redeem'):
                private["proof"] = data["code_verifier"]
                if proof is not None:
                    self.assertEqual(data, {"code_verifier": proof})
                return httpx.Response(200, json={k: task[k] for k in ('brand_id','application_id','task_id')} | dict(
                    resource_id='fixture-resource', resource_generation=1, device_bearer='fixture-'+'x'*40,
                    expires_at=(datetime.now(timezone.utc)+timedelta(minutes=5)).isoformat()))
            if path.endswith('/resources/fixture-resource'): return httpx.Response(200, json={'revision': 1})
            if path.endswith('/heartbeats'): return httpx.Response(200, json={'revision': 2, 'state': 'READY'})
            if path.endswith('/claims'):
                self.assertGreaterEqual(instances[0].connect_count, 2)
                return httpx.Response(200, json={'assignment': assignment})
            if path.endswith('/lease-checks'): return httpx.Response(200, json=data | {'execution_id': task['execution_id'], 'execution_revision': 1})
            if path.endswith('/lease-renewals'): return httpx.Response(200, json={})
            if path.endswith('/events'):
                return httpx.Response(200, json=dict(event_id=data['event_id'], dispatch_state=data['status'],
                    execution_revision=data['event_revision'], lease_current=True, business_validation_required=False,
                    closure_state='RECEIVED' if data['status']=='EXECUTION_COMPLETED' else 'PENDING'))
            if path.endswith('/stop-credential'):
                self.assertEqual(request.content.decode(), private["proof"])
                from p4.web_device_worker import stop_execution_context
                scope = stop_execution_context(assignment, task, "fixture-resource", 1)
                issued = verifier.task_credential(scope)
                private["key"] = issued["key"]
                return httpx.Response(200, json=issued)
            if path.endswith('/input/content'): return httpx.Response(200, content=content)
            if path.endswith('/input'): return httpx.Response(200, json=task)
            if path.endswith('/progress'):
                if 'collection' in data:
                    task['collection'] = data['collection']
                return httpx.Response(200, json=data)
            if path.endswith('/results'):
                task['result'] = data['details']
                task['result_receipt'] = dict(task_id=task['task_id'], execution_id=task['execution_id'],
                                              result_id=data['result_id'], result_sha256=digest(data['details']))
                return httpx.Response(200, json=task['result_receipt'])
            if path.endswith('/archive/output'):
                result = task['result']; task['state'] = 'COMPLETED'
                task['file_archive'].update(state='VERIFIED', output={'state':'VERIFIED','files':[
                    {'file_id':'fixture-output', 'sha256':result['output_sha256'], 'size':result['output_size']}]})
                return httpx.Response(200, json=task['file_archive'])
            if path.endswith('/stop-proof'):
                from p4.web_device_worker import stop_execution_context
                expected = stop_execution_context(assignment, task, "fixture-resource", 1)
                expected["local_run_id"] = task["result_receipt"]["result_id"]
                verifier.verify(data, expected, dispatched_at="2020-01-01T00:00:00Z", allow_task_key=True)
                return httpx.Response(200, json=dict(task_id=task['task_id'], execution_id=task['execution_id'],
                                                    proof_sha256=digest(data), state='RECORDED'))
            self.fail('Unexpected fixture request: '+path)
        transport = httpx.MockTransport(remote)
        original_client = httpx.Client
        def clients(*args, **kwargs):
            if str(kwargs.get('base_url', '')).startswith(PORTAL): kwargs['transport'] = transport
            return original_client(*args, **kwargs)
        with TemporaryDirectory() as folder, patch('p4.pilot_worker.httpx.Client', side_effect=clients), \
                patch('p4.tools.anf.anf.app.configured_signers', return_value={}):
            run_review_employee(link(), portal_origin=PORTAL, root=Path(folder), local_token=TOKEN,
                stop=Event(), browser_factory=FirstLoginBrowser, approved_verifier=proof,
                browser_open=lambda url: self.fail("unexpected portal prompt") if proof else True,
                transport=transport, login_poll_interval=.01)
            self.assertEqual(calls.count('/api/p4/v1/tasks/fixture-task/stop-credential'), 1)
            for path in Path(folder).rglob('*'):
                if path.is_file():
                    for secret in private.values():
                        self.assertNotIn(secret.encode(), path.read_bytes())
            self.assertEqual(instances[0].review_count, 1)
            self.assertEqual(task['result']['review']['product_check']['status'], 'MATCH')
            self.assertEqual(task['collection']['state'], 'COMPLETED')
            self.assertEqual(task['collection']['products']['records'], 1)
            self.assertEqual(task['collection']['activities']['details_total'], 0)
            self.assertIn('/api/p4/v1/tasks/fixture-task/stop-proof', calls)
            self.assertTrue(any(Path(folder).rglob('closure-fixture-execution.json')))

    def test_command_entry_uses_existing_credential_without_exposing_failure(self):
        with TemporaryDirectory() as folder:
            argv = ['review_employee', '--portal-origin', PORTAL, '--root', folder, link()]
            with patch('sys.argv', argv), patch.dict(os.environ, {'P4_ANF_LOCAL_TOOL_BEARER': TOKEN}), \
                    patch('p4.review_employee.signal.signal'), \
                    patch('p4.review_employee.run_review_employee') as execute:
                main()
                self.assertEqual(execute.call_args.args, (link(),))
                self.assertEqual(execute.call_args.kwargs['portal_origin'], PORTAL)
                self.assertEqual(execute.call_args.kwargs['root'], Path(folder))
                self.assertEqual(execute.call_args.kwargs['local_token'], TOKEN)
                execute.side_effect = RuntimeError('synthetic body with ' + TOKEN)
                output = io.StringIO()
                with redirect_stderr(output), self.assertRaises(SystemExit) as exit_result:
                    main()
                self.assertEqual(exit_result.exception.code, 1)
                self.assertNotIn(TOKEN, output.getvalue())
                self.assertNotIn('synthetic body', output.getvalue())

    def test_uncertain_shutdown_keeps_profile_locked_until_tool_really_closes(self):
        release, closing = Event(), Event()
        class SlowBrowser(Browser):
            def close(self):
                closing.set()
                release.wait(5)
        with TemporaryDirectory() as folder:
            root = Path(folder)
            def denied(request):
                return httpx.Response(403)
            try:
                with self.assertRaisesRegex(ValueError, 'LOCAL_REVIEW_STOP_UNKNOWN'):
                    run_review_employee(link(), portal_origin=PORTAL, root=root, local_token=TOKEN,
                        stop=Event(), browser_factory=SlowBrowser, browser_open=lambda url: True,
                        transport=httpx.MockTransport(denied), shutdown_timeout=.25)
                self.assertTrue(closing.wait(2))
                with self.assertRaisesRegex(ValueError, 'REVIEW_PROFILE_ALREADY_RUNNING'):
                    self.execute(root, runner=lambda *args, **kwargs: None)
            finally:
                release.set()
                deadline = monotonic() + 5
                while any(t.name == 'ops-p4-owned-review' for t in threads()) and monotonic() < deadline:
                    sleep(.01)
            self.execute(root, runner=lambda *args, **kwargs: None)

    def execute(self, root, brand=BRANDS[0], runner=None, transport=None, browser_factory=Browser, stop=None):
        def redeem(request):
            if request.method == 'GET':
                return httpx.Response(200, json={'revision': 1})
            if request.url.path.endswith('/heartbeats'):
                return httpx.Response(200, json={'state': 'READY'})
            self.assertEqual(str(request.url), PORTAL + '/api/core/v1/automation/review-session-grants/redeem')
            return httpx.Response(200, json={
                'brand_id': brand, 'application_id': 'p4-anf-hco-review', 'task_id': 'fixture-task',
                'resource_id': 'fixture-resource', 'resource_generation': 1,
                'device_bearer': 'fixture-' + 'x' * 40,
                'expires_at': (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat(),
            })
        return run_review_employee(link(brand), portal_origin=PORTAL, root=root,
                                   local_token=TOKEN, stop=stop or Event(), browser_factory=browser_factory,
                                   browser_open=lambda url: True,
                                   transport=transport or httpx.MockTransport(redeem), run=runner)

    def test_both_brands_start_owned_authenticated_p4_http_and_close(self):
        ports = []
        with TemporaryDirectory() as folder:
            root = Path(folder)
            for brand in BRANDS:
                def runner(worker_root, origin, stop, *, config, task_id, expires_at):
                    ports.append(urlsplit(origin).port)
                    self.assertEqual(worker_root, root / brand / 'worker')
                    self.assertEqual(config['P4_DEVICE_BRAND_ID'], brand)
                    self.assertEqual(task_id, 'fixture-task')
                    with httpx.Client(base_url=origin, trust_env=False) as client:
                        self.assertEqual(client.get('/api/review-capabilities').status_code, 401)
                        auth = {'Authorization': 'Bearer ' + TOKEN}
                        self.assertEqual(client.get('/api/review-capabilities', headers=auth).status_code, 200)
                        for route in ('/daily', '/api/daily-capabilities', '/static/daily.js'):
                            self.assertEqual(client.get(route, headers=auth).status_code, 404)
                        self.assertEqual(client.get('/api/reviews', headers=auth).status_code, 200)
                self.execute(root, brand, runner)
                self.assertTrue((root / brand / 'profile').is_dir())
            # The same profile can be started again; locks are not stale markers.
            self.execute(root, BRANDS[0], runner=lambda *args, **kwargs: None)
        for port in ports:
            with socket.socket() as probe:
                self.assertNotEqual(probe.connect_ex(('127.0.0.1', port)), 0)
        self.assertFalse(any(t.name == 'ops-p4-owned-review' for t in threads()))

    def test_same_brand_profile_cannot_run_twice_and_recovers_after_exception(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            def runner(*args, **kwargs):
                with self.assertRaisesRegex(ValueError, 'REVIEW_PROFILE_ALREADY_RUNNING'):
                    self.execute(root, runner=lambda *args, **kwargs: None)
                raise RuntimeError('synthetic worker failed')
            with self.assertRaisesRegex(RuntimeError, 'synthetic worker failed'):
                self.execute(root, runner=runner)
            self.execute(root, runner=lambda *args, **kwargs: None)
        self.assertFalse(any(t.name == 'ops-p4-owned-review' for t in threads()))

    def test_rejected_scope_origin_and_missing_token_have_no_side_effects(self):
        with TemporaryDirectory() as folder:
            root = Path(folder) / 'not-created'
            for start, origin, token in (
                (link(portal='https://evil.invalid'), PORTAL, TOKEN),
                (link(), 'http://fixture.invalid', TOKEN),
                (link(), PORTAL, ''),
                ('ops-p4-review://start?' + urlencode(dict(brand_id='b3fcfcc319ba669fae2a92780cc62601',
                  application_id='p4-bape-price-verification', task_id='fixture-task')), PORTAL, TOKEN),
            ):
                with self.subTest(start=start, origin=origin), self.assertRaises(ValueError):
                    run_review_employee(start, portal_origin=origin, root=root, local_token=token, stop=Event())
                self.assertFalse(root.exists())

    def test_authority_refusal_stops_owned_server_without_running(self):
        with TemporaryDirectory() as folder:
            with self.assertRaisesRegex(ValueError, 'P4_GRANT_REJECTED'):
                self.execute(Path(folder), runner=lambda *args, **kwargs: self.fail('unauthorized run'),
                             transport=httpx.MockTransport(lambda request: httpx.Response(403)))
        self.assertFalse(any(t.name == 'ops-p4-owned-review' for t in threads()))
