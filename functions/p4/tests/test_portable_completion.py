from copy import deepcopy
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import httpx

from p4.platform import digest
from p4.web_device_worker import ExecutionReconciliationRequired, Worker, persist


ASSIGNMENT = {
    "brand_id": "fixture-brand", "application_id": "p4-anf-hco-review", "task_id": "fixture-task",
    "execution_id": "fixture-execution", "lease_id": "fixture-lease", "fencing_token": 3,
}
REPORT = {
    "task_id": ASSIGNMENT["task_id"], "execution_id": ASSIGNMENT["execution_id"],
    "result_id": "fixture-result", "result_sha256": "6" * 64,
}
P4_RESULT = {
    **ASSIGNMENT, "state": "COMPLETED", "result_receipt": REPORT,
    "result": {"output_size": 314, "output_sha256": "e" * 64},
    "file_archive": {
        "state": "VERIFIED",
        "output": {
            "state": "VERIFIED",
            "files": [{"file_id": "fixture-file", "size": 314, "sha256": "e" * 64}],
        },
    },
}


class CompletionTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.journal = Path(directory.name) / "assignment.json"
        persist(self.journal, {"assignment": ASSIGNMENT, "report": REPORT})
        self.events = []
        self.closures = []
        self.readbacks = 0
        self.final_lease_current = True
        self.final_state = "EXECUTION_COMPLETED"
        self.closure_state = "CLEANUP_PENDING"
        self.lose_final_event = False
        self.lose_closure_response = False
        self.result = deepcopy(P4_RESULT)
        self.waiting_stop_confirmation = False
        self.signed_receipt_requests = []
        self.proof_certifications = []
        self.certification_interrupted = False
        self.final_closure_state = ""

    def handler(self, request):
        if request.method == "GET":
            self.assertEqual(request.url.path, "/api/p4/v1/tasks/fixture-task/input")
            self.assertEqual(request.headers["X-P4-Execution-Id"], ASSIGNMENT["execution_id"])
            self.assertEqual(request.headers["X-P4-Lease-Id"], ASSIGNMENT["lease_id"])
            self.assertEqual(request.headers["X-P4-Fencing-Token"], "3")
            self.readbacks += 1
            return httpx.Response(200, json=self.result)

        body = json.loads(request.content)
        if request.url.path.endswith("/events"):
            index = body["event_revision"]
            self.events.append(index)
            if index in (3, 4):
                self.assertEqual(body["result_ref"], ASSIGNMENT["task_id"] if self.legacy else REPORT["result_id"])
            if index == 4 and self.lose_final_event:
                self.lose_final_event = False
                raise httpx.ReadTimeout("accepted before transport interruption")
            return httpx.Response(200, json={
                "event_id": body["event_id"], "execution_revision": index + 2,
                "business_validation_required": index == 4,
                "dispatch_state": self.final_state if index == 4 else body["status"],
                "lease_current": self.final_lease_current if index == 4 else True,
                "closure_state": self.final_closure_state if index == 4 else "",
            })
        if request.url.path == "/api/p4-stop-receipts":
            self.signed_receipt_requests.append(body)
            if self.waiting_stop_confirmation:
                self.waiting_stop_confirmation = False
                return httpx.Response(409, json={"message": "P4_STOP_NOT_CONFIRMED", "status": "UNKNOWN"})
            payload = {**body, "version": "P4_STOP_V1", "key_id": "fixture-signing-tool",
                       "stopped_at": "2026-11-25T01:00:00Z", "active_operations": 0,
                       "control_channel": "CLOSED"}
            return httpx.Response(200, json={"payload": payload, "signature": "c" * 64})
        if request.url.path == "/api/p4/v1/tasks/fixture-task/stop-proof":
            self.proof_certifications.append(body)
            if self.certification_interrupted:
                self.certification_interrupted = False
                raise httpx.ReadTimeout("certification committed before response interruption")
            return httpx.Response(200, json={"task_id": ASSIGNMENT["task_id"],
                                             "execution_id": ASSIGNMENT["execution_id"],
                                             "proof_sha256": digest(body), "state": "RECORDED"})
        if request.url.path.endswith("/closure-evidence"):
            self.closures.append(body)
            if self.lose_closure_response:
                self.lose_closure_response = False
                raise httpx.ReadTimeout("closure applied before transport interruption")
            return httpx.Response(200, json={
                "execution_id": ASSIGNMENT["execution_id"], "closure_state": self.closure_state,
            })
        self.fail(f"Unexpected request to {request.url.path}")

    def worker(self, *, portable=True):
        self.legacy = not portable

        def no_run(*args, **kwargs):
            self.fail("A saved business result must not rerun local review")

        client = httpx.Client(base_url="https://fixture.invalid", transport=httpx.MockTransport(self.handler))
        self.addCleanup(client.close)
        return Worker(
            client, client, client, "fixture-resource", 1, self.journal,
            scope=(ASSIGNMENT["brand_id"], ASSIGNMENT["application_id"]),
            task_id=ASSIGNMENT["task_id"] if portable else None, runner=no_run,
        )

    def test_mandatory_business_validation_can_reach_core_closure_check(self):
        with self.assertRaisesRegex(ExecutionReconciliationRequired, "P4_CLOSURE_REVIEW_PENDING"):
            self.worker().step()
        self.assertEqual(self.readbacks, 1)
        self.assertEqual(self.events, [2, 3, 4])
        self.assertEqual(self.closures, [{
            "resource_id": "fixture-resource", "resource_generation": 1,
            "lease_id": "fixture-lease", "fencing_token": 3,
            "expected_revision": 6, "idempotency_key": "fixture-task-close",
            "cleanup_state": "PENDING", "stop_evidence_ref": REPORT["result_id"],
            "cleanup_evidence_ref": REPORT["result_sha256"],
        }])
        saved = json.loads(self.journal.read_text("utf8"))
        self.assertEqual(saved["closure_reply"]["closure_state"], "CLEANUP_PENDING")
        self.assertEqual(saved["verified_output"]["file_id"], "fixture-file")
        with self.assertRaisesRegex(ExecutionReconciliationRequired, "P4_CLOSURE_REVIEW_PENDING"):
            self.worker().step()
        self.assertEqual(len(self.closures), 1)

    def test_readback_rejects_wrong_receipt_or_archive_hash(self):
        for result in (
            {**P4_RESULT, "execution_id": "different-execution"},
            {**P4_RESULT, "result_receipt": {**REPORT, "result_sha256": "0" * 64}},
            {**P4_RESULT, "result": {"output_size": 314, "output_sha256": "0" * 64}},
        ):
            self.result = result
            with self.subTest(result=result), self.assertRaises(ExecutionReconciliationRequired):
                self.worker().step()
        self.assertEqual(self.events, [])
        self.assertEqual(self.closures, [])

    def test_expired_or_unconfirmed_final_transition_does_not_send_closure(self):
        for state, current in (("OUTCOME_UNKNOWN", True), ("EXECUTION_COMPLETED", False)):
            persist(self.journal, {"assignment": ASSIGNMENT, "report": REPORT})
            self.final_state, self.final_lease_current = state, current
            with self.subTest(state=state, current=current), self.assertRaises(ExecutionReconciliationRequired):
                self.worker().step()
        self.assertEqual(self.closures, [])
        self.assertTrue(self.journal.exists())

    def test_lost_final_ack_replays_only_final_event(self):
        self.lose_final_event = True
        self.closure_state = "RECEIVED"
        with self.assertRaises(httpx.ReadTimeout):
            self.worker().step()
        self.assertTrue(self.worker().step())
        self.assertEqual(self.events, [2, 3, 4, 4])
        self.assertEqual(self.readbacks, 1)
        self.assertEqual(len(self.closures), 1)
        self.assertFalse(self.journal.exists())
        self.assertTrue(self.journal.with_name("closure-fixture-execution.json").exists())

    def test_lost_closure_ack_reuses_exact_payload(self):
        self.lose_closure_response = True
        self.closure_state = "RECEIVED"
        with self.assertRaises(httpx.ReadTimeout):
            self.worker().step()
        self.assertTrue(self.worker().step())
        self.assertEqual(self.readbacks, 1)
        self.assertEqual(self.events, [2, 3, 4])
        self.assertEqual(len(self.closures), 2)
        self.assertEqual(self.closures[0], self.closures[1])

    def test_legacy_reconciliation_and_http_scope_remain_compatible(self):
        with self.assertRaisesRegex(ExecutionReconciliationRequired, "EXECUTION_RECONCILIATION_REQUIRED"):
            self.worker(portable=False).step()
        self.assertEqual(self.readbacks, 0)
        self.assertEqual(self.events, [2, 3, 4])
        self.assertEqual(self.closures, [])

    def test_task_finish_waits_for_tool_proof_then_retries_committed_certification(self):
        self.result = {**P4_RESULT, "stop_proof_required": True, "shop_id": "fixture-shop",
                       "standard_sha256": "a" * 64}
        self.waiting_stop_confirmation = True
        self.certification_interrupted = True
        self.final_lease_current = False
        self.final_closure_state = "RECEIVED"
        with self.assertRaisesRegex(RuntimeError, "P4_STOP_NOT_CONFIRMED"):
            self.worker().step()
        self.assertEqual(self.events, [])
        self.assertEqual(self.proof_certifications, [])
        with self.assertRaises(httpx.ReadTimeout):
            self.worker().step()
        self.assertEqual(self.events, [])
        self.assertTrue(self.worker().step())
        self.assertEqual(len(self.signed_receipt_requests), 2)
        self.assertEqual(self.signed_receipt_requests[0], self.signed_receipt_requests[1])
        self.assertEqual(self.signed_receipt_requests[0]["local_run_id"], REPORT["result_id"])
        self.assertEqual(self.signed_receipt_requests[0]["input_sha256"], "a" * 64)
        self.assertEqual(len(self.proof_certifications), 2)
        self.assertEqual(self.proof_certifications[0], self.proof_certifications[1])
        self.assertEqual(self.events, [2, 3, 4])
        self.assertEqual(self.closures, [])
        self.assertFalse(self.journal.exists())

    def test_unverified_saved_result_does_not_accept_closed_state_without_current_lease(self):
        self.final_lease_current = False
        self.final_closure_state = "RECEIVED"
        with self.assertRaises(ExecutionReconciliationRequired):
            self.worker().step()
        self.assertEqual(self.signed_receipt_requests, [])
        self.assertEqual(self.proof_certifications, [])
        self.assertEqual(self.closures, [])
        self.assertTrue(self.journal.exists())
