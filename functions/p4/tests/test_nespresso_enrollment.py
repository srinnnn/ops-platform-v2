"""Synthetic Core, XLSX and capture only. No live browser, merchant or external traffic."""
from hashlib import sha256
from io import BytesIO
import json
from zipfile import ZipFile

from fastapi.testclient import TestClient
import httpx
import pytest

from platform_task_workspace import TaskWorkspaceClient
from p4.collector_stop_receipts import CollectorStopControl, NESPRESSO_APP as APP, SCOPES
from p4.nespresso_device import collect
from p4.nespresso_routes import validate_scope
from p4.pilot import PREFIX, create_pilot_app
from p4.pilot_worker import BrandCollectorWorker
from p4.rituals_device import RitualsArchivePending
from p4.stop_proof import StopProofVerifier, TrustedSigner
from p4.tests.test_nespresso_engine import workbook
from p4.tests.test_pilot_core_workspace import Core
from p4.tests.test_rituals_enrollment import Devices, LEASE
from p4.web_device_worker import ExecutionReconciliationRequired

BRAND, SHOP = "c"*32, "900001"
SCOPE = dict(brand_id=BRAND, shop_id=SHOP, application_id=APP)
ROW = dict(**SCOPE, brand="Nespresso", tool="nespresso", operation="price_review",
           workspace_secret_env="OPS_P4_NESPRESSO_WORKSPACE_SECRET")
PATH = PREFIX + "/nespresso"


class Files(Core):
    def upload(self, scope, operation_id, **fields):
        if fields["role"] == "result":
            self.output = fields["content"]
        else:
            self.source = fields["content"]
        return super().upload(scope, operation_id, **fields)

    def read_original(self, scope, op, *, expected_size, expected_sha256):
        assert len(self.source) == expected_size and sha256(self.source).hexdigest() == expected_sha256
        return self.source

    def certify_review_stop(self, scope, proof):
        assert proof["output_sha256"] == sha256(self.output).hexdigest()
        self.closed = proof
        return dict(task_id=scope["task_id"], execution_id=LEASE["execution_id"], proof_sha256=proof["proof_sha256"])


@pytest.fixture
def session(monkeypatch):
    monkeypatch.setenv("OPS_P4_NESPRESSO_BRAND_ID", BRAND)
    monkeypatch.setenv("OPS_P4_NESPRESSO_SHOP_ID", SHOP)
    monkeypatch.setitem(SCOPES, APP, (BRAND, SHOP, "nespresso"))
    core = Files(commit_before_failure=True)
    core.fail_upload = 0
    authority = Devices()
    clients = {(BRAND, APP): TaskWorkspaceClient(core.http, "P4", APP, BRAND, lambda: BRAND)}
    trust = StopProofVerifier({"test": TrustedSigner((BRAND, APP, SHOP), b"synthetic")})
    app = create_pilot_app(None, authority, [ROW], service=core, workspace_clients=clients,
                           stop_proof_verifier=trust, enrolled_review_profile=True)
    with core.http, TestClient(app, headers={"X-Fixture-Brand": BRAND}) as client:
        yield client, core, authority


def prepare(client):
    raw = workbook(["123456", "测试A", None, 102])
    files = {"file": ("registration.xlsx", raw)}
    preview = client.post(PATH + "/inspection", files=files, data=SCOPE).raise_for_status().json()
    params = dict(source_sha256=preview["sha256"], mapping=dict(sheet="报名", **preview["sheets"][0]["suggestion"]),
                  statuses=["活动中"], start_date="2026-12-01", end_date="2026-12-15")
    def create(**changes):
        return client.post(PATH + "/tasks", headers={"Idempotency-Key": "fixture"}, files=files,
                           data={**SCOPE, "parameters": json.dumps({**params, **changes})})
    assert create(statuses=["all"]).status_code == create(end_date="2026-10-01").status_code == 422
    detail = create().raise_for_status().json()
    assert detail["state"] == "PREPARED" and create().json()["task_id"] == detail["task_id"]
    tid = detail["task_id"]
    assert client.post(PREFIX + "/tasks/" + tid + "/dispatch").raise_for_status().json()["state"] == "QUEUED"
    return tid


def capture(plan):
    assert set(plan) == {"shop_id", "start_date", "end_date", "statuses"}
    return dict(**plan, shop_after=SHOP, channel="淘宝直播", completedStatuses=plan["statuses"],
                coverage=[dict(productId="123456", marketingId="111111", expectedCount=1, expectedIds=["123"])],
                scanSummary={"活动中":{"1":1}}, commission=[], records=[dict(
                    productId="123456", marketingId="111111", status="活动中", activity="合成活动",
                    spec="测试A", price="101", singleSku=False, skuId="123", time="2026-12-15T10:00:00Z")])


def test_enrolled_profile_requires_explicit_workspace_and_signer(monkeypatch):
    from p4 import cli
    from p4.tests.test_enrolled_review_profile import enrolled, secret

    _, config, trust, launched = enrolled(monkeypatch)
    config["review_pilots"].append(ROW)
    key = "OPS_P4_NESPRESSO_STOP_PROOF_SECRET"
    trust.append(dict(key_id="synthetic-nespresso", secret_env=key, brand_id=BRAND, application_id=APP, store_id=SHOP))
    monkeypatch.setenv("OPS_P4_NESPRESSO_BRAND_ID", BRAND)
    monkeypatch.setenv("OPS_P4_NESPRESSO_SHOP_ID", SHOP)
    monkeypatch.setenv(ROW["workspace_secret_env"], secret(9))
    monkeypatch.setenv(key, secret(23))
    monkeypatch.setenv("OPS_FIRST_PILOTS_CONFIG_JSON", json.dumps(config))
    monkeypatch.setenv("OPS_P4_STOP_PROOF_TRUST_JSON", json.dumps(trust))
    cli.main()
    assert len(launched[0].state.pilot.scopes) == 6
    assert any(route.path == PATH + "/tasks/{tid}/device-captures" for route in launched[0].routes)


def test_reject_wrong_store_partial_data_and_device_verdict(session, monkeypatch):
    client, _, _ = session
    tid = prepare(client)
    path = PATH + "/tasks/" + tid
    headers = {"Authorization": "Bearer fixture-device", "X-P4-Execution-Id": LEASE["execution_id"]}
    assert client.get(path + "/input").status_code == 403
    task = client.get(path + "/input", headers=headers).raise_for_status().json()
    assert "mapping" not in task and "parameters" not in task
    facts = capture({k: task[k] for k in ("shop_id", "statuses", "start_date", "end_date")})
    packet = {k: task[k] for k in ("task_id", "execution_id", "standard_sha256", "plan_sha256")}
    for changes in ({"shop_after": "1"}, {"end_date": "2026-12-02"}, {"completedStatuses": []},
                    {"channel": "其他"}, {"scanSummary": {}}, {"outcome": "PASS"},
                    {"records": [{**facts["records"][0], "result": "一致"}]}):
        assert client.post(path + "/device-captures", json={**packet, "captures": {**facts, **changes}},
                           headers=headers).status_code == 422
    assert client.get(PREFIX + "/tasks/" + tid + "/input/content", headers=headers).status_code == 409
    assert client.post(PREFIX + "/tasks/" + tid + "/results", json={"result_id":tid, "details":{}},
                       headers=headers).status_code == 403
    with pytest.raises(ValueError):
        validate_scope({**ROW, "shop_id": "1"})
    monkeypatch.delenv("OPS_P4_NESPRESSO_SHOP_ID")
    with pytest.raises(ValueError):
        validate_scope(ROW)


@pytest.mark.parametrize("second_spec", ["测试B", "测试 · A"])
def test_one_matching_price_must_not_hide_a_missing_second_sku(session, second_spec):
    client, core, _ = session
    path = PATH + "/tasks/" + prepare(client)
    headers = {"Authorization": "Bearer fixture-device", "X-P4-Execution-Id": LEASE["execution_id"]}
    task = client.get(path + "/input", headers=headers).raise_for_status().json()
    packet = {k:task[k] for k in ("task_id", "execution_id", "standard_sha256", "plan_sha256")}
    facts = capture({k:task[k] for k in ("shop_id", "statuses", "start_date", "end_date")})
    facts["records"][0]["price"] = "102"
    item = facts["coverage"][0]
    for coverage in ([], [dict(item, expectedCount=2, expectedIds=[])],
                     [dict(item, expectedCount=2, expectedIds=["123", "124"])],
                     [dict(item, expectedIds=["124"])], [item, item]):
        response = client.post(path + "/device-captures", headers=headers,
                               json={**packet, "captures":dict(facts, coverage=coverage)})
        assert response.status_code == 422
        assert not hasattr(core, "output")
    facts["coverage"][0].update(expectedCount=2, expectedIds=["123", "124"])
    facts["records"].append(dict(facts["records"][0], skuId="124", spec=second_spec, price="102"))
    assert client.post(path + "/device-captures", headers=headers, json={**packet, "captures":facts}).is_success
    result = client.get(path + "/collector-result", headers=headers).json()["result"]
    assert result["outcome"] == "INCOMPLETE" and result["complete"] is False
    if second_spec == "测试 · A":
        assert result["counts"] == {"匹配待确认": 2}


@pytest.mark.parametrize("failure", ["none", "reply-lost", "post-lost", "input-timeout", "login", "browser-start"])
def test_claim_upload_resume_and_confirmed_result(session, tmp_path, failure):
    disconnect = failure in ("reply-lost", "post-lost")
    packets = []
    client, core, authority = session
    tid = prepare(client)
    events, calls = [], []
    assignment = dict(task_id=tid, payload_ref=tid, brand_id=BRAND, application_id=APP,
                      source_application="ops-p4-review", message_type="EXECUTION_ASSIGNMENT",
                      execution_target="EMPLOYEE_AGENT", **LEASE)
    pending = disconnect

    def automate(req):
        op = req.url.path.split("/")[-1]
        data = json.loads(req.content) if req.content else {}
        if op == "claims":
            calls.append(op)
            return httpx.Response(200, json={"assignment":assignment})
        if op == "events":
            events.append(data["status"])
            if data["event_revision"] == 4:
                authority.execution.update(dispatch_state=data["status"], closure_state="RECEIVED",
                                           result_ref=tid, **core.closed)
            return httpx.Response(200, json=dict(dispatch_state=data["status"], event_id=data["event_id"],
                execution_revision=4, lease_current=True, business_validation_required=False, closure_state="RECEIVED"))
        assert op in ("lease-checks", "heartbeats", "device", "lease-renewals")
        return httpx.Response(200, json={**data, "execution_id":LEASE["execution_id"],
                                        "execution_revision":3, "revision":1})

    def devices(req):
        op = req.url.path.split("/")[-1]
        calls.append(op)
        if op == "input" and failure == "input-timeout" and calls.count(op) == 1:
            raise httpx.ReadTimeout("input unavailable")
        if op == "device-captures":
            packets.append(req.content)
            if failure == "post-lost" and len(packets) == 1:
                raise httpx.ConnectError("request never reached Functions")
        if pending and op == "collector-result":
            return httpx.Response(503)
        res = client.request(req.method, req.url.path, headers=dict(req.headers), content=req.content)
        if res.status_code == 409 and op == "collector-result":
            assert failure == "post-lost" and res.json()["detail"]["code"] == "NESPRESSO_CAPTURE_NOT_RECEIVED"
            calls.append("confirmed-missing")
            return httpx.Response(409, json=res.json())
        assert res.is_success, res.text
        if failure == "reply-lost" and op == "device-captures":
            raise httpx.ReadTimeout("lost reply")
        return httpx.Response(res.status_code, json=res.json())

    def worker():
        control = CollectorStopControl(tmp_path/"proof", ((BRAND, APP, SHOP),"test",b"synthetic"),
                                       lambda:True, lambda:None, tmp_path/"channel",
                                       crypt=lambda raw, decrypt=False: raw[::-1])
        def launch(plan, verify):
            verify()
            if failure in ("login", "browser-start") and "interrupted" not in calls:
                calls.append("interrupted")
                raise ValueError(failure)
            calls.append("browser")
            return capture(plan)
        def run(remote, _, assignment, *, verify_lease):
            return collect(remote, assignment, verify_lease, launch, control.rpc_stopped,
                           current.save_rituals_shutdown, crypt=control.crypt, wait=lambda _:None)
        current = BrandCollectorWorker(automation, remote, None, "device", 2, journal, scope=(BRAND, APP),
                                       task_id=tid, collector_control=control, runner=run, online=lambda _:True)
        return current

    journal = tmp_path/"assignment.json"
    headers = {"Authorization":"Bearer fixture-device", "X-P4-Resource-Id":"device", "X-P4-Resource-Generation":"2"}
    with httpx.Client(transport=httpx.MockTransport(automate), base_url="https://core.invalid/") as automation, \
         httpx.Client(transport=httpx.MockTransport(devices), base_url="https://device.invalid/", headers=headers) as remote:
        if failure in ("input-timeout", "login", "browser-start"):
            with pytest.raises((httpx.ReadTimeout, ValueError)):
                worker().step()
            saved = journal.read_text()
            assert "BEFORE_CAPTURE" in saved and "device-captures" not in calls
            journal.write_text(saved.replace('"lease_id": "lease"', '"lease_id": "other"'))
            with pytest.raises(ExecutionReconciliationRequired):
                worker().step()
            journal.write_text(saved)
        if disconnect:
            with pytest.raises(RitualsArchivePending):
                worker().step()
            assert not client.get(PREFIX + "/tasks/" + tid).json().get("result")
            saved = journal.read_text()
            assert "encrypted" in saved and "marketingId" not in saved
            assert len(packets) == 1
            journal.write_text(saved.replace('"lease_id": "lease"', '"lease_id": "other"'))
            with pytest.raises(ExecutionReconciliationRequired):
                worker().step()
            journal.write_text(saved)
            pending = False
        assert worker().step()
    assert calls.count("claims") == calls.count("browser") == 1
    if failure == "post-lost":
        assert len(packets) == 2 and packets[0] == packets[1]
        assert calls.index("confirmed-missing") < calls.index("device-captures", calls.index("device-captures") + 1)
    else:
        assert len(packets) == 1
    assert events[-4:] == ["RUNNING", "UPLOAD_PENDING", "VALIDATING", "EXECUTION_COMPLETED"]
    detail = client.get(PREFIX + "/tasks/" + tid).raise_for_status().json()
    assert detail["result"]["counts"] == {"价格不一致":1}
    assert detail["review_result"]["outcome"] == "FAIL"
    assert detail["collection"]["recordCount"] == 1
    assert len(core.uploads) == 2
    with ZipFile(BytesIO(core.output)) as archive:
        assert "价格不一致" in archive.read("review.csv").decode()
        assert json.loads(archive.read("capture.json"))["records"][0]["price"] == "101"

@pytest.mark.parametrize("case", ["before-upload", "not-committed", "committed", "repost", "tampered"])
def test_reserved_output_survives_service_restart(session, monkeypatch, case):
    client, core, authority = session
    tid = prepare(client)
    ws = client.app.state.pilot
    path = PATH + "/tasks/" + tid
    headers = {"Authorization":"Bearer fixture-device", "X-P4-Execution-Id": LEASE["execution_id"]}
    task = client.get(path + "/input", headers=headers).raise_for_status().json()
    facts = capture({k:task[k] for k in ("shop_id", "statuses", "start_date", "end_date")})
    packet = {k:task[k] for k in ("task_id", "execution_id", "standard_sha256", "plan_sha256")}
    packet["captures"] = facts
    if case == "before-upload":
        # Interrupt in the old gap between reserving the result and staging the file.
        # Both metadata and recovery material must already share the durable revision.
        def stop(*args, **kwargs):
            raise RuntimeError("process interrupted")
        with monkeypatch.context() as patches:
            patches.setattr(ws.state, "_finish", stop)
            with pytest.raises(RuntimeError, match="process interrupted"):
                client.post(path + "/device-captures", json=packet, headers=headers)
    else:
        core.fail_upload = 2
        core.commit_before_failure = case == "committed"
        assert client.post(path + "/device-captures", json=packet, headers=headers).status_code == 503
        # Core still cannot resolve the first PUT. No new PUT while status is unknown.
        assert client.get(path + "/collector-result", headers=headers).status_code == 503
        assert len(core.uploads) == 2
        core.pending_operation = False

    saved = ws.state.get(tid)
    staged = saved["_pilot_archive"]["output"]["files"][0]
    assert saved["review_started"] and saved["_nespresso_pending_capture"] == facts
    assert "_nespresso_pending_capture" not in ws.public(saved)
    assert "_nespresso_pending_capture" not in core.rows[BRAND, APP][tid]["summary"]
    assert client.post(path + "/device-captures", json={**packet, "captures":{**facts, "records":[]}},
                       headers=headers).status_code == 409
    assert client.get(path + "/collector-result", headers={**headers,"X-P4-Lease-Id":"other"}).status_code == 409
    if case == "tampered":
        def tamper(row):
            row["_nespresso_pending_capture"]["records"][0]["price"] = "102"
        ws.state.mutate(tid, tamper)
        assert client.get(path + "/collector-result", headers=headers).status_code == 503
        assert len(core.uploads) == 2
        return
    # Replace the Functions app, retaining only the Core task and file records.
    restarted = create_pilot_app(None, authority, [ROW], service=core, workspace_clients=ws.state.clients,
                                 stop_proof_verifier=ws.stop_proof_verifier, enrolled_review_profile=True)
    with TestClient(restarted) as fresh:
        if case == "repost":
            assert fresh.post(path + "/device-captures", json=packet, headers=headers).status_code == 200
        result = fresh.get(path + "/collector-result", headers=headers).raise_for_status().json()
        assert result["result"] == saved["result"]
        assert result["file_archive"]["state"] == "VERIFIED"
        assert fresh.get(path + "/collector-result", headers=headers).status_code == 200
    assert sha256(core.output).hexdigest() == staged["sha256"]
    assert core.uploads[1:] == [staged["operation_id"]] * (1 if case in ("committed", "before-upload") else 2)
    assert "_nespresso_pending_capture" not in ws.state.get(tid)
