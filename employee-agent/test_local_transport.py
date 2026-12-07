import json
import threading
import unittest
import urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from local_transport import CoreDeviceTransport, LocalMockTransport
from execution_contract import validator, make_report, validate_assignment
from test_execution_contract import assignment
from datetime import datetime, timezone


class CoreFixture(BaseHTTPRequestHandler):
    events = {}

    def log_message(self, *args):
        pass

    def do_POST(self):
        size = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(size))
        if self.path.endswith("/heartbeats"):
            output = {"resource_id": "resource", "resource_generation": 1, "revision": 2, "state": "READY"}
        elif self.path.endswith("/claims"):
            output = {"assignment": assignment(), "resource_revision": 3, "execution_revision": 2,
                      "lease_expires_at": "2026-12-31T23:00:00Z"}
        elif self.path.endswith("/events"):
            validator().validate(body)
            previous = self.events.get(body["event_id"])
            if previous is not None and previous != body:
                self.send_error(409)
                return
            self.events[body["event_id"]] = body
            output = {"event_id": body["event_id"], "duplicate": previous is not None, "execution_revision": 3}
        else:
            self.send_error(404)
            return
        data = json.dumps(output).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class TransportTests(unittest.TestCase):
    def test_loopback_exchange_uses_envelope_and_replays_same_event(self):
        CoreFixture.events = {}
        server = ThreadingHTTPServer(("127.0.0.1", 0), CoreFixture)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            client = LocalMockTransport("http://127.0.0.1:" + str(server.server_port))
            base = "/api/core/v1/automation"
            heart = client.post(base + "/resources/resource/heartbeats", {"resource_generation": 1, "expected_revision": 1,
                                "event_id": "heartbeat", "runtime_version": "1.0.0", "observed_at": "2026-06-01T00:00:00Z"})
            claim = client.post(base + "/resources/resource/claims", {"resource_generation": 1,
                                "expected_revision": heart["revision"], "idempotency_key": "claim"})
            item = claim["assignment"]
            v = validator()
            validate_assignment(item, v, datetime(2026, 6, 1, tzinfo=timezone.utc))
            report = make_report(item, v, "event-1", 1, "WAITING_FOR_USER")
            path = base + "/executions/synthetic-execution/events"
            self.assertFalse(client.post(path, report)["duplicate"])
            self.assertTrue(client.post(path, report)["duplicate"])
            changed = dict(report, progress=1)
            with self.assertRaises(urllib.error.HTTPError) as raised:
                client.post(path, changed)
            self.assertEqual(raised.exception.code, 409)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_external_origin_is_not_allowed(self):
        for origin in ["http://example.com:80", "https://127.0.0.1:443", "http://localhost:80", "http://127.0.0.1:80/path"]:
            with self.assertRaises(ValueError):
                LocalMockTransport(origin)

    def test_device_origin_and_credential_must_be_explicit_and_valid(self):
        for origin in ("http://127.0.0.1:8000", "https://user@core.invalid", "https://core.invalid/tasks",
                       "https://core.invalid?task=other", "https://core.invalid\\@other.invalid", "https://core.invalid\n"):
            with self.subTest(origin=origin), self.assertRaises(ValueError):
                CoreDeviceTransport(origin, "synthetic-device", "resource")
        for credential in ("", "synthetic\r\nInjected: bad", "synthetic token"):
            with self.assertRaises(ValueError):
                CoreDeviceTransport("https://127.0.0.1:8000", credential, "resource")

    def test_device_cannot_send_credential_to_other_resource_or_registration(self):
        client = CoreDeviceTransport("https://127.0.0.1:8000", "synthetic-device", "own-resource")
        base = "/api/core/v1/automation/"
        for path in (base + "resources", base + "resources/other/claims", base + "executions",
                     base + "executions/id/closure-evidence", base + "executions/id/events?different=1"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                client.post(path, {})
