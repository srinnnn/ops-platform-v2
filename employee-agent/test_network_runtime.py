import json
import sqlite3
import tempfile
import threading
import unittest
import urllib.error
import subprocess
import sys
import time
from pathlib import Path

from mock_core_http import create_server
from network_runtime import MockRuntime, OutcomeUnknown, TransportUnavailable, database


class NetworkTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.server = create_server()
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.cleanup_server)
        self.origin = "http://127.0.0.1:%d" % self.server.server_port
        self.path = Path(self.tmp.name) / "state.db"
        self.client = MockRuntime(self.origin, self.path)
        self.addCleanup(self.client.close)

    def reopen(self):
        self.client.close()
        self.client = MockRuntime(self.origin, self.path)
        self.addCleanup(self.client.close)
        return self.client

    def cleanup_server(self):
        self.server.shutdown()
        self.thread.join()
        self.server.server_close()

    def test_lost_claim_receipt_replays_same_request_after_restart(self):
        self.client.heartbeat()
        original = self.client.transport.post
        def lost(path, body):
            original(path, body)
            raise urllib.error.URLError("simulated lost response")
        self.client.transport.post = lost
        with self.assertRaises(TransportUnavailable):
            self.client.claim()
        reopened = self.reopen()
        result = reopened.resume()
        self.assertEqual(result["assignment"]["task_type"], "synthetic-noop")
        self.assertEqual(len(self.server.core.claim_keys), 1)
        self.assertEqual(reopened.report("RUNNING")["duplicate"], False)

    def test_lost_running_receipt_after_restart_requires_reconciliation(self):
        self.client.heartbeat()
        self.client.claim()
        original = self.client.transport.post
        def lost(path, body):
            original(path, body)
            raise urllib.error.URLError("simulated lost response")
        self.client.transport.post = lost
        with self.assertRaises(TransportUnavailable):
            self.client.report("RUNNING")
        reopened = self.reopen()
        self.assertTrue(reopened.status()["blocked"])
        self.assertEqual(reopened.status()["last_status"], "OUTCOME_UNKNOWN")
        with self.assertRaises(OutcomeUnknown):
            reopened.resume()
        self.assertEqual(len(self.server.core.events), 1)

    def test_lost_waiting_receipt_replays_same_event_after_restart(self):
        self.client.heartbeat()
        self.client.claim()
        original = self.client.transport.post
        def lost(path, body):
            original(path, body)
            raise urllib.error.URLError("simulated lost response")
        self.client.transport.post = lost
        with self.assertRaises(TransportUnavailable):
            self.client.report("WAITING_FOR_USER")
        reopened = self.reopen()
        self.assertTrue(reopened.resume()["duplicate"])
        self.assertEqual(reopened.status()["last_status"], "WAITING_FOR_USER")
        self.assertEqual(len(self.server.core.events), 1)

    def test_concurrent_heartbeats_use_current_revision(self):
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: self.client.heartbeat(), range(2)))
        self.assertEqual(sorted(x["revision"] for x in results), [2, 3])
        self.assertFalse(self.client.status()["blocked"])

    def test_auth_expired_never_has_usable_lease(self):
        self.client.heartbeat()
        self.client.claim()
        self.client.report("AUTH_EXPIRED", error_code="AUTH_EXPIRED")
        self.assertFalse(self.client.lease_usable())

    def test_expired_and_stale_fence_block(self):
        self.client.heartbeat()
        self.client.claim()
        with database(self.path) as db:
            raw = db.execute("SELECT assignment FROM state").fetchone()[0]
            assignment = json.loads(raw)
            assignment["fencing_token"] = 2
            db.execute("UPDATE state SET assignment=?", (json.dumps(assignment),))
        with self.assertRaises(OutcomeUnknown):
            self.client.renew()
        with self.assertRaises(OutcomeUnknown):
            self.reopen().resume()

    def test_expired_lease_blocks_replay(self):
        self.client.heartbeat()
        self.client.claim()
        self.server.core.expires = 0
        with self.assertRaises(OutcomeUnknown):
            self.client.renew()
        with self.assertRaises(OutcomeUnknown):
            self.reopen().claim()

    def test_single_instance_and_close(self):
        command = "from network_runtime import MockRuntime; import sys; MockRuntime(sys.argv[1],sys.argv[2])"
        result = subprocess.run([sys.executable, "-c", command, self.origin, str(self.path)], capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("another runtime", result.stderr)
        self.client.close()
        for method in (self.client.status, self.client.resume, self.client.heartbeat, self.client.claim, self.client.renew):
            with self.assertRaises(RuntimeError):
                method()
        with self.assertRaises(RuntimeError):
            self.client.report("RUNNING")

    def test_invalid_assignment_blocks_persistently(self):
        self.client.heartbeat()
        original = self.client.transport.post
        def corrupted(path, body):
            response = original(path, body)
            response["assignment"]["task_type"] = "unexpected"
            return response
        self.client.transport.post = corrupted
        with self.assertRaises(OutcomeUnknown):
            self.client.claim()
        self.assertTrue(self.reopen().status()["blocked"])
        self.assertEqual(self.client.status()["pending"]["kind"], "claim")
        with self.assertRaises(OutcomeUnknown):
            self.client.claim()

    def test_status_is_persisted(self):
        self.client.heartbeat()
        self.client.claim()
        self.assertEqual(self.client.status()["last_status"], "CLAIMED")
        self.client.report("WAITING_FOR_USER")
        self.assertEqual(self.reopen().status()["last_status"], "WAITING_FOR_USER")
        self.client.report("CANCELLED")
        self.assertEqual(self.reopen().status()["last_status"], "CANCELLED")

    def test_running_restart_is_unknown(self):
        self.client.heartbeat()
        self.client.claim()
        self.assertTrue(self.client.lease_usable())
        self.client.report("RUNNING")
        client = self.reopen()
        self.assertEqual(client.status()["last_status"], "OUTCOME_UNKNOWN")
        self.assertTrue(client.status()["blocked"])
        self.assertFalse(client.lease_usable())

    def test_invalid_renewal_response_blocks(self):
        self.client.heartbeat()
        self.client.claim()
        original = self.client.transport.post
        def corrupt(path, body):
            response = original(path, body)
            response["fencing_token"] = 999
            return response
        self.client.transport.post = corrupt
        with self.assertRaises(OutcomeUnknown):
            self.client.renew()
        self.assertTrue(self.reopen().status()["blocked"])
        self.assertFalse(self.client.lease_usable())

    def test_wrong_execution_in_renewal_blocks(self):
        self._bad_renewal("execution_id", "wrong")

    def test_expired_renewal_response_blocks(self):
        self._bad_renewal("lease_expires_at", "2020-01-01T00:00:00Z")

    def _bad_renewal(self, field, value):
        self.client.heartbeat()
        self.client.claim()
        original = self.client.transport.post
        def corrupt(path, body):
            response = original(path, body)
            response[field] = value
            return response
        self.client.transport.post = corrupt
        with self.assertRaises(OutcomeUnknown):
            self.client.renew()
        self.assertTrue(self.reopen().status()["blocked"])
        self.assertFalse(self.client.lease_usable())

    def test_resume_and_new_send_are_serialized(self):
        self.client.heartbeat()
        original = self.client.transport.post
        def lost(path, body):
            raise urllib.error.URLError("offline")
        self.client.transport.post = lost
        with self.assertRaises(TransportUnavailable):
            self.client.claim()
        entered = threading.Event()
        release = threading.Event()
        def delayed(path, body):
            entered.set()
            release.wait(3)
            return original(path, body)
        self.client.transport.post = delayed
        errors = []
        first = threading.Thread(target=lambda: self._capture(errors, self.client.resume))
        second = threading.Thread(target=lambda: self._capture(errors, self.client.resume))
        first.start()
        self.assertTrue(entered.wait(3))
        second.start()
        time.sleep(0.1)
        self.assertTrue(second.is_alive())
        release.set()
        first.join(3)
        second.join(3)
        self.assertFalse(errors)
        self.assertEqual(len(self.server.core.claim_keys), 1)
        self.assertIsNone(self.client.status()["pending"])

    @staticmethod
    def _capture(errors, callback):
        try:
            callback()
        except Exception as exc:
            errors.append(exc)

if __name__ == "__main__":
    unittest.main()
