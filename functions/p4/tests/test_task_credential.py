"""Synthetic HTTP boundary tests with the production Core lease client."""
from base64 import urlsafe_b64decode, urlsafe_b64encode
from hashlib import sha256
from p4.review_employee import _prepare_tool_signer
from contextlib import contextmanager
from datetime import datetime, timezone
import hmac
import json
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest

from fastapi.testclient import TestClient
import httpx

from p4.collection_schema import EXECUTION_CONTRACT
from p4.pilot import AF_HCO_PROFILE_SCOPES, create_pilot_app
from p4.stop_proof import StopProofVerifier, TrustedSigner, canonical
from p4.web_device_authority import CoreReviewDevices
from p4.web_device_worker import Worker, portable_stop_context


PROOF = b"A" * 43
AUTH = "Bearer p4s." + urlsafe_b64encode(sha256(b"ops-core/p4-review/session\x00" + PROOF).digest()).decode().rstrip("=")
ROOT = bytes(range(32))
APP = "p4-anf-hco-review"


@contextmanager
def setup_task(tmp_path, brand):
    bid, shop = AF_HCO_PROFILE_SCOPES[brand]
    row = dict(brand=brand, brand_id=bid, application_id=APP, shop_id=shop, tool="anf")
    lease = dict(resource_id="desktop", resource_generation=1, lease_id="lease", fencing_token=2)
    assignment = dict(brand_id=bid, application_id=APP, execution_id="execution", **lease)

    def core(req):
        assert req.url.path == "/api/core/v1/automation/executions/execution/lease-checks"
        if req.headers["Authorization"] != AUTH:
            return httpx.Response(403)
        if json.loads(req.content) != {k: v for k, v in assignment.items() if k != "execution_id"}:
            return httpx.Response(409)
        return httpx.Response(200, json={**assignment, "employee_id": "employee",
                                        "execution_target": "EMPLOYEE_AGENT"})

    devices = CoreReviewDevices("https://core.invalid", brand=bid, application=APP, transport=httpx.MockTransport(core))
    authority = SimpleNamespace(devices=lambda *_: devices)
    service = SimpleNamespace(certify_review_stop=lambda scope, body: {
        "task_id": scope["task_id"], "execution_id": body["execution_id"], "proof_sha256": body["proof_sha256"],
    })
    verifier = StopProofVerifier({"legacy": TrustedSigner((bid, APP, shop), ROOT)})
    app = create_pilot_app(tmp_path, authority, [row], service=service, stop_proof_verifier=verifier,
                           enrolled_review_profile=True)
    workspace = app.state.pilot
    workspace.state.snapshot = lambda _: {
        "state": "VERIFIED", "inputs": {"state": "VERIFIED"}, "output": {"state": "VERIFIED", "files": [
            {"file_id": "file", "size": 3, "sha256": "b" * 64},
        ]},
    }
    task = workspace.state.create("employee", "unique", {
        **row, "pilot": 1, "operation": "activity_review", "execution_contract": EXECUTION_CONTRACT,
        "standard_sha256": "a" * 64,
    })
    tid = assignment["task_id"] = task["task_id"]
    workspace.changes(tid, {"state": "QUEUED", "execution_id": "execution", "dispatch_issued_at": "2020-01-01T00:00:00Z"})
    with TestClient(app) as client:
        client.headers.update({"Authorization": AUTH, "X-P4-Resource-Id": "desktop",
                               "X-P4-Resource-Generation": "1", **Worker.lease_headers(assignment)})
        yield client, workspace, assignment, f"/api/p4/v1/tasks/{tid}/"


def issue_and_certify(setup_task):
    client, workspace, assignment, path = setup_task
    current = client.get(path + "input").raise_for_status().json()
    response = client.post(path + "stop-credential", content=PROOF).raise_for_status()
    assert response.headers["cache-control"] == "no-store"
    issued = response.json()
    assert set(issued) == {"key_id", "key", "scope"}
    assert issued["scope"] == portable_stop_context(client, assignment, current)
    assert re.fullmatch(r"task-v1-[0-9a-f]{64}", issued["key_id"])
    assert re.fullmatch(r"[A-Za-z0-9_-]{43}", issued["key"])
    tool = SimpleNamespace(stop_signers={})
    def exchange(request):
        assert request.url.path == path + "stop-credential"
        assert request.headers["Authorization"] == AUTH
        return client.post(path + "stop-credential", content=request.content, headers=request.headers)
    grant = (PROOF.decode(), "desktop", 1, AUTH.split()[1])
    context = portable_stop_context(client, assignment, current)
    assert _prepare_tool_signer(tool, "https://testserver", current, grant, context,
                                httpx.MockTransport(exchange)) is None
    brand = current["brand"].lower()
    assert set(tool.stop_signers) == {brand}
    key = tool.stop_signers[brand][2]
    assert key == urlsafe_b64decode(issued["key"] + "=")
    for tampered in (dict(issued, scope={**context, "resource_id": "other"}),
                     dict(issued, key_id="task-v1-" + "0"*64), dict(issued, key="broken")):
        unused = SimpleNamespace(stop_signers={})
        try:
            _prepare_tool_signer(unused, "https://testserver", current, grant, context,
                                 httpx.MockTransport(lambda req: httpx.Response(200, json=tampered)))
        except ValueError as error:
            assert str(error) == "ANF_TASK_CREDENTIAL_UNAVAILABLE"
        else:
            raise AssertionError("unexpected credential accepted")
        assert not unused.stop_signers
    assert len(key) == 32 and key != ROOT
    assert client.post(path + "stop-credential", content=PROOF).json() == issued
    workspace.changes(assignment["task_id"], {
        "result_receipt": {"result_id": "run", "result_sha256": "c" * 64},
        "result": {"complete": True, "output_sha256": "b" * 64, "output_size": 3},
    })
    assert client.post(path + "stop-credential", content=PROOF).status_code == 409

    def certify(**updates):
        payload = dict(issued["scope"], key_id=issued["key_id"], version="P4_STOP_V1", local_run_id="run",
                       active_operations=0, control_channel="CLOSED", stopped_at=datetime.now(timezone.utc).isoformat())
        payload.update(updates)
        proof = {"payload": payload, "signature": hmac.digest(key, canonical(payload), "sha256").hex()}
        return client.post(path + "stop-proof", json=proof).status_code

    for update in (dict(local_run_id="other"), dict(active_operations=1), dict(key_id="legacy"),
                   dict(control_channel="OPEN"), dict(key_id="task-v1-" + "0" * 64)):
        assert certify(**update) == 422
    assert certify() == 200
    assignment["fencing_token"] += 1
    client.headers.update(Worker.lease_headers(assignment))
    assert certify(fencing_token=assignment["fencing_token"]) == 422


def forbidden_or_inactive(setup_task):
    client, workspace, assignment, path = setup_task
    url = path + "stop-credential"
    assert client.get(url).status_code == 405
    for bad in (b"", b"B"*43, PROOF+b"X", AUTH.encode()):
        refused = client.post(url, content=bad)
        assert refused.status_code == 403 and "key" not in refused.json()
    for header, value in (("Authorization", ""), ("Authorization", "Bearer unauthorized"),
                          ("X-P4-Execution-Id", "other"), ("X-P4-Lease-Id", "expired"),
                          ("X-P4-Resource-Generation", "2"), ("X-P4-Fencing-Token", "1")):
        response = client.post(url, content=PROOF, headers={header: value})
        assert response.status_code in (403, 409) and "key" not in response.json()
    tid = assignment["task_id"]
    assignment["task_id"] = "other"
    assert client.post(url, content=PROOF).status_code == 409
    assignment["task_id"] = tid
    for state in ("CANCELLED", "UNKNOWN", "BLOCKED", "COMPLETED", "ARCHIVE_PENDING", "PREPARED"):
        workspace.changes(tid, {"state": state})
        assert client.post(url, content=PROOF).status_code == 409
    workspace.changes(tid, {"state": "QUEUED", "execution_contract": "old"})
    assert client.post(url, content=PROOF).status_code == 404


class TaskCredentialTests(unittest.TestCase):
    def test_each_binding_rejects_resigning_with_original_credential(self):
        bid, shop = AF_HCO_PROFILE_SCOPES["ANF"]
        verifier = StopProofVerifier({"legacy": TrustedSigner((bid, APP, shop), ROOT)})
        scope = dict(task_id="task", execution_id="execution", brand_id=bid, application_id=APP,
                     store_id=shop, resource_id="desktop", resource_generation=1, lease_id="lease",
                     fencing_token=2, input_sha256="a" * 64)
        issued = verifier.task_credential(scope)
        key = urlsafe_b64decode(issued["key"] + "=")
        for field, original in scope.items():
            with self.subTest(field=field):
                changed = original + 1 if isinstance(original, int) else "b" * 64
                expected = {**scope, field: changed, "local_run_id": "run"}
                payload = dict(expected, key_id=issued["key_id"], version="P4_STOP_V1", active_operations=0,
                               control_channel="CLOSED", stopped_at=datetime.now(timezone.utc).isoformat())
                proof = {"payload": payload, "signature": hmac.digest(key, canonical(payload), "sha256").hex()}
                with self.assertRaisesRegex(ValueError, "STOP_PROOF_SIGNER_NOT_TRUSTED"):
                    verifier.verify(proof, expected, dispatched_at="2020-01-01T00:00:00Z", allow_task_key=True)

    def test_issue_and_certify(self):
        for brand in ("ANF", "HCO"):
            with self.subTest(brand=brand), TemporaryDirectory() as tmp, setup_task(Path(tmp), brand) as case:
                issue_and_certify(case)

    def test_forbidden_or_inactive(self):
        for brand in ("ANF", "HCO"):
            with self.subTest(brand=brand), TemporaryDirectory() as tmp, setup_task(Path(tmp), brand) as case:
                forbidden_or_inactive(case)
