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
        }
        for result in (True, ExecutionReconciliationRequired("needs confirmation")):
            with TemporaryDirectory() as directory, patch("p4.pilot_worker.Worker") as worker:
                step = worker.return_value.step
                if isinstance(result, Exception):
                    step.side_effect = result
                else:
                    step.return_value = result
                serve_pilot_device(
                    Path(directory), LOCAL_ORIGIN, ImmediatePoll(), config=config,
                    task_id=SCOPE["task_id"], expires_at=datetime.now(timezone.utc) + timedelta(minutes=2),
                )
                step.assert_called_once_with()
                self.assertEqual(worker.call_args.kwargs["task_id"], SCOPE["task_id"])
        with TemporaryDirectory() as directory, patch("p4.pilot_worker.Worker") as worker:
            serve_pilot_device(
                Path(directory), LOCAL_ORIGIN, ImmediatePoll(), config=config,
                task_id=SCOPE["task_id"], expires_at=datetime.now(timezone.utc) - timedelta(seconds=1),
            )
            worker.return_value.step.assert_not_called()
