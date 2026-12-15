"""Synthetic-only Rituals device, native framing, closure and boundary checks."""
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import Mock, patch, MagicMock
from datetime import datetime, timedelta, timezone
from contextlib import nullcontext
from urllib.parse import urlencode

import httpx

import build
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'functions'))
from p4.collector_stop_receipts import CollectorStopControl
from p4.core_files import digest
from p4.native_host import DeviceCollectorProxy
from p4.pilot_worker import BrandCollectorWorker, run_brand_assignment, serve_pilot_device
from p4.portable_review import parse_start_url
from p4.rituals_device import APPLICATION, BRAND, EXTENSION_ID, STORE, RitualsDevice
from p4.stop_proof import StopProofVerifier, TrustedSigner
from p4.web_device_worker import ExecutionReconciliationRequired, Worker


TID = 'a' * 32
APP = {'brand_id': BRAND, 'application_id': APPLICATION, 'task_id': TID}
ASSIGNMENT = {**APP, 'payload_ref': TID, 'execution_target': 'EMPLOYEE_AGENT', 'execution_id': 'run',
              'lease_id': 'lease', 'fencing_token': 3, 'source_application':'ops-p4-review',
              'message_type':'EXECUTION_ASSIGNMENT'}
SCOPE = {**APP, 'execution_id': 'run', 'shop_id': STORE, 'tool': 'rituals', 'operation': 'price'}
SHOPS = {'mini_program':'123', 'wechat_shop':'wx' + 'a' * 16}
TASK = {**SCOPE, 'channel_shops':SHOPS, 'codes':['000001'], 'standard_sha256':'b'*64,
        'confirmation_sha256':'c'*64, 'stop_proof_required':True}
URL = 'chrome-extension://' + EXTENSION_ID + '/collector.html'


def packet(index=False):
    captures = []
    for channel, store in SHOPS.items():
        shop = {'id':store} if channel == 'mini_program' else [{'id':store}]
        captures.append(dict(format='catalogue-source-v1', channel=channel, requested_codes=['000001'],
                             captured_at=123.25, shop_before=shop, shop_after=shop))
    return {'task_id': TID, 'standard_sha256':'b'*64, 'captures':captures,
            **({'format':'rituals-source-index-v1'} if index else {})}


class RitualsTests(TestCase):
    def setUp(self):
        self.calls = []
        self.check = Mock()
        self.lost = self.pending = self.wrong = False
        self.remote = httpx.Client(transport=httpx.MockTransport(self.handle), base_url='https://synthetic.invalid',
            headers={'X-P4-Resource-Id':'resource', 'X-P4-Resource-Generation':'1'})
        self.addCleanup(self.remote.close)
        self.bridge = RitualsDevice(self.remote, ASSIGNMENT, verify_lease=self.check)
        self.task = dict(TASK)

    def handle(self, req):
        op = req.url.path.split('/')[-1]
        self.calls.append(op)
        self.assertTrue(all(req.headers[k] == v for k,v in Worker.lease_headers(ASSIGNMENT).items()))
        if op == 'stop-proof':
            self.assertEqual(req.url.path, '/api/p4/v1/tasks/' + TID + '/stop-proof')
            proof = json.loads(req.content)
            verifier = StopProofVerifier({'example':TrustedSigner((BRAND, APPLICATION, STORE), b'x'*32)})
            self.assertTrue(verifier.supports(TASK))
            verifier.verify(proof, self.context, dispatched_at='2020-01-01T00:00:00Z')
            return httpx.Response(200,json=dict(task_id=TID, execution_id='run', state='RECORDED',proof_sha256=digest(proof)))
        self.assertEqual(req.url.path, '/api/p4/v1/rituals/tasks/' + TID + '/' + op)
        if op == 'input':
            return httpx.Response(200,json=self.task)
        if op == 'device-plan':
            self.assertEqual(json.loads(req.content),packet(True))
            return httpx.Response(200,json={'format':'rituals-source-fields-v1','task_id':TID,
                'standard_sha256':'b'*64,'fields':{k:{'captured_at':123.25} for k in SHOPS}})
        result = {'complete': True, 'outcome':'FAIL'}
        binding = dict(standard_sha256='b'*64, capture_sha256=digest(packet()['captures']))
        if op == 'device-captures':
            self.assertEqual(json.loads(req.content),packet())
            if self.lost:
                raise httpx.ReadTimeout('unknown')
            return httpx.Response(200,json=dict(**binding,task_id=TID,
                result_sha256='d'*64 if self.wrong else digest(result),complete=True))
        self.assertEqual(op,'collector-result')
        if self.pending:
            return httpx.Response(503)
        fact = dict(**binding,**result,producer='FUNCTIONS',result_sha256=digest(result))
        file = {'file_id':'out', 'size':10, 'sha256':'f'*64}
        return httpx.Response(200,json={**SCOPE, **binding, 'result':result, 'review_result':fact,
            'state':'COMPLETED', 'file_archive':{'state':'VERIFIED','output':{'state':'VERIFIED','files':[file]}}})

    def test_full_native_capture_and_resume_without_reupload(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            channel = root / 'rituals-collector.json'
            close = Mock(return_value=True)
            control = CollectorStopControl(root/'receipts', ((BRAND,APPLICATION,STORE),'example',b'x'*32),
                                           close, lambda:None,channel)
            def launch(url):
                self.assertEqual(url,URL+'?p4_task='+TID)
                proxy = DeviceCollectorProxy(channel, 'rituals')
                def call(op, **more):
                    return proxy.handle({'op':op,'task_id':TID,**more})
                context = call('collector_context')
                self.assertEqual(context.keys(),{'codes','task_id','standard_sha256','channel_shops'})
                with self.assertRaises(ValueError):
                    DeviceCollectorProxy(channel, 'columbia').handle({'op':'collector_context','task_id':TID})
                call('collector_plan',packet=packet(True))
                self.assertEqual(call('collector_capture',packet=packet()),{'received':True,'task_id':TID})
                call('collector_finish')
                return True
            report = run_brand_assignment(self.remote,ASSIGNMENT,tool='rituals',channel=channel,
                verify_lease=self.check,launch_url=URL,launch=launch,on_quiesced=control.rpc_stopped,timeout=3)
            self.assertFalse(channel.exists())
            worker = BrandCollectorWorker(None,self.remote,None,'resource',1,root/'assignment.json',
                scope=(BRAND,APPLICATION), task_id=TID, collector_control=control)
            verified = worker.read_back_result(ASSIGNMENT,report)
            self.context = verified['stop_context']
            pending = {'verified_output':verified,'report':report}
            worker.record_stop_proof(pending,ASSIGNMENT)
            close.assert_called_once()
            restored = json.loads(worker.journal.read_text())
            control.quiesced = None
            worker.record_stop_proof(restored,ASSIGNMENT)
            self.assertEqual(self.calls.count('stop-proof'),1)
            self.assertEqual(self.calls.count('device-captures'),1)

    def test_unconfirmed_capture_readback_never_replays(self):
        self.lost = self.pending = True
        self.bridge.plan(packet(True))
        self.assertEqual(self.bridge.capture(packet()), {'task_id':TID,'pending':True})
        with self.assertRaisesRegex(ExecutionReconciliationRequired, 'ARCHIVE_PENDING'):
            self.bridge.report(wait=lambda _: None)
        with self.assertRaises(ValueError):
            self.bridge.capture(packet())
        self.assertEqual(self.calls,['input','device-plan','device-captures'] + ['collector-result']*5)
        self.assertEqual(self.bridge.stage,'AWAIT_RECEIPT')

    def test_recover_lost_response_via_confirmed_result(self):
        self.lost = True
        self.bridge.plan(packet(True))
        self.pending = True
        self.assertTrue(self.bridge.capture(packet())['pending'])
        report = self.bridge.report(wait=lambda _: setattr(self, 'pending', False))
        self.assertEqual(report['result_id'], TID)
        self.assertEqual(self.calls.count('collector-result'), 2)
        self.assertEqual(self.calls.count('device-captures'),1)
        with self.assertRaises(ValueError):
            self.bridge.plan(packet(True))

    def test_abort_and_silent_collector_stop_without_capture_or_completion(self):
        with TemporaryDirectory() as directory:
            channel = Path(directory) / 'rituals-collector.json'
            for phase in ('READY', 'PLANNED', 'SILENT'):
                self.calls.clear()

                def launch(url):
                    proxy = DeviceCollectorProxy(channel, 'rituals')
                    if phase == 'PLANNED':
                        proxy.handle({'op':'collector_plan', 'task_id':TID, 'packet':packet(True)})
                    if phase != 'SILENT':
                        proxy.handle({'op':'collector_abort','task_id':TID})
                    return True

                with self.subTest(phase=phase), self.assertRaises(ExecutionReconciliationRequired):
                    run_brand_assignment(self.remote,ASSIGNMENT,tool='rituals',channel=channel,
                        verify_lease=self.check,launch_url=URL,launch=launch,
                        timeout=0 if phase=='SILENT' else 5,wait=lambda _:self.fail('continued after abort'))
                self.assertFalse(channel.exists())
                self.assertNotIn('device-captures',self.calls)
                self.assertNotIn('collector-result',self.calls)
                self.assertNotIn('stop-proof',self.calls)

    def test_restart_after_delayed_archive_reuses_signed_shutdown_and_original_lease(self):
        self.lost = self.pending = True
        with TemporaryDirectory() as directory:
            root = Path(directory)
            folder = root / digest([BRAND, APPLICATION, 'resource', 1])
            folder.mkdir()
            channel, journal = root/'rituals-collector.json', folder/'assignment.json'
            close = Mock(return_value=True)
            def control():
                return CollectorStopControl(root/'receipts', ((BRAND,APPLICATION,STORE),'example',b'x'*32),
                                            close, lambda:None,channel)
            def launch(url):
                proxy = DeviceCollectorProxy(channel, 'rituals')
                proxy.handle({'op':'collector_plan','task_id':TID,'packet':packet(True)})
                result = proxy.handle({'op':'collector_capture','task_id':TID,'packet':packet()})
                self.assertTrue(result['pending'])
                # The final native message may itself be lost.
                return True

            events = []
            def post(path, json):
                if path.endswith('/lease-checks'):
                    return httpx.Response(200,json={**json,'execution_id':'run','execution_revision':1},
                                          request=httpx.Request('POST','https://synthetic.invalid'))
                self.assertEqual(path, 'executions/run/events')
                events.append(json['status'])
                return httpx.Response(200,json={'event_id':json['event_id'],'dispatch_state':json['status'],
                    'lease_current':True,'execution_revision':1,'business_validation_required':False,
                    'closure_state':'RECEIVED'},request=httpx.Request('POST','https://synthetic.invalid'))
            def worker():
                return BrandCollectorWorker(Mock(post=post),self.remote,None,'resource',1,journal,
                    scope=(BRAND,APPLICATION),task_id=TID,collector_control=control(),
                    runner=lambda *_args,**_kw:self.fail('unexpected re-collection'))
            first = worker()
            journal.write_text(json.dumps({'assignment':ASSIGNMENT,'brand_collector_started':True}))
            with self.assertRaisesRegex(ExecutionReconciliationRequired,'ARCHIVE_PENDING'):
                run_brand_assignment(self.remote,ASSIGNMENT,tool='rituals',channel=channel,verify_lease=self.check,
                    launch_url=URL,launch=launch,on_quiesced=first.collector_control.rpc_stopped,
                    on_rituals_shutdown=first.save_rituals_shutdown,timeout=0,wait=lambda _:None)
            close.assert_called_once()
            self.assertFalse(channel.exists())
            self.assertNotIn('stop-proof',self.calls)
            saved = journal.read_text()
            changed = json.loads(saved)
            changed['assignment']['lease_id'] = 'replacement'
            journal.write_text(json.dumps(changed))
            with self.assertRaisesRegex(ExecutionReconciliationRequired,'SHUTDOWN_UNCONFIRMED'):
                worker().step()
            self.assertFalse(events)
            journal.write_text(saved)
            # Re-enter the actual portable service with the saved shutdown.
            # Five 503 responses must not end the task before the sixth read.
            stop = Mock()
            stop.is_set.return_value = False
            def delayed(wait):
                self.assertEqual(wait, 3)
                self.assertFalse(events)
                self.assertTrue(journal.exists())
                self.pending = False
                stop.is_set.side_effect = [False, True]
            stop.wait.side_effect = delayed
            original = BrandCollectorWorker.read_back_result
            def read_back(*args):
                verified = original(*args)
                self.context = verified['stop_context']
                return verified
            core = MagicMock()
            core.__enter__.return_value.post.side_effect = post
            config = dict(P4_DEVICE_ORIGIN='https://synthetic.invalid', P4_DEVICE_BRAND_ID=BRAND,
                          P4_DEVICE_APPLICATION_ID=APPLICATION, P4_DEVICE_BEARER='test',
                          P4_RESOURCE_ID='resource', P4_RESOURCE_GENERATION='1')
            with patch('p4.pilot_worker.httpx.Client', side_effect=[core, nullcontext(self.remote), MagicMock()]), \
                    patch('p4.rituals_device.time.sleep'), \
                    patch.object(BrandCollectorWorker, 'read_back_result', read_back):
                serve_pilot_device(root, None, stop, config=config, task_id=TID,
                                   expires_at=datetime.now(timezone.utc)+timedelta(seconds=50),
                                   collector_control=control())
            stop.wait.assert_called_once_with(3)
            self.assertEqual(events,['UPLOAD_PENDING','VALIDATING','EXECUTION_COMPLETED'])
            self.assertEqual(self.calls.count('device-plan'),1)
            self.assertEqual(self.calls.count('device-captures'),1)
            self.assertEqual(self.calls.count('stop-proof'),1)
            self.assertFalse(journal.exists())

    def test_capture_digest_mismatch_never_completes(self):
        self.wrong = True
        self.bridge.plan(packet(True))
        self.bridge.capture(packet())
        with self.assertRaises(ExecutionReconciliationRequired):
            self.bridge.result()

    def test_scope_and_lease_are_required(self):
        self.assertEqual(parse_start_url('ops-p4-review://start?'+urlencode(APP)), APP)
        for changed in [{'brand_id':'wrong'},{'application_id':'p4-rapido-review'},{'task_id':'old'}]:
            with self.assertRaises(ValueError):
                parse_start_url('ops-p4-review://start?'+urlencode({**APP,**changed}))
        for changed in [{'application_id':'p4-columbia-review'},{'brand_id':'wrong'},{'payload_ref':'wrong'}]:
            with self.assertRaises(ValueError):
                RitualsDevice(self.remote, {**ASSIGNMENT,**changed},verify_lease=self.check)
        self.task['execution_id'] = 'foreign'
        with self.assertRaises(ValueError):
            self.bridge.context()
        self.check.side_effect = ValueError('lease lost')
        with self.assertRaisesRegex(ValueError,'lease lost'):
            self.bridge.plan(packet(True))
        self.assertEqual(self.calls,['input'])

    def test_reject_wrong_shop_channel_and_codes_before_post(self):
        for changed in [{'shop_before':{'id':'2'}},{'shop_after':{'id':'2'}},
                        {'requested_codes':['999999']},{'channel':'wechat_shop'},
                        {'queries':[{'headers':{'cookie':'synthetic'}}]}]:
            bridge = RitualsDevice(self.remote,ASSIGNMENT,verify_lease=self.check)
            data = packet(True)
            data['captures'][0].update(changed)
            with self.assertRaises(ValueError):
                bridge.plan(data)
        self.assertNotIn('device-plan',self.calls)
        self.bridge.plan(packet(True))
        evidence = packet()
        evidence['captures'][1]['shop_after'] = [{'id':'wrong'}]
        with self.assertRaises(ValueError):
            self.bridge.capture(evidence)
        self.assertNotIn('device-captures', self.calls)

    def test_dispatch_matches_native_and_worker_scope(self):
        from review_link import validate_dispatch_link
        for fields in (APP, dict(APP, task_id='short'), dict(APP, brand_id='other')):
            link = 'ops-p4-review://start?' + urlencode(fields)
            for validate in (validate_dispatch_link, parse_start_url):
                if fields == APP:
                    self.assertEqual(validate(link), APP)
                else:
                    with self.assertRaises(ValueError):
                        validate(link)

    def test_collector_only_package(self):
        files = build.p4_assets()
        prefix = 'collectors/rituals/'
        self.assertEqual({path for path in files if 'rituals' in path}, {'p4/rituals_device.py',
            *(prefix + name for name in ('manifest.json','collector-manifest.json','collector.html',
                                        'collector.mjs','merchant.mjs','transport.mjs'))})
        self.assertEqual(json.loads(files[prefix+'collector-manifest.json'])['launch_url'],URL)
        self.assertNotIn('downloads',json.loads(files[prefix+'manifest.json'])['permissions'])
