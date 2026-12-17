from base64 import urlsafe_b64encode
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import hmac
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from fastapi import HTTPException
from fastapi.testclient import TestClient
import httpx

from p4.bape_employee import run_bape_assignment
from p4.pilot_worker import run_af_hco_review_assignment
from p4.web_device_worker import ExecutionReconciliationRequired
from p4.core_service_files import CoreServiceFileTransport
from p4.pilot import create_pilot_app
from p4.stop_proof import StopProofVerifier, TrustedSigner, canonical, configured_stop_proof_verifier


KEY = bytes(range(1, 33))
BRAND = "fixture-anf"
APP = "p4-anf-hco-review"
SHOP = "fixture-shop"
SCOPE = (BRAND, APP, SHOP)
ASSEMBLY = ({
    "tool": "anf", "brand": "ANF", "brand_id": BRAND, "application_id": APP, "shop_id": SHOP,
},)
LEASE = {"resource_id": "fixture-resource", "resource_generation": 1, "lease_id": "fixture-lease", "fencing_token": 4}
ARCHIVE = {
    "state": "VERIFIED",
    "inputs": {"state": "VERIFIED"},
    "output": {"state": "VERIFIED", "files": [
        {"file_id": "fixture-file", "sha256": "b" * 64, "size": 20},
    ]},
}


def signed(task, **updates):
    data = {
        "version": "P4_STOP_V1", "key_id": "fixture-tool-key",
        "task_id": task, "execution_id": "fixture-execution",
        "brand_id": BRAND, "application_id": APP, "store_id": SHOP,
        "local_run_id": "fixture-review", "input_sha256": "a" * 64,
        **LEASE,
        "stopped_at": datetime.now(timezone.utc).isoformat(),
        "active_operations": 0, "control_channel": "CLOSED",
        **updates,
    }
    return {"payload": data, "signature": hmac.digest(KEY, canonical(data), "sha256").hex()}


class FakeAuthority:
    def devices(self, *_scope):
        return self

    def lease(self, request, _task):
        if request.headers.get("Authorization") != "Bearer isolated-resource":
            raise HTTPException(403, "DEVICE_LEASE_REQUIRED")
        return LEASE


class FakeCore:
    def __init__(self):
        self.requests = []
        self.invalid_reply = False

    def certify_review_stop(self, scope, proof):
        self.requests.append((scope, proof))
        result = {"task_id": scope["task_id"], "execution_id": proof["execution_id"],
                  "proof_sha256": proof["proof_sha256"]}
        if self.invalid_reply:
            result["proof_sha256"] = "1" * 64
        return result


class P4StopProofTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        core = FakeCore()
        self.core = core
        verifier = StopProofVerifier({"fixture-tool-key": TrustedSigner(SCOPE, KEY)})
        app = create_pilot_app(Path(temp.name), FakeAuthority(), ASSEMBLY, service=core, stop_proof_verifier=verifier)
        self.workspace = app.state.pilot
        self.workspace.state.snapshot = lambda _task: ARCHIVE
        task = self.workspace.state.create("employee-fixture", "fixture-idempotency", {
            "brand": "ANF", "brand_id": BRAND, "application_id": APP, "shop_id": SHOP, "tool": "anf",
            "pilot": 1, "standard_sha256": "a" * 64,
        })
        self.tid = task["task_id"]
        self.workspace.changes(self.tid, {
            "execution_id": "fixture-execution",
            "dispatch_issued_at": (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat(),
            "result_receipt": {"result_id": "fixture-review", "result_sha256": "c" * 64},
            "result": {"complete": True, "output_sha256": "b" * 64, "output_size": 20},
        })
        client = TestClient(app)
        self.client = client.__enter__()
        self.addCleanup(client.__exit__, None, None, None)
        self.endpoint = f"/api/p4/v1/tasks/{self.tid}/stop-proof"
        self.headers = {"Authorization": "Bearer isolated-resource"}

    def test_no_export_requires_scoped_proof_and_rejects_conflicting_output(self):
        app = "p4-bape-price-verification"
        tool = {"tool": "bape", "brand": "BAPE", "brand_id": BRAND, "application_id": app, "shop_id": SHOP}
        verifier = StopProofVerifier({"fixture-tool-key": TrustedSigner((BRAND, app, SHOP), KEY)})
        with TemporaryDirectory() as folder:
            api = create_pilot_app(Path(folder), FakeAuthority(), (tool,), service=self.core, stop_proof_verifier=verifier)
            ws = api.state.pilot
            tid = ws.state.create("employee-fixture", "new-key", {
                **tool, "pilot": 1, "standard_sha256": "a"*64,
            })["task_id"]
            ws.changes(tid, {"execution_id": "fixture-execution",
                            "dispatch_issued_at": (datetime.now(timezone.utc)-timedelta(minutes=1)).isoformat()})
            ws.changes(tid, {"execution_id": None, "_execution_submission": {"key":tid,"attempted":True},
                             "summary_version":"p4-review-v2"})
            ws.enrolled_review_profile = True
            from p4.brand_execution import ReviewExecutions
            ws.executions = ReviewExecutions(api)
            document = signed(tid, version="P4_BAPE_NO_EXPORT_V1", application_id=app, local_run_id=tid)
            with TestClient(api) as client:
                def post(body):
                    return client.post(f"/api/p4/v1/tasks/{tid}/stop-proof", headers={**self.headers,"X-P4-Execution-Id":"fixture-execution"}, json=body)
                self.assertEqual(post({**document, "signature": "0"*64}).status_code, 422)
                self.assertFalse(self.core.requests)
                for _ in range(2):
                    res = post(document)
                    self.assertEqual(res.status_code, 200, res.text)
                self.assertEqual(self.core.requests[0], self.core.requests[1])
                proof = self.core.requests[0][1]
                self.assertEqual(proof["failure"], "BAPE_NO_EXPORT")
                self.assertNotIn("result_id", proof)
                self.assertEqual(ws.state.get(tid)["execution_id"], "fixture-execution")
                self.assertEqual(ws.state.get(tid)["state"], "FAILED")
                with self.assertRaises(HTTPException):
                    ws.changes(tid, {"bape_capture_binding": "late-output"})
                ws.changes(tid, {"result_receipt": {"result_id": "conflict"}})
                self.assertEqual(post(document).status_code, 409)

    def test_signed_scope_and_verified_archive_transmit_exact_digest(self):
        document = signed(self.tid)
        expected = sha256(canonical(document)).hexdigest()
        for _ in range(2):
            res = self.client.post(self.endpoint, headers=self.headers, json=document)
            self.assertEqual(res.status_code, 200, res.text)
            self.assertEqual(res.json(), {"state": "RECORDED", "task_id": self.tid,
                                         "execution_id": "fixture-execution", "proof_sha256": expected})
        self.assertEqual(self.core.requests[0], self.core.requests[1])
        scope, recorded = self.core.requests[0]
        self.assertEqual(scope, {"brand_id": BRAND, "application_id": APP, "module_id": "P4", "task_id": self.tid})
        self.assertEqual(recorded, {
            "brand_id": BRAND, "application_id": APP, "execution_id": "fixture-execution", **LEASE,
            "result_id": "fixture-review", "result_sha256": "c" * 64, "output_file_id": "fixture-file",
            "output_sha256": "b" * 64, "proof_sha256": expected,
        })
        status = self.client.get(self.endpoint.replace("/stop-proof", "/input"), headers=self.headers)
        self.assertIs(status.json()["stop_proof_required"], True)

    def test_rejects_bearer_failure_and_validly_signed_wrong_bindings(self):
        self.assertEqual(self.client.post(self.endpoint, json=signed(self.tid)).status_code, 403)
        for changes in (
            {"brand_id": "other-brand"}, {"application_id": "other-app"}, {"store_id": "other-shop"},
            {"execution_id": "other-execution"}, {"local_run_id": "other-run"}, {"input_sha256": "9" * 64},
            {"fencing_token": 3}, {"resource_generation": True}, {"active_operations": 1},
            {"control_channel": "OPEN"}, {"stopped_at": "1999-01-01T00:00:00Z"},
            {"stopped_at": "2999-01-01T00:00:00Z"}, {"key_id": "other-signer"},
        ):
            with self.subTest(changes=changes):
                res = self.client.post(self.endpoint, headers=self.headers, json=signed(self.tid, **changes))
                self.assertEqual(res.status_code, 422)
        forged = {**signed(self.tid), "signature": "2" * 64}
        self.assertEqual(self.client.post(self.endpoint, headers=self.headers, json=forged).status_code, 422)
        self.assertEqual(self.core.requests, [])

    def test_no_certification_without_verified_archive_or_configured_trust(self):
        self.workspace.state.snapshot = lambda _task: {**ARCHIVE, "state": "PENDING"}
        res = self.client.post(self.endpoint, headers=self.headers, json=signed(self.tid))
        self.assertEqual(res.status_code, 409)
        self.workspace.stop_proof_verifier = StopProofVerifier({})
        res = self.client.post(self.endpoint, headers=self.headers, json=signed(self.tid))
        self.assertEqual(res.status_code, 503)
        self.assertEqual(self.core.requests, [])

    def test_ack_mismatch_and_bounded_input(self):
        self.core.invalid_reply = True
        res = self.client.post(self.endpoint, headers=self.headers, json=signed(self.tid))
        self.assertEqual(res.status_code, 503)
        res = self.client.post(self.endpoint, headers=self.headers, content=b"x" * 4097)
        self.assertEqual(res.status_code, 413)
        res = self.client.post(self.endpoint, headers=self.headers, content='{"payload":{},"payload":{}}')
        self.assertEqual(res.status_code, 422)

    def test_invalid_trust_config_cannot_reuse_workload_credential(self):
        key = urlsafe_b64encode(KEY).decode("ascii").rstrip("=")
        key_var = "OPS_P4_TEST_STOP_PROOF_SECRET"
        trust = {"key_id": "fixture-tool-key", "brand_id": BRAND, "application_id": APP,
                 "store_id": SHOP, "secret_env": key_var}
        # Clearing the process environment can drop empty Windows variables used by later subprocesses.
        with patch("os.environ", {"OPS_P4_STOP_PROOF_TRUST_JSON": json.dumps([trust]), key_var: key}):
            self.assertTrue(configured_stop_proof_verifier(ASSEMBLY).supports(ASSEMBLY[0]))
            with self.assertRaisesRegex(ValueError, "STOP_PROOF_SECRET_REUSE"):
                configured_stop_proof_verifier(ASSEMBLY, blocked_credentials={key})


class CoreProofTransportTests(unittest.TestCase):
    def test_credential_scope_and_renewal_preserve_the_same_proof(self):
        calls = []
        scope = {"brand_id": BRAND, "application_id": APP, "module_id": "P4", "task_id": "fixture-task"}
        proof = {"execution_id": "fixture-execution", "proof_sha256": "a" * 64}
        expires = (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()

        def core(request):
            body = json.loads(request.content)
            calls.append((request.url.path, request.headers["Authorization"], body))
            if request.url.path.endswith("/service-credentials"):
                self.assertEqual(body, scope)
                self.assertEqual(request.headers["Authorization"], "Bearer isolated-workload")
                return httpx.Response(200, json={"access_token": "isolated-task-" + str(len(calls)),
                                                 "token_type": "Bearer", "expires_at": expires})
            self.assertTrue(request.url.path.endswith("/service-review-closures/fixture-task"))
            if len(calls) == 2:
                return httpx.Response(401, json={"error": {"code": "UNAUTHENTICATED"}})
            return httpx.Response(200, json={"task_id": "fixture-task", **proof})

        transport = CoreServiceFileTransport("https://core.invalid", lambda: "isolated-workload",
                                             http_transport=httpx.MockTransport(core))
        self.addCleanup(transport.close)
        self.assertEqual(transport.certify_review_stop(scope, proof), {"task_id": "fixture-task", **proof})
        self.assertEqual(calls[1][2], calls[3][2])
        self.assertNotEqual(calls[1][1], calls[3][1])


class PortableToolStartupTests(unittest.TestCase):
    @staticmethod
    def assignment(task):
        return {**task, "payload_ref": task["task_id"], "execution_target": "EMPLOYEE_AGENT",
                "protocol_version": "1.1-draft.1", "source_application": "ops-p4-review",
                "message_type": "EXECUTION_ASSIGNMENT", "lease_id": "fixture-lease", "fencing_token": 2}

    @staticmethod
    def remote(task):
        def http(request):
            if request.method == "POST" and request.url.path.endswith("/progress"):
                return httpx.Response(200, json=json.loads(request.content))
            assert request.method == "GET" and request.url.path.endswith("/input"), request.url.path
            return httpx.Response(200, json=task)

        return httpx.Client(base_url="https://p4.invalid", transport=httpx.MockTransport(http), headers={
            "X-P4-Resource-Id": "fixture-resource", "X-P4-Resource-Generation": "1",
        })

    def test_existing_bape_v24_cannot_start_portable_work_without_trust_and_capability(self):
        task = {"task_id": "fixture-task", "execution_id": "fixture-execution", "brand_id": "fixture-bape",
                "application_id": "p4-bape-price-verification", "shop_id": "fixture-store",
                "tool": "bape", "standard_sha256": "b" * 64,
                "parameters": {"mapping": {"grain": "PLU", "sheet": "Prices", "code_column": 1,
                                           "price_column": 2, "header_row": 1}}}
        calls = []

        def local(request):
            calls.append((request.method, request.url.path))
            self.assertEqual((request.method, request.url.path), ("GET", "/api/v1/brands/BAPE/prices/status"))
            return httpx.Response(200, json={"brand_code": "BAPE", "store_id": "fixture-store",
                                             "capabilities": {"catalog_export_verification": True}})

        for trusted, code, expected_calls in (
            (False, "P4_STOP_PROOF_TRUST_UNAVAILABLE", 0),
            (True, "BAPE_STOP_PROOF_CAPABILITY_UNAVAILABLE", 1),
        ):
            task["stop_proof_required"] = trusted
            with self.remote(task) as remote, httpx.Client(
                base_url="http://127.0.0.1:8734", transport=httpx.MockTransport(local),
            ) as client, self.assertRaisesRegex(ExecutionReconciliationRequired, code):
                run_bape_assignment(remote, client, self.assignment(task), verify_lease=lambda: None, portable=True)
            self.assertEqual(len(calls), expected_calls)

    def test_anf_binds_scope_when_creating_the_local_run(self):
        shop = "ANF0S01"
        task = {"task_id": "fixture-task", "execution_id": "fixture-execution", "brand_id": BRAND,
                "application_id": APP, "shop_id": shop, "tool": "anf", "brand": "ANF",
                "execution_contract": "af-hco-review-v1", "operation": "activity_review",
                "standard_sha256": "b" * 64, "stop_proof_required": True,
                "parameters": {"workbook_id": "fixture-book", "activity_id": "P123", "sheets": ["one"]}}
        seen = []

        class TestStopsAtCreate(Exception):
            pass

        def local(request):
            seen.append(request.url.path)
            if request.url.path == "/api/p4-stop-receipts/capabilities":
                return httpx.Response(200, json={"scopes": [{"brand_id": BRAND, "store_id": shop}]})
            if request.url.path == "/api/p4-standards/fixture-book":
                return httpx.Response(200, json={"standard_sha256": task["standard_sha256"]})
            self.assertEqual(request.url.path, "/api/reviews")
            self.assertEqual(json.loads(request.content)["p4_execution"], {
                "task_id": "fixture-task", "execution_id": "fixture-execution", "brand_id": BRAND,
                "application_id": APP, "store_id": shop, "input_sha256": "b" * 64,
                "lease_id": "fixture-lease", "fencing_token": 2, "resource_id": "fixture-resource",
                "resource_generation": 1,
            })
            raise TestStopsAtCreate

        with TemporaryDirectory() as temp, self.remote(task) as remote, httpx.Client(
            base_url="http://127.0.0.1:8734", transport=httpx.MockTransport(local),
        ) as client, self.assertRaises(TestStopsAtCreate):
            run_af_hco_review_assignment(remote, client, {**self.assignment(task), "task_type": "review"}, verify_lease=lambda: None,
                               journal=Path(temp) / "original.json", portable=True)
        self.assertEqual(seen, ["/api/p4-stop-receipts/capabilities", "/api/p4-standards/fixture-book", "/api/reviews"])
