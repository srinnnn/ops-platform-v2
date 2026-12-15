import json
from base64 import urlsafe_b64encode
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlencode, urlsplit

import httpx

from p4.portable_review import REDEEM, await_approval, parse_start_url, start_portable_review, validate_grant
from p4.pilot_worker import serve_pilot_device
from p4.web_device_worker import ExecutionReconciliationRequired, Worker


SCOPE = {
    "brand_id": "e4df136a99874a164cf5910e8f8921c9",
    "application_id": "p4-anf-hco-review",
    "task_id": "portable-fixture-task",
}
PORTAL = "https://portal.invalid"
LOCAL_ORIGIN = "http://127.0.0.1:8765"


def link(scope=SCOPE):
    return "ops-p4-review://start?" + urlencode(scope)


def anf_link(scope=SCOPE):
    return "ops-anf-employee://review?" + urlencode(scope)


def grant():
    return {
        **SCOPE,
        "device_bearer": "fixture-" + "d" * 40,
        "resource_id": "temporary-resource",
        "resource_generation": 1,
        "expires_at": (datetime.now(timezone.utc) + timedelta(minutes=10)).isoformat(),
    }


class ImmediatePoll:
    def is_set(self):
        return False

    def wait(self, timeout):
        return False


class PortableReviewTests(unittest.TestCase):
    def setUp(self):
        # Only owned local HTTP is synthetic here; the exact new v1 producer
        # contract is supplied rather than skipping capability negotiation.
        original = httpx.Client
        def capability(request):
            self.assertEqual(request.url.path, "/api/review-capabilities")
            self.assertEqual(request.headers["Authorization"], "Bearer fixture-local")
            return httpx.Response(200, json={"contract_version": 1,
                "application_id": "p4-anf-hco-review", "brands": ["ANF", "HCO"],
                "checks": ["product_scope", "activity_label_conflicts"]})
        def clients(*args, **kwargs):
            if kwargs.get("base_url") == LOCAL_ORIGIN:
                kwargs["transport"] = httpx.MockTransport(capability)
            return original(*args, **kwargs)
        self.client_patch = patch("p4.portable_review.httpx.Client", side_effect=clients)
        self.client_patch.start()
        self.addCleanup(self.client_patch.stop)

    def test_collector_launch_is_forwarded_by_worker_without_global_browser_change(self):
        from p4 import pilot_worker
        from unittest.mock import Mock
        import webbrowser
        original = webbrowser.open
        launch, control = Mock(return_value=True), Mock()
        config = dict(P4_DEVICE_ORIGIN=PORTAL, P4_DEVICE_BRAND_ID="842552234f8c9496f6c55ba2359ae221",
                      P4_DEVICE_APPLICATION_ID="p4-rapido-review", P4_RESOURCE_ID="synthetic",
                      P4_RESOURCE_GENERATION=1, P4_DEVICE_BEARER="d"*43, P4_COLLECTOR_CHANNEL="local",
                      P4_COLLECTOR_LAUNCH_URL="chrome-extension://" + "a"*32 + "/collector.html")
        with TemporaryDirectory() as root, patch.object(pilot_worker, "BrandCollectorWorker") as worker, \
                patch.object(pilot_worker.Worker, "lease_headers", return_value={}), \
                patch.object(pilot_worker, "portable_stop_context"), \
                patch.object(pilot_worker, "run_brand_assignment", return_value={}) as assign:
            def step():
                remote = Mock()
                remote.get.return_value.json.return_value = {}
                worker.call_args.kwargs["runner"](remote, None, {"task_id": "t1"}, verify_lease=lambda: None)
                return True
            worker.return_value.step.side_effect = step
            serve_pilot_device(root, None, Event(), config=config, task_id="t1", collector_control=control,
                               collector_launch=launch, expires_at=datetime.now(timezone.utc)+timedelta(minutes=1))
            self.assertIs(assign.call_args.kwargs["launch"], launch)
            self.assertIs(assign.call_args.kwargs["on_quiesced"], control.rpc_stopped)
            self.assertIs(webbrowser.open, original)
            control.completed.assert_called_once_with()

    def test_registered_device_proofs_are_fresh_and_scoped(self):
        proof = "p" * 43
        class NoCache:
            def load_grant(self, *args):
                raise AssertionError("manual cache read")
            def save_grant(self, *args):
                raise AssertionError("automatic grant persisted")
        for app, brand in (("p4-bape-price-verification", "b3fcfcc319ba669fae2a92780cc62601"),
                           ("p4-rapido-review", "842552234f8c9496f6c55ba2359ae221"),
                           ("p4-columbia-review", "44fb5b8cf9f4700a8ca57bd06605377e")):
            with self.subTest(app=app), TemporaryDirectory() as directory:
                scope = dict(SCOPE, application_id=app, brand_id=brand)
                calls, requests = [], []
                launch = lambda url: True
                options = dict(collector_control=NoCache(), collector_channel=Path(directory)/"channel",
                               collector_launch_url="chrome-extension://" + "a"*32 + "/collector.html",
                               collector_launch=launch)
                if app == "p4-bape-price-verification":
                    options = dict(bape_config={"P4_BAPE_COLLECTOR_ROOT": directory,
                        "P4_BAPE_STOP_SIGNER_JSON": "fixture", "P4_LOCAL_TOOL_BEARER": "t"*40})
                def exchange(request):
                    self.assertEqual(str(request.url), PORTAL + REDEEM)
                    self.assertEqual(json.loads(request.content), {"code_verifier": proof})
                    requests.append(request)
                    return httpx.Response(200, json=grant() | scope)
                def start(target, code=proof):
                    start_portable_review(target, PORTAL, Path(directory), None, "", Event(),
                        approved_verifier=code, transport=httpx.MockTransport(exchange),
                        browser_open=lambda *_: self.fail("unexpected confirmation"),
                        run=lambda *a, **kw: calls.append(kw), **options)
                for wrong in (dict(scope, brand_id=SCOPE["brand_id"]), dict(scope, task_id="../bad"),
                              dict(scope, employee_id="unexpected"), dict(scope, application_id="unknown")):
                    with self.assertRaises(ValueError):
                        start(wrong)
                with self.assertRaises(ValueError):
                    start(scope, "!"*43)
                self.assertFalse(requests)
                with self.assertRaisesRegex(ValueError, "P4_GRANT_SCOPE_MISMATCH"):
                    start(dict(scope, task_id="other"))
                self.assertFalse(calls)
                start(scope)
                self.assertEqual(len(requests), 2)
                self.assertEqual(len(calls), 1)
                self.assertEqual(calls[0]["task_id"], scope["task_id"])
                self.assertIs(calls[0].get("collector_launch"), options.get("collector_launch"))
                self.assertNotIn(proof, str(calls))
                self.assertFalse(list(Path(directory).iterdir()))

    def test_portal_anf_link_normalizes_both_registered_brands(self):
        for brand in (SCOPE["brand_id"], "ac21743329a6a4f80f7be4438c19c5ef"):
            scope = SCOPE | {"brand_id": brand}
            with self.subTest(brand=brand):
                self.assertEqual(parse_start_url(anf_link(scope)), parse_start_url(link(scope)))
        bape = SCOPE | {"brand_id": "b3fcfcc319ba669fae2a92780cc62601",
                        "application_id": "p4-bape-price-verification"}
        self.assertEqual(parse_start_url(link(bape)), bape)

    def test_portal_anf_link_refuses_other_apps_and_untrusted_url_parts(self):
        bape = SCOPE | {"brand_id": "b3fcfcc319ba669fae2a92780cc62601",
                        "application_id": "p4-bape-price-verification"}
        for invalid in (
            anf_link(bape),
            anf_link(SCOPE | {"brand_id": bape["brand_id"]}),
            anf_link(SCOPE | {"brand_id": "unregistered"}),
            anf_link(SCOPE | {"application_id": "p1-daily"}),
            anf_link(SCOPE | {"task_id": "bad/id"}),
            anf_link(SCOPE | {"task_id": ""}),
            anf_link() + "&task_id=other",
            anf_link() + "&%74ask_id=other",
            anf_link() + "&portal_origin=https%3A%2F%2Fevil.invalid",
            anf_link() + "&script=execute",
            anf_link() + "#fragment",
            anf_link() + "#",
            link() + "#",
            anf_link().replace("://review", "://user@review"),
            anf_link().replace("://review", "://review.evil.invalid"),
            anf_link().replace("://review", "://review:443"),
            anf_link().replace("://review", "://review/"),
            anf_link().replace("://review", "://start"),
            anf_link().replace("ops-anf-employee", "ops-bape-employee"),
            anf_link().replace("ops-anf-employee", "https"),
            anf_link().replace("ops-anf-employee", "javascript"),
        ):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                parse_start_url(invalid)

    def test_portal_anf_link_exchanges_only_for_installation_origin_and_exact_task(self):
        for brand in (SCOPE["brand_id"], "ac21743329a6a4f80f7be4438c19c5ef"):
            scope = parse_start_url(anf_link(SCOPE | {"brand_id": brand}))
            tabs, calls, runs = [], [], []

            def fixture_core(request):
                self.assertEqual(str(request.url), PORTAL + REDEEM)
                body = json.loads(request.content)
                self.assertEqual(set(body), {"code_verifier"})
                calls.append(body)
                return httpx.Response(200, json=grant() | scope)

            def run(root, local_origin, stop, *, config, task_id, expires_at):
                runs.append(task_id)
                self.assertEqual(config["P4_DEVICE_ORIGIN"], PORTAL)
                self.assertEqual(config["P4_DEVICE_BRAND_ID"], brand)
                self.assertEqual(config["P4_DEVICE_APPLICATION_ID"], scope["application_id"])
                self.assertEqual(local_origin, LOCAL_ORIGIN)

            with self.subTest(brand=brand), TemporaryDirectory() as directory:
                start_portable_review(
                    scope, PORTAL, Path(directory), LOCAL_ORIGIN, "fixture-local", ImmediatePoll(),
                    browser_open=lambda url: tabs.append(url) or True,
                    transport=httpx.MockTransport(fixture_core), run=run,
                )
                self.assertFalse(list(Path(directory).iterdir()))
            self.assertEqual(len(calls), 1)
            self.assertEqual(runs, [scope["task_id"]])
            self.assertEqual(len(tabs), 1)
            self.assertEqual(urlsplit(tabs[0]).netloc, "portal.invalid")
            approved_scope = parse_qs(urlsplit(tabs[0]).fragment)
            self.assertEqual(approved_scope["brand_id"], [brand])
            self.assertEqual(approved_scope["task_id"], [scope["task_id"]])
            self.assertNotIn(calls[0]["code_verifier"], tabs[0])

    def test_device_approved_proof_is_redeemed_only_for_exact_task_without_browser(self):
        proof = urlsafe_b64encode(bytes(range(32))).decode().rstrip("=")
        for brand in (SCOPE["brand_id"], "ac21743329a6a4f80f7be4438c19c5ef"):
            scope = dict(SCOPE, brand_id=brand)
            with self.subTest(brand=brand), TemporaryDirectory() as directory:
                runs, requests = [], []
                def exchange(request):
                    self.assertEqual(str(request.url), PORTAL + REDEEM)
                    self.assertEqual(json.loads(request.content), {"code_verifier": proof})
                    requests.append(request)
                    return httpx.Response(200, json=grant() | scope | {"resource_id": "autostart-" + "a"*32})
                def start(value, target=scope):
                    start_portable_review(target, PORTAL, Path(directory), LOCAL_ORIGIN,
                        "fixture-local", Event(), approved_verifier=value,
                        browser_open=lambda *_: self.fail("unexpected browser"),
                        transport=httpx.MockTransport(exchange),
                        run=lambda *args, **kw: runs.append(kw["task_id"]))
                for invalid in ("", "x"*42, "?"*43, 123):
                    with self.assertRaisesRegex(ValueError, "INVALID_DEVICE_REVIEW_PROOF"):
                        start(invalid)
                self.assertFalse(requests)
                with self.assertRaisesRegex(ValueError, "P4_GRANT_SCOPE_MISMATCH"):
                    start(proof, dict(scope, task_id="different"))
                self.assertFalse(runs)
                start(proof)
                self.assertEqual(runs, [scope["task_id"]])
                self.assertEqual(len(requests), 2)
                self.assertFalse(list(Path(directory).iterdir()))
                with self.assertRaises(ValueError):
                    parse_start_url(link(scope) + "&approved_verifier=" + proof)

    def test_start_link_allows_exact_task_and_brand_scope(self):
        self.assertEqual(SCOPE, parse_start_url(link()))
        for invalid in (
            link() + "&task_id=other",
            link() + "&extra=value",
            link() + "#fragment",
            link().replace("://start", "://user@start"),
            link().replace("://start", "://start.evil.invalid"),
            link().replace("://start", "://start/"),
            link(SCOPE | {"task_id": "bad/id"}),
            link(SCOPE | {"application_id": "p4-bape-price-verification"}),
        ):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                parse_start_url(invalid)

    def test_native_exchange_uses_only_proof_from_current_invocation(self):
        open_tabs = []
        post_body = []

        def fixture_core(request):
            self.assertEqual(str(request.url), PORTAL + REDEEM)
            self.assertNotIn("authorization", request.headers)
            post_body.append(json.loads(request.content))
            return httpx.Response(404 if len(post_body) == 1 else 200, json=grant())

        def run(root, local_origin, stop, *, config, task_id, expires_at):
            self.assertEqual(config["P4_DEVICE_BEARER"], grant()["device_bearer"])
            self.assertEqual(config["P4_RESOURCE_ID"], "temporary-resource")
            self.assertEqual(config["P4_DEVICE_ORIGIN"], PORTAL)
            self.assertEqual(task_id, SCOPE["task_id"])
            self.assertEqual(local_origin, LOCAL_ORIGIN)
            self.assertGreater(expires_at, datetime.now(timezone.utc))

        with TemporaryDirectory() as directory:
            start_portable_review(
                SCOPE, PORTAL, Path(directory), LOCAL_ORIGIN, "fixture-local", ImmediatePoll(),
                browser_open=lambda url: open_tabs.append(url) or True,
                transport=httpx.MockTransport(fixture_core),
                run=run,
            )
            self.assertFalse(list(Path(directory).iterdir()))
        self.assertEqual(len(open_tabs), 1)
        parsed = urlsplit(open_tabs[0])
        self.assertEqual((parsed.netloc, parsed.path, parsed.query), ("portal.invalid", "/p4/connect", ""))
        proof = post_body[0]["code_verifier"]
        self.assertEqual(post_body, [{"code_verifier": proof}, {"code_verifier": proof}])
        self.assertNotIn(proof, open_tabs[0])
        self.assertNotIn(grant()["device_bearer"], open_tabs[0])
        challenge = urlsafe_b64encode(sha256(proof.encode("ascii")).digest()).rstrip(b"=").decode("ascii")
        self.assertEqual(parse_qs(parsed.fragment), {k: [v] for k, v in (SCOPE | {"code_challenge": challenge}).items()})

    def test_invalid_grants_fail_before_starting_worker(self):
        for value in (
            grant() | {"task_id": "other"},
            grant() | {"device_bearer": "x" * 40 + "\n"},
            grant() | {"resource_generation": True},
            grant() | {"expires_at": "2026-03-03T10:00:00"},
            grant() | {"expires_at": "1999-01-01T00:00:00Z"},
        ):
            with self.assertRaises(ValueError):
                validate_grant(value, SCOPE)

    def test_refused_exchange_and_stopped_poll_do_not_run_extra_requests(self):
        calls = []

        def denied(request):
            calls.append(request)
            return httpx.Response(403)

        with httpx.Client(base_url=PORTAL, transport=httpx.MockTransport(denied)) as client:
            with self.assertRaisesRegex(ValueError, "P4_GRANT_REJECTED"):
                await_approval(client, "fixture", Event())
            stop = Event()
            stop.set()
            with self.assertRaisesRegex(ValueError, "P4_GRANT_APPROVAL_TIMED_OUT"):
                await_approval(client, "fixture", stop)
        self.assertEqual(len(calls), 1)

    def test_saved_assignment_from_another_task_is_never_started(self):
        def should_not_request(request):
            self.fail(f"Unexpected request to {request.url.path}")

        transport = httpx.MockTransport(should_not_request)
        with TemporaryDirectory() as directory, httpx.Client(base_url=PORTAL, transport=transport) as client:
            journal = Path(directory) / "assignment.json"
            journal.write_text(json.dumps({"assignment": {"task_id": "someone-else-task"}}))
            worker = Worker(client, client, client, "fixture-resource", 1, journal, task_id=SCOPE["task_id"])
            with self.assertRaisesRegex(ValueError, "UNEXPECTED_ASSIGNMENT_TASK"):
                worker.step()
            self.assertTrue(journal.exists())

    def test_portable_loop_stops_after_single_task_or_reconciliation(self):
        config = {
            "P4_DEVICE_ORIGIN": PORTAL,
            "P4_DEVICE_BRAND_ID": SCOPE["brand_id"],
            "P4_DEVICE_APPLICATION_ID": SCOPE["application_id"],
            "P4_RESOURCE_ID": "fixture-resource",
            "P4_RESOURCE_GENERATION": 1,
            "P4_DEVICE_BEARER": "fixture-" + "d" * 40,
            "P4_LOCAL_TOOL_BEARER": "fixture-local",
            "P4_ANF_PROTOCOL": "AF_HCO_REVIEW_V1",
        }
        for result in (True, ExecutionReconciliationRequired("needs confirmation")):
            with TemporaryDirectory() as directory, patch("p4.pilot_worker.Worker") as worker:
                step = worker.return_value.step
                if isinstance(result, Exception):
                    step.side_effect = result
                else:
                    step.return_value = result
                if isinstance(result, Exception):
                    with self.assertRaisesRegex(ExecutionReconciliationRequired, "PILOT_TASK_RECONCILIATION_REQUIRED"):
                        serve_pilot_device(Path(directory), LOCAL_ORIGIN, ImmediatePoll(), config=config,
                            task_id=SCOPE["task_id"], expires_at=datetime.now(timezone.utc)+timedelta(minutes=2))
                else:
                    serve_pilot_device(Path(directory), LOCAL_ORIGIN, ImmediatePoll(), config=config,
                        task_id=SCOPE["task_id"], expires_at=datetime.now(timezone.utc)+timedelta(minutes=2))
                step.assert_called_once_with()
                self.assertEqual(worker.call_args.kwargs["task_id"], SCOPE["task_id"])
        with TemporaryDirectory() as directory, patch("p4.pilot_worker.Worker") as worker:
            with self.assertRaisesRegex(ExecutionReconciliationRequired, "PILOT_TASK_NOT_COMPLETED"):
                serve_pilot_device(Path(directory), LOCAL_ORIGIN, ImmediatePoll(), config=config,
                    task_id=SCOPE["task_id"], expires_at=datetime.now(timezone.utc)-timedelta(seconds=1))
            worker.return_value.step.assert_not_called()

    def test_single_task_authority_loss_or_stop_is_not_success(self):
        config = {"P4_DEVICE_ORIGIN":PORTAL,"P4_DEVICE_BRAND_ID":SCOPE["brand_id"],
            "P4_DEVICE_APPLICATION_ID":SCOPE["application_id"],"P4_RESOURCE_ID":"fixture-resource",
            "P4_RESOURCE_GENERATION":1,"P4_DEVICE_BEARER":"fixture-"+"d"*40,"P4_LOCAL_TOOL_BEARER":"fixture-local","P4_ANF_PROTOCOL":"AF_HCO_REVIEW_V1"}
        for status in (401,403,410):
            with self.subTest(status=status), TemporaryDirectory() as directory, patch("p4.pilot_worker.Worker") as worker:
                request=httpx.Request('POST',PORTAL+'/api/core/v1/automation/executions/e/lease-checks')
                response=httpx.Response(status,request=request)
                worker.return_value.step.side_effect=httpx.HTTPStatusError('synthetic',request=request,response=response)
                with self.assertRaisesRegex(ExecutionReconciliationRequired,"PILOT_TASK_AUTHORIZATION_UNAVAILABLE"):
                    serve_pilot_device(Path(directory),LOCAL_ORIGIN,ImmediatePoll(),config=config,
                        task_id=SCOPE['task_id'],expires_at=datetime.now(timezone.utc)+timedelta(minutes=2))
                worker.return_value.step.assert_called_once_with()

        with TemporaryDirectory() as directory, patch("p4.pilot_worker.Worker") as worker:
            stop=Event()
            worker.return_value.step.side_effect=lambda:stop.set()
            with self.assertRaisesRegex(ExecutionReconciliationRequired,"PILOT_TASK_NOT_COMPLETED"):
                serve_pilot_device(Path(directory),LOCAL_ORIGIN,stop,config=config,
                    task_id=SCOPE['task_id'],expires_at=datetime.now(timezone.utc)+timedelta(minutes=2))
            worker.return_value.step.assert_called_once_with()

        # The retained non-portable service loop still defers reconciliation
        # and exits normally when its own stop signal is set.
        with TemporaryDirectory() as directory, patch("p4.pilot_worker.Worker") as worker:
            stop=Event()
            def deferred():
                stop.set()
                raise ExecutionReconciliationRequired('synthetic')
            worker.return_value.step.side_effect=deferred
            self.assertIsNone(serve_pilot_device(Path(directory),LOCAL_ORIGIN,stop,config={**config,"P4_ANF_PROTOCOL":"ANF_COLLECTION_V1"}))
            worker.return_value.step.assert_called_once_with()
