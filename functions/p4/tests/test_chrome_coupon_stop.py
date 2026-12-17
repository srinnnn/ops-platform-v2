"""Synthetic Core only. Real HTTP boundaries, Rapido engine and single-task HMAC."""
from base64 import urlsafe_b64decode
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import hmac
import json
from types import SimpleNamespace

import httpx
from fastapi.testclient import TestClient
import pytest

from platform_task_workspace import TaskWorkspaceClient
from p4.chrome_coupon import APP, SCOPES
from p4.core_files import canonical, digest
from p4.pilot import create_pilot_app, PREFIX
from p4.pilot_authority import PilotAuthority
from p4.stop_proof import StopProofVerifier, TrustedSigner
from p4.tests.test_brand_review import Files, ORIGIN, WRITE, SCOPES as PILOTS, coupon_identity
from p4.tests.test_pilot_core_workspace import Core
from p4.tests.test_task_credential import AUTH, PROOF, ROOT
from p4.web_authority import CSRF, SESSION

BRAND, SHOP, _ = SCOPES[APP]
DEVICE = {"Authorization": AUTH, "X-P4-Resource-Id": "autostart-" + "a" * 32,
          "X-P4-Execution-Id": "execution", "X-P4-Fencing-Token": "2",
          "X-P4-Resource-Generation": "1", "X-P4-Lease-Id": "lease"}
IDS = ["123", "124"]


def signed(key, run):
    payload = {**key["scope"], "version": "P4_STOP_V1", "key_id": key["key_id"], "local_run_id": run,
               "active_operations": 0, "control_channel": "CLOSED", "stopped_at": datetime.now(timezone.utc).isoformat()}
    signature = hmac.digest(urlsafe_b64decode(key["key"] + "="), canonical(payload), "sha256").hex()
    return {"payload": payload, "signature": signature}


@pytest.fixture
def job():
    files, core = Files(), Core(commit_before_failure=True)
    lease = dict(chrome_rapido_coupon=True, binding_id="b" * 32, binding_generation=7,
                 execution_id="execution", execution_revision=2, employee_id="owner", execution_target="EMPLOYEE_AGENT",
                 lease_expires_at=(datetime.now(timezone.utc) + timedelta(minutes=3)).isoformat())
    execution, closures = {}, []
    def transport(req):
        path = req.url.path
        employee = "other" if "other" in req.headers.get("cookie", "") else "owner"
        if path.endswith("/me"):
            return httpx.Response(200, json={"employee_id": employee})
        if path.endswith("/me/permissions"):
            return httpx.Response(200, json={"employee_id": employee, "brand_id": BRAND, "permissions": [
                dict(module_id="P4", application_id=APP, action=a) for a in ("view", "execute", "file.upload")]})
        if "/service-task-bindings/" in path:
            return httpx.Response(200, json={"state": "ACTIVE", "binding_id": "synthetic"})
        if path.endswith("/executions/execution/lease-checks"):
            assert req.headers["authorization"] == AUTH
            return httpx.Response(200, json={**json.loads(req.content), **lease})
        if "/my-review-executions" in path:
            if req.method == "POST":
                execution.update(task_id=json.loads(req.content)["task_id"], execution_id="execution", revision=1,
                                 source_application="ops-p4-review", dispatch_state="QUEUED")
            if execution:
                return httpx.Response(200, json=execution)
            return httpx.Response(404, json={"error": {"code": "RESOURCE_NOT_FOUND"}})
        raise AssertionError(path)

    def certify(scope, body):
        closures.append(body)
        return dict(task_id=scope["task_id"], execution_id="execution", proof_sha256=body["proof_sha256"])
    files.certify_review_stop = certify
    authority = PilotAuthority(ORIGIN, ORIGIN, files, httpx.MockTransport(transport))
    verifier = StopProofVerifier({"root": TrustedSigner((BRAND, APP, SHOP), ROOT)})
    ws = TaskWorkspaceClient(core.http, "P4", APP, BRAND, lambda: BRAND)
    app = create_pilot_app(None, authority, [dict(PILOTS[0], brand_id=BRAND, shop_id=SHOP)], service=files,
                           workspace_clients={(BRAND, APP): ws}, stop_proof_verifier=verifier, enrolled_review_profile=True)
    client = TestClient(app, base_url=ORIGIN, cookies={SESSION: "owner", CSRF: "synthetic-csrf"})
    response = client.post(PREFIX + "/rapido/tasks", headers=WRITE, json=dict(brand_id=BRAND, application_id=APP,
        shop_id=SHOP, standard=dict(operation="coupon", coupon_ids=IDS, files={})))
    assert response.status_code == 201, response.text
    task = response.json()
    tid = task["task_id"]
    path = PREFIX + "/rapido/tasks/" + tid
    stop = PREFIX + "/tasks/" + tid + "/stop-"
    dispatched = client.post(path + "/dispatch", headers=WRITE)
    assert dispatched.status_code == 200, dispatched.text
    capture = dict(task_id=tid, standard_sha256=task["standard_sha256"], collection_complete=True,
        platform_identity=coupon_identity(task), records=[
            dict(url="https://innoadmin.innourl.cn/inno/bonus.php?type_id=" + key,
                 fields={"z": "synthetic", "a": key}, pageSchema=[]) for key in IDS])

    def review(revision=0, ids=IDS, status="passed", headers=WRITE, route="/coupon-reviews"):
        return client.post(path + route, headers=headers, json=dict(expected_revision=revision,
            standard_sha256=task["standard_sha256"], capture_sha256=digest(capture),
            reviews=[dict(coupon_id=key, status=status, note="synthetic") for key in ids]))

    yield SimpleNamespace(client=client, state=app.state.pilot.state, tid=tid, path=path, files=files, lease=lease,
        closures=closures, packet=capture, review=review,
        capture=lambda: client.post(path + "/collector-captures", headers=DEVICE, json=capture),
        result=lambda: client.get(path + "/collector-result", headers=DEVICE),
        key=lambda raw=PROOF: client.post(stop + "credential", headers=DEVICE, content=raw),
        prove=lambda proof: client.post(stop + "proof", headers=DEVICE, json=proof))
    client.close()
    core.http.close()
    files.http.close()


def test_owner_only_latest_coupon_revision_and_proof(job):
    assert not job.result().json()["stop_ready"]
    assert job.key().status_code == 409
    response = job.capture()
    assert response.status_code == 200, response.text
    assert job.key().status_code == 409
    assert job.review(route="/collector-coupon-reviews", headers=DEVICE).status_code == 403
    assert job.review(headers={**WRITE, "Cookie": f"{SESSION}=other; {CSRF}=synthetic-csrf"}).status_code == 404
    assert job.review(headers=DEVICE).status_code == 403
    assert job.review(ids=["123"]).status_code == 200
    partial = job.result().json()
    assert partial["coupon_checks"] == {"123": "passed", "124": "pending"}
    assert partial["coupon_review_revision"] == 1 and not partial["stop_ready"] and "local_run_id" not in partial
    assert job.key().status_code == 409
    assert job.review(1, ["124"], "problem").status_code == 200
    response = job.result()
    result = response.json()
    assert response.headers["Cache-Control"] == "no-store"
    assert result["binding_id"] == job.lease["binding_id"] and result["binding_generation"] == 7
    assert result["coupon_review_revision"] == 2 and not result["coupon_review_pending"] and result["stop_ready"]
    assert result["review_result"]["outcome"] == "FAIL"
    output, = result["file_archive"]["output"]["files"]
    run = digest([job.tid, digest(result["result"]), output["file_id"], output["sha256"], output["size"]])[:32]
    assert result["local_run_id"] == run
    assert job.key(b"B" * 43).status_code == 403
    response = job.key()
    assert response.status_code == 200 and response.headers["Cache-Control"] == "no-store"
    key = response.json()
    assert key == job.key().json() and len(key["scope"]) == 10
    assert urlsafe_b64decode(key["key"] + "=") != ROOT
    proof = signed(key, run)
    assert job.prove(signed(key, "0" * 32)).status_code == 422
    assert job.prove({**proof, "signature": "0" * 64}).status_code == 422
    assert not job.closures
    detail = PREFIX + "/tasks/" + job.tid
    assert "coupon_review_closed" not in job.client.get(detail).json()
    receipt = job.prove(proof)
    assert receipt.status_code == 200 and receipt.json()["proof_sha256"] == digest(proof)
    closure, = job.closures
    assert closure["result_id"] == job.tid and closure["result_sha256"] == digest(result["result"])
    assert closure["output_file_id"] == output["file_id"] and closure["output_sha256"] == output["sha256"]
    assert job.prove(proof).json() == receipt.json()
    assert job.review(2).status_code == 409 and job.key().status_code == 409
    owner = job.client.get(detail).json()
    assert owner["coupon_review_closed"] is True
    assert job.client.get(detail, headers={"Cookie": f"{SESSION}=other"}).status_code == 404
    leased = job.result().json()
    assert "coupon_review_closed" not in leased
    assert not any(k.startswith("_chrome") for data in (leased, owner) for k in data)


def test_pending_archive_or_new_revision_never_uses_old_key(job):
    assert job.capture().status_code == job.review().status_code == 200
    key = job.key().json()
    first = job.result().json()
    job.files.pending = True
    assert job.review(1, ["123"], "problem").status_code == 503
    pending = job.result().json()
    assert pending["coupon_review_pending"] is True and pending["coupon_review_revision"] == 1
    assert not pending["stop_ready"] and "local_run_id" not in pending
    assert job.key().status_code == job.prove(signed(key, first["local_run_id"])).status_code == 409
    job.files.pending = False
    assert job.review(1, ["123"], "problem").status_code == 200
    second = job.result().json()
    assert second["coupon_review_revision"] == 2 and second["local_run_id"] != first["local_run_id"]
    assert job.prove(signed(key, second["local_run_id"])).status_code == 422
    assert not job.closures
    new_key = job.key().json()
    assert new_key["key_id"] != key["key_id"]
    assert job.prove(signed(new_key, second["local_run_id"])).status_code == 200


def test_device_scope_revoked_or_changed_on_both_exchanges(job):
    assert job.capture().status_code == job.review().status_code == 200
    proof = signed(job.key().json(), job.result().json()["local_run_id"])
    saved = dict(job.lease)
    for changes in ({"chrome_rapido_coupon": False}, {"chrome_rapido_coupon": 1}, {"binding_id": "c" * 32},
                    {"binding_generation": 8}, {"binding_generation": True}, {"employee_id": "other"},
                    {"execution_revision": True}, {"resource_generation": True},
                    {"lease_expires_at": "2000-01-01T00:00:00Z"}, {"lease_expires_at": None}):
        job.lease.update(changes)
        assert job.key().status_code == job.prove(proof).status_code == 403
        job.lease.clear()
        job.lease.update(saved)
    for name in ("chrome_rapido_coupon", "binding_id", "binding_generation"):
        del job.lease[name]
    assert job.key().status_code == job.prove(proof).status_code == job.result().status_code == 403
    for header, value in (("X-P4-Lease-Id", "other"), ("X-P4-Fencing-Token", "3"),
                          ("X-P4-Resource-Id", "autostart-" + "d" * 32)):
        job.lease.update(saved)
        assert job.client.get(job.path + "/collector-result", headers={**DEVICE, header: value}).status_code == 403
    assert not job.closures


def test_lease_revocation_while_reading_archive_prevents_issuance_and_certification(job, monkeypatch):
    assert job.capture().status_code == job.review().status_code == 200
    proof = signed(job.key().json(), job.result().json()["local_run_id"])
    receipt = job.files.receipt

    def revoke(*args):
        job.lease.update(chrome_rapido_coupon=False)
        return receipt(*args)

    monkeypatch.setattr(job.files, "receipt", revoke)
    assert job.key().status_code == 403
    job.lease.update(chrome_rapido_coupon=True)
    assert job.prove(proof).status_code == 403 and not job.closures
    assert "_chrome_coupon_stop" not in job.state.get(job.tid)


def test_original_and_latest_receipts_must_still_match_and_workspace_cannot_drift(job):
    assert job.capture().status_code == job.review().status_code == 200
    result = job.result().json()
    proof = signed(job.key().json(), result["local_run_id"])
    for phase in ("inputs", "output"):
        item, = result["file_archive"][phase]["files"]
        receipt = job.files.receipts.pop(item["operation_id"])
        assert job.key().status_code == job.prove(proof).status_code == 409
        job.files.receipts[item["operation_id"]] = receipt
    original = job.state.get(job.tid)
    for changes in ({"coupon_reviews": {}}, {"coupon_checks": {"123": "passed"}}, {"coupon_review_revision": 3},
                    {"coupon_review_pending": None}, {"capture_sha256": "0" * 64},
                    {"review_result": {**original["review_result"], "result_sha256": "0" * 64}},
                    {"coupon_review_archives": [dict(original["_pilot_archive"]["output"], revision=1)]}):
        job.state.mutate(job.tid, lambda task: task.update(changes))
        assert job.key().status_code == job.prove(proof).status_code == 409
        job.state.mutate(job.tid, lambda task: (task.clear(), task.update(original)))
    assert not job.closures


def test_native_or_employee_capture_cannot_be_promoted_to_chrome(job):
    assert job.client.post(job.path + "/captures", headers=WRITE, json=job.packet).status_code == 200
    assert job.review().status_code == 200
    assert job.capture().status_code == job.key().status_code == job.prove({}).status_code == 403
    for name in ("chrome_rapido_coupon", "binding_id", "binding_generation"):
        del job.lease[name]
    assert job.key().status_code == 404
    assert not job.closures


def test_only_coupon_operation_and_original_dispatch_are_eligible(job):
    for changes in ({"operation": "price"}, {"_execution_submission": {"key": job.tid, "attempted": False}},
                    {"_execution_submission": {"key": "other", "attempted": True}}):
        job.state.mutate(job.tid, lambda task: task.update(operation="coupon", _execution_submission={
            "key": job.tid, "attempted": True, "due_at": None}))
        job.state.mutate(job.tid, lambda task: task.update(changes))
        assert job.capture().status_code == job.key().status_code == 403
    assert not job.closures


def test_no_static_signer_or_different_proof_after_a_lost_closure_response(job, monkeypatch):
    from base64 import urlsafe_b64encode
    assert job.capture().status_code == job.review().status_code == 200
    key = job.key().json()
    run = job.result().json()["local_run_id"]
    static = dict(key, key_id="root", key=urlsafe_b64encode(ROOT).decode().rstrip("="))
    assert job.prove(signed(static, run)).status_code == 422
    assert not job.closures
    proof = signed(key, run)
    certify = job.files.certify_review_stop

    def lost(scope, body):
        certify(scope, body)
        raise httpx.ReadTimeout("synthetic response lost")

    monkeypatch.setattr(job.files, "certify_review_stop", lost)
    assert job.prove(proof).status_code == 503
    owner = job.client.get(PREFIX + "/tasks/" + job.tid).json()
    assert owner["coupon_review_closed"] is True and owner["state"] != "COMPLETED"
    monkeypatch.setattr(job.files, "certify_review_stop", certify)
    assert job.review(1, ["124"], "problem").status_code == 409
    assert job.prove(signed(key, run)).status_code == 409
    assert job.prove(proof).status_code == 200
    assert job.closures == [job.closures[0]] * 2


def test_five_hundred_coupon_summary_keeps_latest_receipt_without_losing_history(job):
    from p4.pilot_state import projection, public_task, archive_snapshot
    assert job.capture().status_code == job.review().status_code == 200
    task = job.state.get(job.tid)
    receipt = task["coupon_review_archives"][0]
    decision = task["coupon_reviews"]["123"]
    ids = [str(i).zfill(128) for i in range(500)]
    task.update(parameters={"coupon_ids": ids}, coupon_checks=dict.fromkeys(ids, "passed"),
                coupon_reviews=dict.fromkeys(ids, decision), coupon_review_revision=len(ids),
                coupon_review_archives=[dict(receipt, revision=i + 1) for i in range(len(ids))])
    compact = projection(task)
    detail = public_task(task, archive_snapshot(task))
    assert len(canonical(compact)) < 128 * 1024
    assert "coupon_history" not in compact["file_archive"]
    assert len(detail["file_archive"]["coupon_history"]) == len(ids)
    assert detail["parameters"]["coupon_ids"] == ids and detail["coupon_reviews"][ids[-1]] == decision
    assert compact["file_archive"]["output"] == detail["file_archive"]["output"] == task["coupon_review_archives"][-1]
    for field in ("coupon_checks", "coupon_review_revision", "collection", "review_result", "identity",
                  "execution_id", "operation", "standard_sha256", "capture_sha256", "timing", "state"):
        assert compact[field] == detail[field]
    native = dict(task)
    del native["_chrome_coupon_binding"]
    full = projection(native)
    assert len(canonical(full)) > 128 * 1024
    assert full["file_archive"] == detail["file_archive"] and full["coupon_reviews"] == task["coupon_reviews"]
