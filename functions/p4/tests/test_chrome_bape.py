"""Synthetic owner, device, Core workspace and merchant files. Use the real P4 routes and price engine."""
from base64 import urlsafe_b64decode, urlsafe_b64encode
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import hmac
from io import BytesIO
import json
from types import SimpleNamespace
from zipfile import ZipFile

from fastapi.testclient import TestClient
import httpx
from openpyxl import load_workbook
import pytest

from platform_task_workspace import TaskWorkspaceClient
from p4 import chrome_bape
from p4.chrome_bape import APP, BRAND, SHOP
from p4.core_files import canonical, digest
from p4.pilot import create_pilot_app, PREFIX
from p4.pilot_authority import PilotAuthority
from p4.stop_proof import StopProofVerifier, TrustedSigner
from p4.tests.test_bape_collector_engine import CODE, book_bytes, fixture
from p4.tests.test_brand_review import Files, ORIGIN, WRITE
from p4.tests.test_pilot_core_workspace import Core
from p4.tests.test_task_credential import AUTH, PROOF, ROOT
from p4.web_authority import CSRF, SESSION


INVENTORY = digest([[["1", CODE]], [["2", CODE + "01", CODE, 1231, True]]])


DEVICE = {"Authorization": AUTH, "X-P4-Resource-Id": "autostart-" + "a" * 32,
          "X-P4-Execution-Id": "execution", "X-P4-Fencing-Token": "2",
          "X-P4-Resource-Generation": "1", "X-P4-Lease-Id": "lease"}


def signed(key, run):
    payload = {**key["scope"], "version": "P4_STOP_V1", "key_id": key["key_id"], "local_run_id": run,
               "active_operations": 0, "control_channel": "CLOSED", "stopped_at": datetime.now(timezone.utc).isoformat()}
    signature = hmac.digest(urlsafe_b64decode(key["key"] + "="), canonical(payload), "sha256").hex()
    return {"payload": payload, "signature": signature}


def no_export(key, tid, **fields):
    proof = signed(key, tid)
    proof["payload"].update(version="P4_BAPE_NO_EXPORT_V1", **fields)
    proof["signature"] = hmac.digest(urlsafe_b64decode(key["key"] + "="), canonical(proof["payload"]), "sha256").hex()
    return proof


@pytest.fixture
def job(request):
    files, core = Files(), Core(commit_before_failure=True)
    lease = dict(chrome_bape_price=True, binding_id="b" * 32, binding_generation=7,
                 execution_id="execution", execution_revision=2, employee_id="owner", execution_target="EMPLOYEE_AGENT",
                 lease_expires_at=(datetime.now(timezone.utc) + timedelta(minutes=3)).isoformat())
    execution, closures = {}, []
    permissions = ["view", "execute", "file.upload"]

    def transport(req):
        path = req.url.path
        employee = "other" if "other" in req.headers.get("cookie", "") else "owner"
        if path.endswith("/me"):
            return httpx.Response(200, json={"employee_id": employee})
        if path.endswith("/me/permissions"):
            return httpx.Response(200, json={"employee_id": employee, "brand_id": BRAND, "permissions": [
                dict(module_id="P4", application_id=APP, action=a) for a in permissions]})
        if "/service-task-bindings/" in path:
            return httpx.Response(200, json={"state": "ACTIVE", "binding_id": "synthetic"})
        if path.endswith("/executions/execution/lease-checks"):
            assert req.headers["authorization"] == DEVICE["Authorization"]
            return httpx.Response(200, json={**json.loads(req.content), **lease})
        if "/my-review-executions" in path:
            if req.method == "POST":
                assert not execution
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
    scope = dict(brand="BAPE", brand_id=BRAND, shop_id=SHOP, application_id=APP, tool="bape")
    app = create_pilot_app(None, authority, [scope], service=files, workspace_clients={(BRAND, APP): ws},
                           stop_proof_verifier=verifier, enrolled_review_profile=True)
    client = TestClient(app, base_url=ORIGIN, cookies={SESSION: "owner", CSRF: "synthetic-csrf"})
    task, source, archive, facts = fixture("12.31")
    if getattr(request, "param", None) == "missing_target":
        workbook = load_workbook(BytesIO(source))
        workbook.active.append(["BCDEFGHIJKLMN", "12.30"])
        source = book_bytes(workbook)
    data = dict(brand_id=BRAND, shop_id=SHOP, application_id=APP, mapping=json.dumps(task["parameters"]["mapping"]))

    def create(**more):
        return client.post(PREFIX + "/bape/price-verifications", headers=WRITE,
                           data={**data, **more}, files={"file": ("source.xlsx", source)})

    assert create().status_code == create(export_confirmed="false").status_code == 422
    assert not files.names and not core.rows
    response = create(export_confirmed="true")
    assert response.status_code == 202, response.text
    task = response.json()
    assert task["export_confirmed"] is True and not execution
    tid = task["task_id"]
    path = PREFIX + "/tasks/" + tid
    response = client.post(path + "/dispatch", headers=WRITE)
    assert response.status_code == 200, response.text
    execution.update(dispatch_state="RUNNING")
    now = datetime.now(timezone.utc)
    facts["intent"].update(run_id=tid, store_name="Bape商城", contract_version="BAPE_STORE22_V1",
                           operator_id="123", submitted_after=now.isoformat(), baseline_ids=["100"])
    facts["file"].update(task_id="101", created_at=(now - timedelta(milliseconds=2853)).isoformat(),
                         downloaded_at=now.isoformat())

    def progress(revision=1, **more):
        return client.post(path + "/progress", headers=DEVICE, json={"revision": revision, "status": "RUNNING", **more})

    def capture(content=archive, headers=DEVICE):
        return client.put(path + "/bape-capture", headers=headers,
                          files={"file": ("capture.zip", content)}, data={"metadata": json.dumps(facts)})

    yield SimpleNamespace(client=client, state=app.state.pilot.state, tid=tid, path=path, files=files,
        lease=lease, closures=closures, permissions=permissions, execution=execution, facts=facts, archive=archive,
        progress=progress, start=lambda revision=1, inventory=INVENTORY: progress(revision, bape_export_started=True,
            bape_intent=facts["intent"], bape_inventory_sha256=inventory),
        capture=capture, input=lambda: client.get(path + "/input", headers=DEVICE),
        result=lambda: client.get(path + "/bape-result", headers=DEVICE),
        key=lambda raw=PROOF, **more: client.post(path + "/stop-credential", headers={**DEVICE, **more}, content=raw),
        cancel_key=lambda: client.post(path + "/stop-credential", headers={**DEVICE, "X-P4-No-Export": "true"}, content=PROOF),
        prove=lambda proof, **more: client.post(path + "/stop-proof", headers={**DEVICE, **more}, json=proof))
    client.close()
    core.http.close()
    files.http.close()


def archive_fixture(job, monkeypatch):
    register_snapshot(job)
    now = datetime.now(timezone.utc)
    job.lease.update(archive_only=True, archive_ref="e" * 32,
                     archive_expires_at=(now + timedelta(minutes=5)).isoformat(),
                     lease_expires_at=(now - timedelta(minutes=2)).isoformat())
    raw = b"C" * 43
    scoped = urlsafe_b64encode(sha256(b"ops-core/bape-archive/v1\x00" + raw).digest()).rstrip(b"=")
    monkeypatch.setitem(DEVICE, "Authorization", "Bearer p4s." + scoped.decode())
    monkeypatch.setattr(chrome_bape, "ARCHIVE_PAIR", chrome_bape.archive_hash(job.tid, "execution"))
    monkeypatch.setattr(chrome_bape, "ARCHIVE_EXPORT", chrome_bape.archive_hash(job.tid, "execution", "101"))
    monkeypatch.setattr(chrome_bape, "ARCHIVE_CAPTURE", chrome_bape.archive_hash(sha256(job.archive).hexdigest()))
    return raw


def test_archive_only_closes_existing_verified_file(job, monkeypatch):
    raw = archive_fixture(job, monkeypatch)
    assert job.input().status_code == 200
    assert job.progress(2).status_code == job.key(raw).status_code == 403
    received = job.capture()
    assert received.status_code == 200, received.text
    assert job.state.get(job.tid)[chrome_bape.ARCHIVE_REF] == job.lease["archive_ref"]
    assert "export_snapshot" not in job.state.get(job.tid)["result"]
    for view in (job.input().json(), job.client.get(job.path).json()):
        assert chrome_bape.ARCHIVE_REF not in view
    assert job.capture().status_code == 409
    assert job.result().json() == received.json()
    assert job.key().status_code == job.key(raw, **{"X-P4-No-Export": "true"}).status_code == 403
    key = job.key(raw).json()
    assert job.prove(no_export(key, job.tid)).status_code == 403
    assert job.prove(signed(key, job.tid)).status_code == 200
    assert len(job.closures) == 1 and len(job.files.names) == 2
    job.lease["archive_ref"] = "d" * 32
    assert job.input().status_code == 403


def export_snapshot_fixture(job, monkeypatch):
    raw = archive_fixture(job, monkeypatch)
    job.lease["bape_export_snapshot"] = True
    created = datetime.fromisoformat(job.facts["file"]["created_at"])
    observation = chrome_bape.ExportObservation("101", created.isoformat(), (created + timedelta(hours=1)).isoformat(),
                                               1, 0, 1, 0, 1, 3)
    monkeypatch.setattr(chrome_bape, "OBSERVATION", observation)
    monkeypatch.setattr(chrome_bape, "SNAPSHOT_INPUTS", chrome_bape.snapshot_inputs(job.state.get(job.tid)))
    return raw


@pytest.mark.parametrize("job,verdict,outcome", [(None, "DIFFERENCES", "FAIL"), ("missing_target", "INCOMPLETE", "UNKNOWN")],
                         indirect=["job"])
def test_original_archive_with_later_changes_keeps_differences_and_closes_once(job, monkeypatch, verdict, outcome):
    raw = export_snapshot_fixture(job, monkeypatch)
    assert job.input().status_code == 200
    response = job.capture()
    assert response.status_code == 200, response.text
    saved = job.state.get(job.tid)
    assert "bape_export_snapshot" not in saved and "export_snapshot" not in saved
    assert saved[chrome_bape.ARCHIVE_REF] == job.lease["archive_ref"]
    result = saved["result"]
    assert result["different_skus"] == 1 and result["outcome"] == outcome
    assert result["issues"] == int(verdict == "INCOMPLETE") and result["complete"] is (verdict != "INCOMPLETE")
    scope = result["export_snapshot"]
    assert scope == dict(export_id="101", exported_at=job.facts["file"]["created_at"],
                         observed_at=chrome_bape.OBSERVATION.observed_at, on_sale_delta=-1, sku_delta=2,
                         changed_items_verified=False, catalog_products=1, catalog_skus=1)
    receipt = response.json()
    assert receipt["result_sha256"] == digest(result)
    output, = receipt["file_archive"]["output"]["files"]
    content = job.files.data[output["operation_id"]]
    assert sha256(content).hexdigest() == result["output_sha256"] == output["sha256"]
    with ZipFile(BytesIO(content)) as package:
        assert package.read("capture.zip") == job.archive
        assert json.loads(package.read("capture.json")) == job.facts
        summary = json.loads(package.read("summary.json"))
        assert summary["export_snapshot"] == scope and summary["result"] == verdict
        note = package.read("核价说明.txt").decode("utf-8-sig")
        assert all(text in note for text in ("记录 101", "净变化 -1", "净变化 +2", "未核实", "当前全店价格未确认"))
    with monkeypatch.context() as patch:
        patch.delitem(job.lease, "bape_export_snapshot")
        assert job.key(raw).status_code == job.result().status_code == 403
    assert job.capture().status_code == 409 and job.result().json() == receipt
    assert job.prove(signed(job.key(raw).json(), job.tid)).status_code == 200
    assert len(job.closures) == 1 and len(job.files.names) == 2
    job.execution.update(dispatch_state="EXECUTION_COMPLETED", closure_state="RECEIVED", result_ref=job.tid,
                         result_sha256=receipt["result_sha256"], output_file_id=output["file_id"],
                         output_sha256=output["sha256"])
    detail = job.client.get(job.path).json()
    assert detail["result"]["export_snapshot"] == scope and detail["review_outcome"] == outcome
    assert detail["state"] == ("INCOMPLETE" if verdict == "INCOMPLETE" else "COMPLETED")


def test_export_snapshot_only_for_core_bound_archive(job, monkeypatch):
    with monkeypatch.context() as patch:
        patch.setitem(job.lease, "bape_export_snapshot", True)
        assert job.input().status_code == 403
    export_snapshot_fixture(job, monkeypatch)
    for value in (False, 1, "true", None):
        with monkeypatch.context() as patch:
            patch.setitem(job.lease, "bape_export_snapshot", value)
            assert job.input().status_code == 403
    task = job.state.get(job.tid)
    now = datetime.now(timezone.utc)
    for key in ("standard_sha256", "bape_inventory_sha256", "parameters", "bape_snapshot_sha256", "execution_id"):
        with pytest.raises(ValueError):
            chrome_bape.check_expiry({**task, key: "a" * 64}, job.lease, now - timedelta(minutes=1), now)
    with monkeypatch.context() as patch:
        patch.setattr(chrome_bape, "SNAPSHOT_INPUTS", "a" * 64)
        assert job.capture().status_code == 403
    assert chrome_bape.UPLOAD_STARTED not in job.state.get(job.tid)
    assert len(job.files.names) == 1 and not job.closures


@pytest.mark.parametrize("change", ["time", "metadata", "wrong_digest", "baseline"])
def test_export_snapshot_rejects_client_scope_and_wrong_original(job, monkeypatch, change):
    export_snapshot_fixture(job, monkeypatch)
    if change == "time":
        job.facts["file"]["created_at"] = job.facts["file"]["downloaded_at"]
    elif change == "metadata":
        job.facts["export_snapshot"] = chrome_bape.OBSERVATION.report()
    elif change == "baseline":
        job.state.mutate(job.tid, lambda current: current[chrome_bape.BASELINE].update(ids=[]))
    else:
        job.state.mutate(job.tid, lambda current: current.update(bape_snapshot_sha256=CHANGED))
        monkeypatch.setattr(chrome_bape, "SNAPSHOT_INPUTS", chrome_bape.snapshot_inputs(job.state.get(job.tid)))
    assert job.capture().status_code == 422
    assert "result_receipt" not in job.state.get(job.tid) and len(job.files.names) == 1 and not job.closures


def test_archive_accepts_shanghai_deadline_at_same_instant_only(job, monkeypatch):
    archive_fixture(job, monkeypatch)
    zone = timezone(timedelta(hours=8))
    deadline = datetime.fromisoformat(job.lease["archive_expires_at"]).astimezone(zone)
    job.lease["archive_expires_at"] = deadline.isoformat()
    assert job.input().status_code == 200
    assert job.progress(2).status_code == 403
    for bad in ((deadline - timedelta(minutes=10)).isoformat(),
                (deadline + timedelta(hours=2)).isoformat(),
                deadline.replace(tzinfo=None).isoformat(),
                deadline.isoformat().replace("+08:00", "+08:01"),
                deadline.isoformat().replace("T", " ")):
        job.lease["archive_expires_at"] = bad
        assert job.input().status_code == 403
    assert not job.closures


def test_archive_only_fences_original_and_expiration(job, monkeypatch):
    archive_fixture(job, monkeypatch)
    for key, value in (("archive_only", False), ("archive_ref", ""), ("archive_expires_at", "2021-01-01T00:00:00Z"),
                       ("lease_expires_at", "2099-01-01T00:00:00Z"), ("binding_generation", 8)):
        with monkeypatch.context() as patch:
            patch.setitem(job.lease, key, value)
            assert job.input().status_code == 403
    with monkeypatch.context() as patch:
        patch.setattr(chrome_bape, "ARCHIVE_PAIR", "a" * 64)
        assert job.input().status_code == 403
    job.facts["file"]["task_id"] = "102"
    assert job.capture().status_code == 409
    assert len(job.files.names) == 1 and not job.closures


def test_archive_only_different_bytes_never_calculated(job, monkeypatch):
    archive_fixture(job, monkeypatch)
    monkeypatch.setattr(chrome_bape, "ARCHIVE_CAPTURE", "f" * 64)
    assert job.capture().status_code == 409
    assert chrome_bape.PROCESSING not in job.state.get(job.tid) and len(job.files.names) == 1


def test_close_exact_recomputed_archive_and_hide_unconfirmed_employee_results(job):
    read = job.input()
    assert read.status_code == 200 and read.headers["cache-control"] == "no-store"
    source = read.json()
    assert source["chrome_bape_price"] and source["export_confirmed"] and not source["bape_export_started"]
    assert source["shop_id"] == SHOP and source["binding_generation"] == 7 and source["progress_revision"] == 0
    assert "parameters" not in source and not any(k.startswith("_chrome") for k in source)
    assert job.client.get(job.path + "/input/content", headers=DEVICE).status_code == 403
    assert job.capture().status_code == job.key().status_code == 409
    started = job.start()
    assert started.status_code == 200, started.text
    assert started.json()["bape_intent_sha256"] == digest(job.facts["intent"])
    assert started.json()["bape_inventory_sha256"] == job.input().json()["bape_inventory_sha256"] == INVENTORY
    assert job.input().json()["bape_export_started"] and started.json() == job.start().json()
    assert job.start(2).status_code == job.cancel_key().status_code == 409
    assert job.result().json()["detail"] == "BAPE_CAPTURE_NOT_RECEIVED"
    capture = job.capture()
    assert capture.status_code == 200, capture.text
    receipt = capture.json()
    assert receipt == job.result().json() == job.capture().json()
    assert receipt["brand_id"] == BRAND and receipt["application_id"] == APP
    assert receipt["capture_sha256"] == sha256(job.archive).hexdigest()
    assert receipt["local_run_id"] == job.tid and receipt["binding_id"] == job.lease["binding_id"]
    assert len(job.files.names) == 2
    output, = receipt["file_archive"]["output"]["files"]
    with ZipFile(BytesIO(job.files.data[output["operation_id"]])) as saved:
        assert saved.read("capture.zip") == job.archive
        assert json.loads(saved.read("summary.json"))["result"] == "DIFFERENCES"
    owner = job.client.get(job.path).json()
    assert owner["state"] == "VALIDATING" and "result" not in owner and not owner["file_archive"]["output"]["files"]
    assert job.client.get(job.path, headers={"Cookie": f"{SESSION}=other"}).status_code == 404
    assert job.key(b"B" * 43).status_code == 403
    key = job.key().json()
    assert job.prove(signed(key, "wrong")).status_code == 422
    assert job.prove(no_export(key, job.tid)).status_code == 409
    proof = signed(key, job.tid)
    assert job.prove(proof).json()["proof_sha256"] == digest(proof)
    closure, = job.closures
    assert closure["result_sha256"] == receipt["result_sha256"] and closure["output_file_id"] == output["file_id"]
    assert job.key().status_code == job.capture().status_code == 409
    job.execution.update(dispatch_state="EXECUTION_COMPLETED")
    assert job.client.get(job.path).json()["state"] == "UNKNOWN"
    job.execution.update(closure_state="RECEIVED", result_ref=job.tid, result_sha256=receipt["result_sha256"],
                         output_file_id=output["file_id"], output_sha256=output["sha256"])
    owner = job.client.get(job.path).json()
    assert owner["state"] == "COMPLETED" and owner["review_outcome"] == "FAIL"
    assert owner["result"]["different_skus"] == 1 and not any(k.startswith("_chrome") for k in owner)
    listing = job.client.get(PREFIX + "/tasks", params={"brand_id": BRAND, "application_id": APP}).json()
    assert listing["items"][0]["review_outcome"] == "FAIL" and listing["items"][0]["export_confirmed"]


def test_no_export_requires_pre_submit_proof_and_prevents_later_submission(job):
    key = job.cancel_key().json()
    assert job.prove(signed(key, job.tid)).status_code == 409
    proof = no_export(key, job.tid)
    assert job.prove(proof).json()["state"] == "RECORDED"
    assert job.closures[0]["failure"] == "BAPE_NO_EXPORT"
    assert job.start().status_code == job.capture().status_code == job.cancel_key().status_code == 409
    assert len(job.files.names) == 1


def freeze_export(job, monkeypatch, *, registered_age=125, submitted_age=125):
    now = datetime.now(timezone.utc)
    registered = now - timedelta(seconds=registered_age)
    submitted = now - timedelta(seconds=submitted_age)

    class FrozenTime(datetime):
        @classmethod
        def now(cls, tz):
            return registered.astimezone(tz)

    job.state.mutate(job.tid, lambda task: task.update(dispatch_issued_at=min(submitted, registered).isoformat()))
    job.facts["intent"]["submitted_after"] = submitted.isoformat()
    job.facts["file"].update(created_at=submitted.isoformat(), downloaded_at=now.isoformat())
    with monkeypatch.context() as patch:
        patch.setattr(chrome_bape, "datetime", FrozenTime)
        response = job.start()
    assert response.status_code == 200, response.text
    assert response.json() == job.start().json()
    frozen = job.state.get(job.tid)
    assert frozen["bape_submitted_after"] == submitted.isoformat()
    assert frozen["bape_intent_registered_at"] == registered.isoformat().replace("+00:00", "Z")
    return {"X-P4-No-Export": "true", "X-P4-Not-Sent-Intent": digest(job.facts["intent"])}


def test_not_sent_requires_explicit_intent_and_matching_scoped_proof_after_window(job, monkeypatch):
    pre_freeze = job.cancel_key().json()
    headers = freeze_export(job, monkeypatch)
    intent = headers["X-P4-Not-Sent-Intent"]
    assert job.cancel_key().status_code == job.key(**{"X-P4-Not-Sent-Intent": intent}).status_code == 409
    key = job.key(**headers).json()
    assert key["key_id"] != pre_freeze["key_id"]
    proof = no_export(key, job.tid)
    for bad in ("", "a" * 63, "0" * 64, intent.upper()):
        changed = {**headers, "X-P4-Not-Sent-Intent": bad}
        assert job.key(**changed).status_code == job.prove(proof, **changed).status_code == 409
    duplicate = [*DEVICE.items(), *headers.items(), ("X-P4-Not-Sent-Intent", intent)]
    assert job.client.post(job.path + "/stop-proof", headers=duplicate, json=proof).status_code == 409
    assert job.prove(proof).status_code == job.prove(signed(key, job.tid), **headers).status_code == 409
    for other in (no_export(pre_freeze, job.tid), no_export(key, "other"), no_export(key, job.tid, active_operations=1),
                  no_export(key, job.tid, stopped_at=job.facts["intent"]["submitted_after"])):
        assert job.prove(other, **headers).status_code == 422
    assert not job.closures
    ack = job.prove(proof, **{"X-P4-Not-Sent-Intent": intent})
    assert ack.json() == dict(task_id=job.tid, execution_id="execution", state="RECORDED", proof_sha256=digest(proof))
    task = job.state.get(job.tid)
    assert task["state"] == "FAILED" and task["failure_reason"] == job.closures[0]["failure"] == "BAPE_NO_EXPORT"
    assert task["bape_export_started"] is True and task["bape_inventory_sha256"] == INVENTORY
    assert task["bape_not_sent_intent_sha256"] == task["bape_intent_sha256"] == intent
    assert task["bape_not_sent_proof"] == task["no_export_proof"] == task[chrome_bape.STOP] == digest(proof)
    assert "bape_not_sent_proof" not in job.input().json()
    assert job.capture().status_code == job.key(**headers).status_code == job.start().status_code == 409


@pytest.mark.parametrize("registered_age,submitted_age", [(10, 125), (125, 110)])
def test_not_sent_waits_for_both_clocks(job, monkeypatch, registered_age, submitted_age):
    headers = freeze_export(job, monkeypatch, registered_age=registered_age, submitted_age=submitted_age)
    assert job.key(**headers).json()["detail"] == "BAPE_NOT_SENT_WINDOW_OPEN"
    assert not job.closures


def test_not_sent_replays_exact_proof_only_after_receipt_mismatch(job, monkeypatch):
    headers = freeze_export(job, monkeypatch)
    key = job.key(**headers).json()
    proof = no_export(key, job.tid)
    with monkeypatch.context() as patch:
        patch.setattr(job.files, "certify_review_stop", lambda scope, body: dict(
            task_id=job.tid, execution_id="execution", proof_sha256="a" * 64))
        assert job.prove(proof, **headers).status_code == 503
    assert job.key(**headers).status_code == job.prove(no_export(key, job.tid), **headers).status_code == 409
    assert not job.closures
    assert job.prove(proof, **headers).json()["proof_sha256"] == digest(proof)
    assert len(job.closures) == 1


def test_not_sent_rechecks_scope_and_original_on_both_steps(job, monkeypatch):
    headers = freeze_export(job, monkeypatch)
    assert job.key(b"B" * 43, **headers).status_code == 403
    proof = no_export(job.key(**headers).json(), job.tid)
    for changes in ({"binding_generation": 8}, {"employee_id": "other"}, {"lease_id": "other"},
                    {"lease_expires_at": "2000-01-01T00:00:00Z"}, {"chrome_bape_price": False}):
        with monkeypatch.context() as patch:
            for key, value in changes.items():
                patch.setitem(job.lease, key, value)
            assert job.key(**headers).status_code == job.prove(proof, **headers).status_code == 403
    job.files.receipts.clear()
    assert job.key(**headers).status_code == job.prove(proof, **headers).status_code == 409
    assert not job.closures


def test_not_sent_rejects_changed_snapshot_and_legacy_registration(job, monkeypatch):
    headers = freeze_export(job, monkeypatch)
    proof = no_export(job.key(**headers).json(), job.tid)
    job.state.mutate(job.tid, lambda task: task.update(bape_inventory_sha256="1" * 64))
    assert job.prove(proof, **headers).status_code == 422
    job.state.mutate(job.tid, lambda task: task.pop("bape_intent_registered_at"))
    assert job.key(**headers).status_code == job.prove(proof, **headers).status_code == 409
    assert not job.closures


@pytest.mark.parametrize("changes", [
    {"state": "UNKNOWN"}, {"capture_sha256": "c" * 64}, {"bape_capture_binding": "b" * 64},
    {chrome_bape.PROCESSING: {"binding": "a" * 64, "at": "2000-01-01T00:00:00Z"}},
    {"collection": {}}, {"result_receipt": {}}, {"review_outcome": "FAIL"}, {"review_result": {}},
    {"output": {"state": "NOT_STAGED", "files": [], "local_ref": None, "error": None}},
])
def test_not_sent_blocks_unknown_or_any_capture_evidence(job, monkeypatch, changes):
    headers = freeze_export(job, monkeypatch)
    proof = no_export(job.key(**headers).json(), job.tid)
    job.state.mutate(job.tid, lambda task: (task["_pilot_archive"] if "output" in changes else task).update(changes))
    assert job.key(**headers).status_code == job.prove(proof, **headers).status_code == 409
    assert not job.closures


def test_not_sent_partial_upload_prevents_release_and_allows_original_recovery(job, monkeypatch):
    headers = freeze_export(job, monkeypatch)
    proof = no_export(job.key(**headers).json(), job.tid)

    def partial_body():
        assert job.state.get(job.tid)[chrome_bape.UPLOAD_STARTED] is True
        yield b"--test--\r\n"

    form = {**DEVICE, "Content-Type": "multipart/form-data; boundary=test"}
    response = job.client.put(job.path + "/bape-capture", headers=form, content=partial_body())
    assert response.status_code == 422
    assert job.key(**headers).status_code == job.prove(proof, **headers).status_code == 409
    assert job.capture().status_code == 200
    assert job.key(**headers).status_code == job.prove(proof, **headers).status_code == 409
    assert not job.closures and chrome_bape.UPLOAD_STARTED not in job.input().json()


def test_not_sent_upload_wins_race_before_stop_mutation(job, monkeypatch):
    headers = freeze_export(job, monkeypatch)
    proof = no_export(job.key(**headers).json(), job.tid)
    original = job.state.mutate

    def interleave(tid, transition):
        monkeypatch.setattr(job.state, "mutate", original)
        chrome_bape.begin_upload(job.client.app.state.pilot, job.state.get(tid))
        return original(tid, transition)

    monkeypatch.setattr(job.state, "mutate", interleave)
    assert job.prove(proof, **headers).status_code == 409
    assert not job.closures and chrome_bape.STOP not in job.state.get(job.tid)


def test_reconnect_revalidates_original_employee_device_and_intent(job):
    key = job.cancel_key().json()
    assert job.progress(status="AUTH_EXPIRED").status_code == 200
    assert job.input().json()["progress_revision"] == 1
    assert job.start(2).status_code == 200
    assert job.prove(no_export(key, job.tid)).status_code == 409
    original = dict(job.lease)
    for changes in ({"chrome_bape_price": False}, {"chrome_bape_price": 1}, {"binding_id": "a" * 32},
                    {"binding_generation": 9}, {"binding_generation": True}, {"employee_id": "other"},
                    {"chrome_rapido_coupon": True}, {"lease_expires_at": "2000-01-01T00:00:00Z"}):
        job.lease.update(changes)
        assert job.capture().status_code == job.result().status_code == job.key().status_code == 403
        job.lease.clear()
        job.lease.update(original)
    intent = job.facts["intent"]
    saved = dict(intent)
    for change in (dict(store_id="23"), dict(brand_code="AAPE"), dict(operator_id="456"),
                   dict(expected_skus=2), dict(expected_parts=2), dict(run_id="other"), dict(exclusive_operator=False)):
        intent.update(change)
        assert job.capture().status_code in (409, 422)
        intent.update(saved)
    assert not job.closures and len(job.files.names) == 1


def test_baseline_time_mismatch_and_corrupt_capture_blocked(job):
    assert job.start().status_code == 200
    file = job.facts["file"]
    saved = dict(file)
    submitted = datetime.fromisoformat(job.facts["intent"]["submitted_after"])
    for change in (dict(task_id="100"), dict(sha256="a" * 64), dict(workbook_count=2),
                   dict(created_at=(submitted - timedelta(seconds=6)).isoformat()),
                   dict(created_at=(submitted + timedelta(seconds=121)).isoformat())):
        file.update(change)
        assert job.capture().status_code == 422
        file.update(saved)
    assert job.key().status_code == 409 and len(job.files.names) == 1


def test_pending_receipt_replay_is_same_operation_and_same_archive(job):
    assert job.start().status_code == 200
    job.files.pending = True
    assert job.capture().status_code == 503
    claimed = job.state.get(job.tid)["_pilot_archive"]["output"]["files"][0]
    assert job.key().status_code == 409
    assert job.result().json()["detail"] == "BAPE_ARCHIVE_RESUBMISSION_REQUIRED"
    job.files.pending = False
    assert job.capture(content=job.archive + b"extra").status_code == 409
    receipt = job.capture().json()
    assert receipt["file_archive"]["output"]["files"][0]["operation_id"] == claimed["operation_id"]
    assert receipt == job.result().json() and len(job.files.names) == 2
    job.files.receipts.pop(claimed["operation_id"])
    assert job.key().status_code == job.result().status_code == 409


def test_only_bape_capture_and_output_have_larger_limits(job, monkeypatch):
    assert chrome_bape.CAPTURE_LIMIT == 64 << 20 and chrome_bape.PACKAGE_LIMIT == 128 << 20
    assert job.start().status_code == 200
    monkeypatch.setattr(chrome_bape, "CAPTURE_LIMIT", len(job.archive) - 1)
    assert job.capture().status_code == 413
    assert job.capture(content=b"x" * (256 << 10)).status_code == 413
    monkeypatch.setattr(chrome_bape, "CAPTURE_LIMIT", len(job.archive))
    monkeypatch.setattr(chrome_bape, "PACKAGE_LIMIT", 1024)
    assert job.capture().status_code == 422 and len(job.files.names) == 1


def test_large_synthetic_workbook_crosses_old_limit_without_changing_original_limit(job):
    from p4.file_archive import MAX_FILE_BYTES, original_file_limit
    assert original_file_limit(job.state.get(job.tid)) == MAX_FILE_BYTES == 10 << 20
    with ZipFile(BytesIO(job.archive)) as archive:
        workbook = BytesIO(archive.read("catalog.xlsx"))
    # A stored workbook property gives this fixture a predictable binary size.
    with ZipFile(workbook, "a") as xlsx:
        xlsx.writestr("customXml/item1.xml", b"<item>" + b"z" * MAX_FILE_BYTES + b"</item>")
    package = BytesIO()
    with ZipFile(package, "w") as archive:
        archive.writestr("catalog.xlsx", workbook.getvalue())
    content = package.getvalue()
    job.facts["file"].update(sha256=sha256(content).hexdigest(), size=len(content))
    assert job.start().status_code == 200
    result = job.capture(content=content)
    assert result.status_code == 200, result.text
    output, = result.json()["file_archive"]["output"]["files"]
    assert MAX_FILE_BYTES < len(content) < output["size"] <= chrome_bape.PACKAGE_LIMIT
    assert job.result().json() == result.json()


def test_lost_archive_reply_recovers_without_reupload(job, monkeypatch):
    assert job.start().status_code == 200
    original_upload = job.files.upload
    verified = job.files.receipt

    def lose_reply(*args, **kwargs):
        output = original_upload(*args, **kwargs)

        def pending(scope, operation_id):
            if operation_id == output.operation_id:
                raise httpx.ReadTimeout("synthetic read not yet available")
            return verified(scope, operation_id)

        monkeypatch.setattr(job.files, "receipt", pending)
        raise httpx.ReadTimeout("synthetic lost upload response")

    monkeypatch.setattr(job.files, "upload", lose_reply)
    assert job.capture().status_code == 503 and job.result().status_code == 409
    assert job.result().json()["detail"] == "STOP_PROOF_OUTPUT_UNCONFIRMED"
    assert job.key().status_code == 409
    monkeypatch.setattr(job.files, "receipt", verified)
    result = job.result()
    assert result.status_code == 200, result.text
    assert result.json()["file_archive"]["state"] == "VERIFIED" and len(job.files.names) == 2
    assert job.key().status_code == 200 and job.start().status_code == 409


def test_revocation_while_computing_blocks_commit(job, monkeypatch):
    from p4 import bape_capture_routes
    review = bape_capture_routes.review_bape

    def revoke(*args, **kwargs):
        computed = review(*args, **kwargs)
        job.lease["binding_generation"] += 1
        return computed

    monkeypatch.setattr(bape_capture_routes, "review_bape", revoke)
    assert job.start().status_code == 200 and job.capture().status_code == 403
    assert "result" not in job.state.get(job.tid) and len(job.files.names) == 1


@pytest.mark.parametrize("changes", [
    {"export_confirmed": False}, {"shop_id": "23"}, {"tool": "anf"}, {"brand_id": "other"},
    {"application_id": "other"}, {"operation": "other"},
])
def test_bape_archive_route_rejects_non_browser_tasks_before_retry(job, monkeypatch, changes):
    pilot = job.client.app.state.pilot
    owned = pilot.owned
    monkeypatch.setattr(pilot, "owned", lambda *args: {**owned(*args), **changes})
    monkeypatch.setattr(pilot.authority, "bind", lambda *_: pytest.fail("unexpected binding"))
    assert job.client.post(job.path + "/bape-archive/retry", headers=WRITE).status_code == 404


@pytest.mark.parametrize("suffix", ["/archive/retry", "/bape-archive/retry"])
def test_archive_retry_requires_original_owner_permissions(job, suffix, monkeypatch):
    assert job.start().status_code == 200
    upload = job.files.upload
    sent = []

    def delayed(scope, operation_id, **fields):
        sent.append((scope, operation_id, fields))
        raise httpx.ReadTimeout("synthetic delayed receipt")

    monkeypatch.setattr(job.files, "upload", delayed)
    assert job.capture().status_code == 503
    path = job.path + suffix
    other = {**WRITE, "Cookie": f"{SESSION}=other; {CSRF}=synthetic-csrf"}
    assert job.client.post(path, headers=other).status_code == 404
    for action in ("execute", "file.upload", "view"):
        job.permissions.remove(action)
        assert job.client.post(path, headers=WRITE).status_code == 403
        job.permissions.append(action)
    assert job.client.post(path, headers=WRITE).status_code == 503
    assert len(job.files.names) == 1 and not job.closures
    (scope, operation_id, fields), = sent
    upload(scope, operation_id, **fields)
    for _ in range(2):
        response = job.client.post(path, headers=WRITE)
        assert response.status_code == 200 and response.json()["task_id"] == job.tid
        assert response.json()["file_archive"]["output"]["state"] == "VERIFIED"
        assert "result" not in response.json()
        assert len(job.files.names) == 2 and len(sent) == 1 and not job.closures


def test_in_flight_calculation_is_not_reported_missing(job, monkeypatch):
    from p4 import bape_capture_routes
    review = bape_capture_routes.review_bape

    def observe(*args, **kwargs):
        monkeypatch.setattr(bape_capture_routes, "review_bape", review)
        assert chrome_bape.PROCESSING in job.state.get(job.tid)
        assert job.result().json()["detail"] == "BAPE_CAPTURE_PROCESSING"
        assert job.capture().json()["detail"] == "BAPE_CAPTURE_PROCESSING"
        assert job.client.post(job.path + "/archive/retry", headers=WRITE).status_code == 409
        assert chrome_bape.PROCESSING not in job.input().json()
        return review(*args, **kwargs)

    monkeypatch.setattr(bape_capture_routes, "review_bape", observe)
    assert job.start().status_code == job.capture().status_code == 200
    assert chrome_bape.PROCESSING not in job.state.get(job.tid) and len(job.files.names) == 2


def test_interrupted_processor_may_resume_only_the_exact_packet_after_expiry(job, monkeypatch):
    from fastapi import HTTPException
    from p4 import bape_capture_routes

    def interrupted(*args, **kwargs):
        raise HTTPException(503, "SYNTHETIC_INTERRUPTION")

    assert job.start().status_code == 200
    with monkeypatch.context() as patch:
        patch.setattr(bape_capture_routes, "review_bape", interrupted)
        assert job.capture().status_code == 503
    assert job.result().json()["detail"] == "BAPE_CAPTURE_PROCESSING"
    assert job.key().status_code == job.cancel_key().status_code == 409

    def expired(current):
        current[chrome_bape.PROCESSING]["at"] = (datetime.now(timezone.utc) - timedelta(seconds=181)).isoformat()

    job.state.mutate(job.tid, expired)
    assert job.result().json()["detail"] == "BAPE_CAPTURE_NOT_RECEIVED"
    job.facts["file"]["task_id"] = "102"
    assert job.capture().status_code == 409
    job.facts["file"]["task_id"] = "101"
    assert job.capture().status_code == 200 and len(job.files.names) == 2


def test_inventory_is_required_and_immutable_before_export(job):
    assert job.progress(bape_export_started=True, bape_intent=job.facts["intent"]).status_code == 409
    assert job.start(inventory="not-a-hash").status_code == 422
    assert job.start().status_code == 200
    assert job.start(inventory="1" * 64).status_code == 409
    assert job.input().json()["bape_inventory_sha256"] == INVENTORY


@pytest.mark.parametrize("changed", [None, "product", "sku", "id", "price", "enabled"])
def test_full_inventory_blocks_equal_count_replacements_even_outside_target_rows(job, changed):
    # The sole target matches. A non-target row in the middle of the export changes.
    _, _, capture, _ = fixture("12.30")
    with ZipFile(BytesIO(capture)) as archive:
        workbook = load_workbook(BytesIO(archive.read("catalog.xlsx")))
    other, last = "BCDEFGHIJKLMN", "CDEFGHIJKLMNO"
    for code, product_id, sku_id in ((other, "10", "11"), (last, "2", "3")):
        workbook["SPU信息"].append([code, product_id])
        workbook["SKU信息"].append([code, code + "01", sku_id, None, "0", "100", "是"])
    if changed == "product":
        workbook["SPU信息"]["B4"] = "17"
    elif changed is not None:
        column, value = {"sku": ("B", other + "02"), "id": ("C", "12"),
                         "price": ("E", "0.01"), "enabled": ("G", "否")}[changed]
        workbook["SKU信息"][column + "4"] = value
    stream = BytesIO()
    with ZipFile(stream, "w") as archive:
        archive.writestr("catalog.xlsx", book_bytes(workbook))
    content = stream.getvalue()
    job.facts["file"].update(sha256=sha256(content).hexdigest(), size=len(content))
    job.facts["intent"].update(expected_products=3, expected_skus=3)
    inventory = digest([[["1", CODE], ["10", other], ["2", last]],
        [["11", other + "01", other, 0, False], ["2", CODE + "01", CODE, 1230, True], ["3", last + "01", last, 0, False]]])
    assert job.start(inventory=inventory).status_code == 200
    result = job.capture(content=content)
    if changed is None:
        assert result.status_code == 200, result.text
        assert job.state.get(job.tid)["result"]["outcome"] == "PASS"
    else:
        assert result.status_code == job.result().status_code == 422
        assert job.key().status_code == 409 and len(job.files.names) == 1
        assert "result" not in job.state.get(job.tid)


def test_inventory_digest_has_exact_cents_and_js_string_order_across_chunks():
    from p4.bape_inventory import _sale_cents, _update
    rows = [(str(i), "规格" + str(i)) for i in range(4100)]
    expected = digest(sorted(rows))
    actual = sha256()
    _update(actual, [canonical(row) for row in rows])
    assert actual.hexdigest() == expected
    assert [_sale_cents(x) for x in ("0", "0.00", "1.2", "0.29", "90071992547409.91")] == [
        0, 0, 120, 29, 9_007_199_254_740_991]
    for raw in ("", None, "NaN", "Infinity", "-0.01", "0.021", "0.29000000000000000000000000001", "90071992547409.92"):
        with pytest.raises(ValueError):
            _sale_cents(raw)


@pytest.mark.parametrize("rows", [[], [[CODE, None], [None, "12.30"]], [[" ", "12.30"]]])
def test_empty_target_rejected_before_export(job, rows):
    task, source, _, _ = fixture()
    book = load_workbook(BytesIO(source))
    book.active.delete_rows(2)
    for row in rows:
        book.active.append(row)
    response = job.client.post(PREFIX + "/bape/price-verifications",
        headers={**WRITE, "Idempotency-Key": "empty-target"},
        files={"file": ("source.xlsx", book_bytes(book))},
        data=dict(brand_id=BRAND, application_id=APP, shop_id=SHOP,
                  mapping=json.dumps(task["parameters"]["mapping"]), export_confirmed="true"))
    assert response.status_code == 422 and response.json()["detail"] == "BAPE_MAPPING_REJECTED_BEFORE_CREATE"
    assert len(job.files.names) == 1 and not job.closures
    assert [r["task_id"] for r in job.state.listing("owner", BRAND, APP, [SHOP], 0)["items"]] == [job.tid]


def test_targets_beyond_preview_and_zero_are_not_empty():
    from p4.bape_routes import validate_workbook_mapping
    task, source, _, _ = fixture()
    book = load_workbook(BytesIO(source))
    book.active.delete_rows(2)
    book.active["A15"], book.active["B15"] = CODE, 0
    original = load_workbook(BytesIO(book_bytes(book)), read_only=True)
    try:
        validate_workbook_mapping(original, task["parameters"]["mapping"], require_target=True)
    finally:
        original.close()


def test_store22_rejects_invalid_mapping_before_creating_or_dispatching(job):
    task, source, _, _ = fixture()
    for field in ({"price_column": 1}, {"price_column": 3}, {"sheet": "missing"}, {"header_row": 3}):
        mapping = {**task["parameters"]["mapping"], **field}
        response = job.client.post(PREFIX + "/bape/price-verifications",
            headers={**WRITE, "Idempotency-Key": "invalid-columns"},
            files={"file": ("source.xlsx", source)},
            data=dict(brand_id=BRAND, application_id=APP, shop_id=SHOP,
                      mapping=json.dumps(mapping), export_confirmed="true"))
        assert response.status_code == 422 and response.json()["detail"] == "BAPE_MAPPING_REJECTED_BEFORE_CREATE"
    assert len(job.files.names) == 1 and not job.closures
    assert [r["task_id"] for r in job.state.listing("owner", BRAND, APP, [SHOP], 0)["items"]] == [job.tid]


@pytest.mark.parametrize("profile", ["legacy-with-core", "missing-trust"])
def test_store22_cannot_fall_back_to_employee_agent_on_either_creation_route(job, profile):
    ws = job.client.app.state.pilot
    app = create_pilot_app(None, ws.authority, list(ws.scopes.values()), service=ws.service,
        workspace_clients=ws.state.clients, enrolled_review_profile=profile != "legacy-with-core",
        stop_proof_verifier=ws.stop_proof_verifier if profile == "legacy-with-core" else None)
    task, source, _, _ = fixture()
    scope = dict(brand_id=BRAND, application_id=APP, shop_id=SHOP)
    headers = {**WRITE, "Idempotency-Key": "new-order"}
    with TestClient(app, base_url=ORIGIN, cookies={SESSION: "owner", CSRF: "synthetic-csrf"}) as client:
        for confirmation in ({}, {"export_confirmed": "true"}):
            response = client.post(PREFIX + "/bape/price-verifications", headers=headers,
                files={"file": ("source.xlsx", source)}, data={**scope, **confirmation,
                    "mapping": json.dumps(task["parameters"]["mapping"])})
            assert response.status_code == 503 and response.json()["detail"] == "BAPE_BROWSER_REVIEW_UNAVAILABLE"
        response = client.post(PREFIX + "/tasks", headers=headers, json=dict(**scope, tool="bape",
            operation="price_review", standard_sha256=task["standard_sha256"], parameters=task["parameters"]))
        assert response.status_code == 503 and response.json()["detail"] == "BAPE_BROWSER_REVIEW_UNAVAILABLE"
        assert len(job.files.names) == 1
        assert [r["task_id"] for r in job.state.listing("owner", BRAND, APP, [SHOP], 0)["items"]] == [job.tid]


SNAPSHOT = digest({"selling": {"count": 1, "ids_sha256": digest(["1"])}, "warehouse": {"count": 0},
                   "skus": {"count": 1}, "sha256": INVENTORY})
CHANGED = digest({"selling": {"count": 0, "ids_sha256": digest([])}, "warehouse": {"count": 1},
                  "skus": {"count": 1}, "sha256": INVENTORY})


def utc_millis(value):
    return value.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def rejection_headers(job, reason):
    record = job.facts["file"]
    return {"X-P4-Bape-Failure": reason, "X-P4-Bape-Intent": digest(job.facts["intent"]),
            "X-P4-Bape-Export-Id": record["task_id"], "X-P4-Bape-Capture": sha256(job.archive).hexdigest(),
            **({"X-P4-Bape-Snapshot": CHANGED,
                "X-P4-Bape-Created-At": utc_millis(datetime.fromisoformat(record["created_at"])),
                "X-P4-Bape-Downloaded-At": utc_millis(datetime.fromisoformat(record["downloaded_at"]))}
               if reason == "INVENTORY_CHANGED" else {})}


def register_snapshot(job, inventory=INVENTORY):
    original = job.facts["intent"]
    original["submitted_after"] = utc_millis(datetime.fromisoformat(original["submitted_after"]))
    intent = dict(bape_export_started=True, bape_intent=job.facts["intent"], bape_inventory_sha256=inventory,
                  bape_snapshot_sha256=SNAPSHOT)
    response = job.progress(**intent)
    assert response.status_code == 200, response.text
    current = job.input().json()
    assert response.json()["bape_snapshot_sha256"] == current["bape_snapshot_sha256"] == SNAPSHOT
    ids = original["baseline_ids"]
    assert job.state.get(job.tid)[chrome_bape.BASELINE] == {"ids": ids, "sha256": digest([digest(original), ids])}
    for view in (current, response.json()):
        assert chrome_bape.BASELINE not in view and "baseline_ids" not in view and "bape_intent" not in view
    assert job.progress(**intent).json() == response.json()
    assert job.progress(**dict(intent, bape_snapshot_sha256=CHANGED)).status_code == 409


@pytest.fixture(params=["INVENTORY_CHANGED", "CAPTURE_REJECTED"])
def rejected(job, request):
    reason = request.param
    if reason == "INVENTORY_CHANGED":
        register_snapshot(job)
    else:
        # A full, attributed export whose inventory doesn't match the original.
        register_snapshot(job, inventory="b" * 64)
        assert job.capture().status_code == job.result().status_code == 422
        assert job.state.get(job.tid)[chrome_bape.PROCESSING]["rejected"] is True
    return rejection_headers(job, reason)


def test_post_export_failure_requires_original_proof_and_survives_lost_ack(job, rejected, monkeypatch):
    assert job.cancel_key().status_code == job.key().status_code == 409
    key = job.key(**rejected).raise_for_status().json()
    proof = signed(key, job.tid)
    assert job.prove(no_export(key, job.tid), **rejected).status_code == 422
    assert job.prove(signed(key, "other"), **rejected).status_code == 422
    assert job.prove(proof).status_code == 409
    assert not job.closures
    with monkeypatch.context() as patch:
        patch.setattr(job.files, "certify_review_stop", lambda scope, body: {"task_id": "other"})
        assert job.prove(proof, **rejected).status_code == 503
    saved = job.state.get(job.tid)
    assert saved["state"] == "FAILED" and saved["failure_reason"] == "BAPE_EXPORT_REJECTED"
    assert saved[chrome_bape.REJECTION] == {
        "reason": rejected["X-P4-Bape-Failure"], "intent_sha256": digest(job.facts["intent"]),
        "export_id": "101", "export_sha256": sha256(job.archive).hexdigest(),
        "after_sha256": rejected.get("X-P4-Bape-Snapshot", "")}
    assert saved[chrome_bape.STOP] == digest(proof)
    assert not {"no_export_proof", "result", "result_receipt", "review_result", "capture_sha256"} & saved.keys()
    assert "output" not in saved["_pilot_archive"] and len(job.files.names) == 1
    assert job.key(**rejected).status_code == job.prove(signed(key, job.tid), **rejected).status_code == 409
    assert job.capture().status_code in (409, 422) and job.progress(revision=2).status_code == 409
    assert job.prove(proof, **rejected).json() == dict(state="RECORDED", task_id=job.tid,
        execution_id="execution", proof_sha256=digest(proof))
    receipt, = job.closures
    assert receipt["failure"] == "BAPE_EXPORT_REJECTED" and receipt["proof_sha256"] == digest(proof)
    assert "result_id" not in receipt and "output_file_id" not in receipt
    assert chrome_bape.REJECTION not in job.input().json()


def test_post_export_failure_rejects_wrong_signer_binding_headers_and_owner(job, rejected, monkeypatch):
    key = job.key(**rejected).raise_for_status().json()
    proof = signed(key, job.tid)
    for changed in ({"X-P4-No-Export": "true"}, {"X-P4-Not-Sent-Intent": digest(job.facts["intent"])},
                    {"X-P4-Bape-Intent": "1" * 64}, {"X-P4-Bape-Export-Id": "0"}, {"X-P4-Bape-Capture": "bad"},
                    {"X-P4-Bape-Snapshot": SNAPSHOT}, {"X-P4-Bape-Failure": "UNKNOWN"}):
        headers = {**rejected, **changed}
        assert job.key(**headers).status_code == job.prove(proof, **headers).status_code == 409
    for key, value in rejected.items():
        duplicate = [*DEVICE.items(), *rejected.items(), (key, value)]
        assert job.client.post(job.path + "/stop-credential", headers=duplicate, content=PROOF).status_code == 409
        assert job.client.post(job.path + "/stop-proof", headers=duplicate, json=proof).status_code == 409
    for key, value in (("X-P4-Bape-Export-Id", "102"), ("X-P4-Bape-Capture", "1" * 64)):
        assert job.prove(proof, **{**rejected, key: value}).status_code in (409, 422)
    for key, value in (("employee_id", "other"), ("binding_generation", 8), ("fencing_token", 9),
                       ("lease_id", "other"), ("lease_expires_at", "2000-01-01T00:00:00Z")):
        with monkeypatch.context() as patch:
            patch.setitem(job.lease, key, value)
            assert job.key(**rejected).status_code == job.prove(proof, **rejected).status_code == 403
    job.files.receipts.clear()
    assert job.key(**rejected).status_code == job.prove(proof, **rejected).status_code == 409
    assert not job.closures


def test_post_export_failure_hidden_until_core_receives_original_terminal_event(job, rejected):
    proof = signed(job.key(**rejected).json(), job.tid)
    assert job.prove(proof, **rejected).status_code == 200

    def views():
        listing = job.client.get(PREFIX + "/tasks", params={"brand_id": BRAND, "application_id": APP}).json()
        return job.client.get(job.path).json(), listing["items"][0]

    reason = rejected["X-P4-Bape-Failure"]
    for changes in ({}, {"dispatch_state": "FAILED"},
                    {"closure_state": "RECEIVED", "result_ref": None, "error_code": "BAPE_NO_EXPORT"},
                    {"error_code": "BAPE_EXPORT_REJECTED", "bape_rejection_reason": reason, "result_ref": job.tid}):
        job.execution.update(changes)
        for view in views():
            assert view["state"] == "UNKNOWN"
            assert "failure_reason" not in view and "bape_rejection_reason" not in view
    job.execution["result_ref"] = None
    for view in views():
        assert view["state"] == "FAILED" and view["failure_reason"] == "BAPE_EXPORT_REJECTED"
        assert view["bape_rejection_reason"] == reason
        assert not {"result", "review_outcome", "bape_snapshot_sha256", chrome_bape.REJECTION} & view.keys()
        assert not any(k.startswith("_chrome") for k in view)


@pytest.mark.parametrize("changed", [
    {"collection": {}}, {"review_result": {}}, {"result_receipt": {}}, {"capture_sha256": "a" * 64},
    {"no_export_proof": "a" * 64}, {"review_outcome": "FAIL"}, {"state": "UNKNOWN"},
    {"output": {"state": "NOT_STAGED", "files": [], "local_ref": None, "error": None}},
])
def test_post_export_change_cannot_sign_with_uncertain_or_output_state(job, changed):
    register_snapshot(job)
    headers = rejection_headers(job, "INVENTORY_CHANGED")
    proof = signed(job.key(**headers).json(), job.tid)
    job.state.mutate(job.tid, lambda task: (task["_pilot_archive"] if "output" in changed else task).update(changed))
    assert job.key(**headers).status_code == job.prove(proof, **headers).status_code == 409
    assert not job.closures


def test_post_export_failure_rejects_partial_processing_and_archived_uploads(job, monkeypatch):
    from fastapi import HTTPException
    from p4 import bape_capture_routes

    register_snapshot(job)
    changed = rejection_headers(job, "INVENTORY_CHANGED")
    refused = rejection_headers(job, "CAPTURE_REJECTED")
    proof = signed(job.key(**changed).json(), job.tid)
    assert job.key(**refused).status_code == 409

    def blocked():
        assert job.key(**refused).status_code == job.key(**changed).status_code == 409
        assert job.prove(proof, **changed).status_code == 409
        assert not job.closures

    assert job.capture(content=b"partial").status_code == 422
    blocked()
    with monkeypatch.context() as patch:
        def interrupted(*args, **kwargs):
            raise HTTPException(503, "SYNTHETIC_INTERRUPTION")
        patch.setattr(bape_capture_routes, "review_bape", interrupted)
        assert job.capture().status_code == 503
    blocked()
    expired = (datetime.now(timezone.utc) - timedelta(seconds=181)).isoformat()
    job.state.mutate(job.tid, lambda task: task[chrome_bape.PROCESSING].update(at=expired))
    blocked()
    job.files.pending = True
    assert job.capture().status_code == 503
    blocked()
    job.files.pending = False
    assert job.capture().status_code == 200
    blocked()


def test_post_export_change_upload_wins_before_failure_pin(job, monkeypatch):
    register_snapshot(job)
    headers = rejection_headers(job, "INVENTORY_CHANGED")
    proof = signed(job.key(**headers).json(), job.tid)
    original = job.state.mutate

    def interleave(tid, transition):
        monkeypatch.setattr(job.state, "mutate", original)
        chrome_bape.begin_upload(job.client.app.state.pilot, job.state.get(tid))
        return original(tid, transition)

    monkeypatch.setattr(job.state, "mutate", interleave)
    assert job.prove(proof, **headers).status_code == 409
    assert not job.closures and chrome_bape.STOP not in job.state.get(job.tid)


def test_post_export_change_cannot_backfill_old_or_unknown_progress(job):
    headers = rejection_headers(job, "INVENTORY_CHANGED")
    assert job.key(**headers).status_code == 409
    assert job.progress(bape_snapshot_sha256=None).status_code == 422
    assert job.progress(bape_snapshot_sha256=SNAPSHOT).status_code == 409
    assert job.start().status_code == 200
    assert job.progress(revision=2, bape_snapshot_sha256=SNAPSHOT).status_code == 409
    assert job.key(**headers).status_code == 409
    assert "bape_snapshot_sha256" not in job.input().json()
    assert chrome_bape.BASELINE not in job.state.get(job.tid)


def test_inventory_change_checks_baseline_and_receipt_at_both_steps(job):
    register_snapshot(job)
    headers = rejection_headers(job, "INVENTORY_CHANGED")
    proof = signed(job.key(**headers).raise_for_status().json(), job.tid)
    created, downloaded = "X-P4-Bape-Created-At", "X-P4-Bape-Downloaded-At"
    submitted = datetime.fromisoformat(job.facts["intent"]["submitted_after"].replace("Z", "+00:00"))

    def at(ms):
        return utc_millis(submitted + timedelta(milliseconds=ms))

    for changes in ({"X-P4-Bape-Export-Id": "100"}, {created: None}, {downloaded: None},
                    {created: at(-5001)}, {created: at(120001)}, {downloaded: at(-1)},
                    {created: at(1), downloaded: at(0)}, {downloaded: at(120000)},
                    {created: at(-5).replace("Z", "+00:00")}, {downloaded: at(0)[:-5] + "Z"},
                    {created: at(0)[:-1] + "0Z"}, {created: "2026-02-30T11:33:23.400Z"}):
        invalid = {k: v for k, v in {**headers, **changes}.items() if v is not None}
        assert job.key(**invalid).status_code == job.prove(proof, **invalid).status_code == 409
    for changes in ({created: at(-5000)}, {downloaded: at(1)}):
        valid = {**headers, **changes}
        assert job.key(**valid).status_code == 200
        assert job.prove(proof, **valid).status_code == 422
    assert not job.closures
    assert job.prove(proof, **headers).status_code == 200


def test_inventory_change_cannot_reuse_key_with_missing_or_changed_baseline(job):
    register_snapshot(job)
    headers = rejection_headers(job, "INVENTORY_CHANGED")
    proof = signed(job.key(**headers).raise_for_status().json(), job.tid)
    job.state.mutate(job.tid, lambda task: task[chrome_bape.BASELINE].update(ids=[]))
    assert job.key(**headers).status_code == job.prove(proof, **headers).status_code == 409
    job.state.mutate(job.tid, lambda task: task.pop(chrome_bape.BASELINE))
    assert job.key(**headers).status_code == job.prove(proof, **headers).status_code == 409
    assert not job.closures


def test_inventory_change_empty_registered_baseline_still_requires_download_before_stop(job):
    job.facts["intent"]["baseline_ids"] = []
    register_snapshot(job)
    headers = rejection_headers(job, "INVENTORY_CHANGED")
    headers["X-P4-Bape-Downloaded-At"] = utc_millis(datetime.now(timezone.utc) + timedelta(seconds=20))
    proof = signed(job.key(**headers).raise_for_status().json(), job.tid)
    assert job.prove(proof, **headers).status_code == 422
    assert not job.closures


def test_store22_submission_lookup_uses_owner_and_exact_original_key(job):
    path = PREFIX + "/bape/price-verifications/submission"
    params = dict(brand_id=BRAND, application_id=APP, shop_id=SHOP, idempotency_key=WRITE["Idempotency-Key"])
    original = job.state.get(job.tid)
    response = job.client.get(path, params=params)
    assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
    assert response.json() == dict(**params, employee_id="owner", state="FOUND", task_id=job.tid)
    # The fixture deliberately ignores the key filter. An unrelated row must fail closed.
    assert job.client.get(path, params={**params, "idempotency_key": "other"}).status_code == 503
    assert job.client.get(path, params={**params, "shop_id": "23"}).status_code == 404
    assert job.client.get(path, params={**params, "brand_id": "other"}).status_code == 404
    assert job.client.get(path, params={**params, "application_id": "other"}).status_code == 404
    job.client.cookies.set(SESSION, "other")
    missing = job.client.get(path, params=params)
    assert missing.status_code == 200
    assert missing.json() == dict(**params, employee_id="other", state="NOT_FOUND", task_id=None)
    job.permissions.remove("view")
    assert job.client.get(path, params=params).status_code == 403
    assert job.state.get(job.tid) == original and len(job.files.names) == 1 and not job.closures


def test_store22_submission_rejects_mismatched_original(job, monkeypatch):
    path = PREFIX + "/bape/price-verifications/submission"
    params = dict(brand_id=BRAND, application_id=APP, shop_id=SHOP, idempotency_key="previous")
    original = job.state.get(job.tid)
    original.pop("export_confirmed")
    monkeypatch.setattr(job.state, "find", lambda *_: original)
    match = job.client.get(path, params=params)
    assert match.status_code == 200 and match.json()["task_id"] == job.tid
    for key in ("employee_id", "brand_id", "application_id", "shop_id", "tool", "operation"):
        monkeypatch.setattr(job.state, "find", lambda *_: {**original, key: "wrong"})
        assert job.client.get(path, params=params).status_code == 503
