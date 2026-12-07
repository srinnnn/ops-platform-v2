import json
import threading
import unittest
import os
from unittest.mock import patch
import tempfile
from pathlib import Path
from urllib.request import Request, urlopen
from urllib.error import HTTPError
from mock_core_http import create_server, VALIDATOR
from local_transport import LocalMockTransport
from execution_contract import validator, validate_assignment, make_report
from network_runtime import MockRuntime, TransportUnavailable

class MockHTTPTests(unittest.TestCase):
    def setUp(self):
        self.server = create_server()
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base = "http://127.0.0.1:%d/api/core/v1/automation/" % self.server.server_port

    def tearDown(self):
        self.server.shutdown()
        self.thread.join()
        self.server.server_close()

    def post(self, path, body):
        request = Request(self.base + path, json.dumps(body).encode(), {"Content-Type": "application/json"})
        try:
            with urlopen(request, timeout=3) as response:
                return response.status, json.load(response)
        except HTTPError as exc:
            return exc.code, json.load(exc)

    def test_client_uses_same_core_assignment_through_renewal_and_report(self):
        client = LocalMockTransport("http://127.0.0.1:%d" % self.server.server_port)
        base = "/api/core/v1/automation"
        heartbeat = client.post(base + "/resources/synthetic-resource/heartbeats", {
            "resource_generation": 1, "runtime_version": "1.0.0", "expected_revision": 1,
            "event_id": "hb", "observed_at": "2026-01-01T00:00:00Z"})
        claim = client.post(base + "/resources/synthetic-resource/claims", {
            "resource_generation": 1, "expected_revision": heartbeat["revision"], "idempotency_key": "claim"})
        assigned = claim["assignment"]
        v = validator()
        validate_assignment(assigned, v)
        renewal = client.post(base + "/executions/synthetic-execution/lease-renewals", {
            "resource_id": "synthetic-resource", "resource_generation": 1,
            "lease_id": assigned["lease_id"], "fencing_token": assigned["fencing_token"],
            "expected_revision": claim["execution_revision"], "idempotency_key": "renew"})
        report = make_report(assigned, v, "event-1", 1, "WAITING_FOR_USER")
        path = base + "/executions/synthetic-execution/events"
        receipt = client.post(path, report)
        self.assertEqual(receipt["execution_revision"], renewal["revision"] + 1)
        self.assertTrue(client.post(path, report)["duplicate"])

    def test_claim_renew_report_expiry(self):
        heartbeat_body = {"resource_generation": 1, "runtime_version": "1.0.0", "expected_revision": 1, "event_id": "heartbeat", "observed_at": "2026-01-01T00:00:00Z"}
        self.assertEqual(self.post("resources/synthetic-resource/claims", {"resource_generation": 1, "expected_revision": 1, "idempotency_key": "before"})[1]["error"]["code"], "RESOURCE_NOT_READY")
        status, heartbeat = self.post("resources/synthetic-resource/heartbeats", heartbeat_body)
        self.assertEqual(status, 200)
        self.assertEqual(self.post("resources/synthetic-resource/heartbeats", heartbeat_body)[1], heartbeat)
        changed = dict(heartbeat_body, observed_at="2026-01-02T00:00:00Z")
        self.assertEqual(self.post("resources/synthetic-resource/heartbeats", changed)[0], 409)
        claim_body = {"resource_generation": 1, "expected_revision": heartbeat["revision"], "idempotency_key": "claim"}
        status, claim = self.post("resources/synthetic-resource/claims", claim_body)
        self.assertEqual(status, 200)
        VALIDATOR.validate(claim["assignment"])
        self.assertEqual(self.post("resources/synthetic-resource/claims", claim_body)[1], claim)
        self.assertEqual(self.post("resources/synthetic-resource/claims", dict(claim_body, expected_revision=claim["resource_revision"], idempotency_key="other"))[1]["error"]["code"], "LEASE_CONFLICT")
        renew = {"resource_id": "synthetic-resource", "resource_generation": 1, "lease_id": "synthetic-lease", "fencing_token": 1, "expected_revision": 2, "idempotency_key": "renew"}
        first_renew = self.post("executions/synthetic-execution/lease-renewals", renew)
        self.assertEqual(first_renew[0], 200)
        self.assertEqual(self.post("executions/synthetic-execution/lease-renewals", renew), first_renew)
        event = dict(claim["assignment"], message_type="EXECUTION_REPORT", event_id="event-1", event_revision=1, status="RUNNING", progress=1, result_ref=None, error_code=None)
        self.assertFalse(self.post("executions/synthetic-execution/events", event)[1]["duplicate"])
        self.assertTrue(self.post("executions/synthetic-execution/events", event)[1]["duplicate"])
        event["progress"] = 2
        self.assertEqual(self.post("executions/synthetic-execution/events", event)[0], 409)
        self.server.core.expires = 0
        self.assertEqual(self.post("executions/synthetic-execution/lease-renewals", renew)[0], 503)
        late = dict(event, event_id="late", event_revision=2, status="RUNNING")
        status, receipt = self.post("executions/synthetic-execution/events", late)
        self.assertEqual(status, 200)
        self.assertTrue(receipt["business_validation_required"])
        self.assertEqual(self.server.core.state, "OUTCOME_UNKNOWN")
        self.assertEqual(self.server.core.events["late"][0], late)

    def test_empty_revoked_and_no_task_creation(self):
        self.server.core.empty = True
        _, heartbeat = self.post("resources/synthetic-resource/heartbeats", {"resource_generation": 1, "runtime_version": "1.0.0", "expected_revision": 1, "event_id": "hb", "observed_at": "2026-01-01T00:00:00Z"})
        _, result = self.post("resources/synthetic-resource/claims", {"resource_generation": 1, "expected_revision": heartbeat["revision"], "idempotency_key": "x"})
        self.assertIsNone(result["assignment"])
        self.assertEqual(self.post("executions", {"script": "bad"})[0], 404)
        self.server.core.revoked = True
        self.assertEqual(self.post("resources/synthetic-resource/claims", {})[0], 403)

    def test_persistent_restart_replays_receipts(self):
        self.server.shutdown()
        self.thread.join()
        self.server.server_close()
        with tempfile.TemporaryDirectory() as folder:
            state = Path(folder) / "synthetic.db"
            def restart():
                self.server = create_server(state_file=state)
                self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
                self.thread.start()
                self.base = "http://127.0.0.1:%d/api/core/v1/automation/" % self.server.server_port
            restart()
            hb = {"resource_generation": 1, "runtime_version": "1.0.0", "expected_revision": 1, "event_id": "hb", "observed_at": "2026-01-01T00:00:00Z"}
            heartbeat = self.post("resources/synthetic-resource/heartbeats", hb)
            claim_body = {"resource_generation": 1, "expected_revision": heartbeat[1]["revision"], "idempotency_key": "claim"}
            claim = self.post("resources/synthetic-resource/claims", claim_body)
            event = dict(claim[1]["assignment"], message_type="EXECUTION_REPORT", event_id="event", event_revision=1, status="RUNNING", progress=1, result_ref=None, error_code=None)
            receipt = self.post("executions/synthetic-execution/events", event)
            self.server.shutdown()
            self.thread.join()
            self.server.server_close()
            restart()
            self.assertEqual(self.post("resources/synthetic-resource/heartbeats", hb), heartbeat)
            self.assertEqual(self.post("resources/synthetic-resource/claims", claim_body), claim)
            replay = self.post("executions/synthetic-execution/events", event)
            self.assertEqual(replay[1]["receipt_id"], receipt[1]["receipt_id"])
            self.assertTrue(replay[1]["duplicate"])
            self.assertEqual(self.server.core.state, "RUNNING")
            self.server.core.expires = 0
            late = dict(event, event_id="late", event_revision=2)
            self.assertTrue(self.post("executions/synthetic-execution/events", late)[1]["business_validation_required"])
            self.server.shutdown()
            self.thread.join()
            self.server.server_close()
            restart()
            self.assertEqual(self.server.core.state, "OUTCOME_UNKNOWN")
            self.assertTrue(self.post("executions/synthetic-execution/events", late)[1]["duplicate"])
            self.server.shutdown()
            self.thread.join()
            self.server.server_close()
        self.server = create_server()
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def test_foreign_state_file_not_overwritten(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "foreign.db"
            path.write_bytes(b"not a synthetic database")
            with self.assertRaises(Exception):
                create_server(state_file=path)
            self.assertEqual(path.read_bytes(), b"not a synthetic database")

    def test_failed_initialization_does_not_publish_empty_database(self):
        with tempfile.TemporaryDirectory() as folder:
            state = Path(folder) / "core.db"
            original = os.rename
            calls = []
            def fail_database_link(src, dst):
                calls.append(dst)
                if len(calls) == 2:
                    raise OSError("synthetic failure")
                return original(src, dst)
            with patch("mock_core_http.os.rename", side_effect=fail_database_link):
                with self.assertRaises(OSError):
                    create_server(state_file=state)
            self.assertFalse(state.exists())
            server = create_server(state_file=state)
            server.server_close()

    def test_failed_lock_initialization_and_foreign_empty_lock(self):
        with tempfile.TemporaryDirectory() as folder:
            state = Path(folder) / "core.db"
            lock = Path(str(state) + ".lock")
            with patch("mock_core_http.os.rename", side_effect=OSError("synthetic failure")):
                with self.assertRaises(OSError):
                    create_server(state_file=state)
            self.assertFalse(lock.exists())
            lock.write_bytes(b"")
            with self.assertRaises(ValueError):
                create_server(state_file=state)
            self.assertEqual(lock.read_bytes(), b"")

    def test_save_failure_stops_in_memory_service_until_restart(self):
        with tempfile.TemporaryDirectory() as folder:
            state = Path(folder) / "core.db"
            server = create_server(state_file=state)
            core = server.core
            path = "/api/core/v1/automation/resources/synthetic-resource/heartbeats"
            body = {"resource_generation": 1, "runtime_version": "1.0.0", "expected_revision": 1,
                    "event_id": "hb", "observed_at": "2026-01-01T00:00:00Z"}
            with patch.object(core, "_save", side_effect=OSError("synthetic failure")):
                with self.assertRaises(OSError):
                    core.handle(path, body)
            with self.assertRaises(RuntimeError):
                core.handle(path, body)
            server.server_close()
            reopened = create_server(state_file=state)
            try:
                self.assertEqual(reopened.core.revision, 1)
                self.assertEqual(reopened.core.handle(path, body)[0], 200)
            finally:
                reopened.server_close()

    def test_client_reconnects_after_persistent_mock_restart(self):
        with tempfile.TemporaryDirectory() as folder:
            state_path = Path(folder) / "core.db"
            server = create_server(state_file=state_path)
            port = server.server_port
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            client = MockRuntime("http://127.0.0.1:%d" % port, Path(folder) / "client.db", timeout=1)
            try:
                self.assertEqual(client.heartbeat()["revision"], 2)
                server.shutdown()
                thread.join()
                server.server_close()
                with self.assertRaises(TransportUnavailable):
                    client.heartbeat()
                server = create_server(port=port, state_file=state_path)
                thread = threading.Thread(target=server.serve_forever, daemon=True)
                thread.start()
                self.assertEqual(client.resume()["revision"], 3)
                self.assertFalse(client.status()["blocked"])
            finally:
                client.close()
                server.shutdown()
                thread.join()
                server.server_close()

if __name__ == "__main__":
    unittest.main()
