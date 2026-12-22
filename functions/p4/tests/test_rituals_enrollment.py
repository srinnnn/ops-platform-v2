"""Synthetic Rituals profile and HTTP contract. PDF integration uses the retained component."""
from base64 import urlsafe_b64decode
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import hmac
from io import BytesIO
import json
from time import time

from fastapi import HTTPException
from fastapi.testclient import TestClient
import httpx
import pytest

from platform_task_workspace import TaskWorkspaceClient
from p4 import cli
from p4.collector_stop_receipts import collector_run_id
from p4.pilot import PREFIX, create_pilot_app
from p4.pilot_state import projection, stamp
from p4.platform import canonical, digest
from p4.rituals_enrollment import SCOPE
from p4.stop_proof import StopProofVerifier, TrustedSigner
from p4.tests.test_enrolled_review_profile import enrolled, secret
from p4.tests.test_pilot_core_workspace import Authority, Core
from p4.tests.test_task_credential import AUTH, PROOF
from p4.web_device_authority import CoreReviewDevices

ROW = {**SCOPE, "channel_shops": {"mini_program": "9911", "wechat_shop": "wxaaaaaaaaaaaaaaaa"}}
BRAND, APP, SHOP = (ROW[key] for key in ("brand_id", "application_id", "shop_id"))
ROUTE = PREFIX + "/rituals"
DEVICE = {"Authorization": "Bearer fixture-device", "X-P4-Execution-Id": "test-execution"}
LEASE = dict(execution_id="test-execution", resource_id="device", resource_generation=2, lease_id="lease", fencing_token=7)
CODE = "00123456"


def test_historical_shop_configuration_does_not_install_employee_or_device_routes(monkeypatch):
    _, config, _, launched = enrolled(monkeypatch)
    config["review_pilots"].append({k: v for k, v in ROW.items() if k != "operation"})
    monkeypatch.setenv("OPS_FIRST_PILOTS_CONFIG_JSON", json.dumps(config))
    cli.main()
    assert not any("/rituals/" in route.path for route in launched[0].routes)
    assert len(launched[0].state.pilot.scopes) == 5


@pytest.mark.parametrize("invalid", [
    {"brand_id": "other"}, {"application_id": "other"}, {"shop_id": "unknown"},
    {"channel_shops": {"mini_program": "76"}}, {"workspace_secret_env": "OPS_P4_ANF_WORKSPACE_SECRET"},
    {"channel_shops": {"mini_program": "1", "wechat_shop": "wx"}}, {"untrusted": 1},
])
def test_reject_partial_or_cross_bound_enrollment(monkeypatch, invalid):
    _, config, _, launched = enrolled(monkeypatch)
    config["review_pilots"].append({**ROW, **invalid})
    monkeypatch.setenv("OPS_FIRST_PILOTS_CONFIG_JSON", json.dumps(config))
    with pytest.raises(ValueError, match="INVALID_ENROLLED_REVIEW_PROFILE"):
        cli.main()
    assert not launched


def test_minimal_projection_has_no_private_archive_keys_or_pdf_rows():
    task = {**ROW, "pilot": 1, "task_id": "a" * 32, "employee_id": "owner", "state": "AWAITING_ORIGINAL",
            "created_at": stamp(), "_pilot_archive": {}, "_rituals_pdf_parts": {"secret": "data"},
            "parameters": {"rows": [{"code": CODE}], "pdf_confirmation": {"batch_id": "test-batch"}},
            "standard_sha256": "b" * 64}
    row = projection(task)
    assert row["summary_version"] == "p4-review-v2" and row["identity"]["operation"] == "price"
    assert row["review_result"]["outcome"] == "UNKNOWN" and row["batch_id"] == "test-batch"
    assert not {"parameters", "channel_shops", "workspace_secret_env", "_rituals_pdf_parts"} & row.keys()


def retained():
    pytest.importorskip("p4.rituals_pdf", exc_type=ModuleNotFoundError)


def test_explicit_six_scope_profile(monkeypatch):
    retained()
    _, config, trust, launched = enrolled(monkeypatch)
    config["review_pilots"].append(ROW)
    key = "OPS_P4_RITUALS_STOP_PROOF_SECRET"
    trust.append(dict(key_id="synthetic-rituals", secret_env=key, brand_id=BRAND, application_id=APP, store_id=SHOP))
    monkeypatch.setenv(ROW["workspace_secret_env"], secret(9))
    monkeypatch.setenv(key, secret(23))
    monkeypatch.setenv("OPS_FIRST_PILOTS_CONFIG_JSON", json.dumps(config))
    monkeypatch.setenv("OPS_P4_STOP_PROOF_TRUST_JSON", json.dumps(trust))
    cli.main()
    assert len(launched[0].state.pilot.scopes) == 6
    assert any(route.path == ROUTE + "/pdf-confirmation" for route in launched[0].routes)


class Devices(Authority):
    calls = 0
    execution = None
    lose_dispatch = False

    def download(self, request, task, item):
        return {"file_id": item["file_id"]}

    def dispatch(self, request, task):
        self.calls += 1
        if self.lose_dispatch:
            raise httpx.ReadTimeout("no reply")
        self.execution = {"task_id": task["task_id"], "execution_id": LEASE["execution_id"],
                          "source_application": "ops-p4-review", "revision": 1, "dispatch_state": "QUEUED"}
        return self.execution["execution_id"]

    def read_execution(self, request, task):
        if isinstance(self.execution, Exception):
            raise self.execution
        return self.execution

    def lease(self, request, task):
        super().lease(request, task)
        if request.headers.get("X-P4-Execution-Id") != task["execution_id"]:
            raise HTTPException(403)
        return dict(LEASE, lease_id=request.headers.get("X-P4-Lease-Id", LEASE["lease_id"]))


class Files(Core):
    def upload(self, scope, operation_id, **fields):
        if fields["role"] == "result":
            self.output = json.loads(fields["content"])
        receipt = super().upload(scope, operation_id, **fields)
        if operation_id.startswith("rituals-pdf-"):
            self.part = (scope["task_id"], receipt.file_id, operation_id, fields["content"], fields["sha256"])
        return receipt

    def original(self, request):
        tid, file_id, operation, content, sha = self.part
        assert request.url.path == f"/rituals-pdf/{tid}/{file_id}/content"
        assert request.url.params["brand_id"] == BRAND
        assert request.headers["X-Rituals-PDF-Operation"] == operation
        return httpx.Response(200, content=content, headers={
            "Content-Type": "application/octet-stream", "X-File-SHA256": sha})

    def certify_review_stop(self, scope, proof):
        assert proof["output_file_id"] == "file-3" and proof["result_sha256"] == digest(self.output["result"])
        return dict(task_id=scope["task_id"], execution_id=LEASE["execution_id"], proof_sha256=proof["proof_sha256"])


@pytest.fixture
def session():
    retained()
    core = Files(commit_before_failure=True)
    core.fail_upload = 0
    authority = Devices()
    authority.session = lambda request: httpx.Client(
        base_url="https://fixture.invalid", transport=httpx.MockTransport(core.original))
    clients = {(BRAND, APP): TaskWorkspaceClient(core.http, "P4", APP, BRAND, lambda: BRAND)}
    trust = StopProofVerifier({"test": TrustedSigner((BRAND, APP, SHOP), b"synthetic")})
    app = create_pilot_app(None, authority, [ROW], service=core, workspace_clients=clients,
                           stop_proof_verifier=trust, enrolled_review_profile=True)
    with core.http, TestClient(app, headers={"X-Fixture-Brand": BRAND}) as client:
        yield client, core, authority


def confirmed(client, *, interrupted=False, codes=(CODE,)):
    from reportlab.pdfgen.canvas import Canvas
    buffer = BytesIO()
    sheet = Canvas(buffer, invariant=True)
    for i, code in enumerate(codes):
        sheet.drawString(50, 500 - i * 30, f"TU {code} PRODUCT CNY 25.50")
    sheet.save()
    pdf = buffer.getvalue()
    params = {"shop_id": SHOP, "brand_id": BRAND}
    response = client.post(ROUTE + "/pdf-inspection", params=params, content=pdf,
                           headers={"Content-Type": "application/pdf"})
    assert response.status_code == 200, response.text
    document = response.json()
    pin = document["document_sha256"]
    assert not document["approved"]
    regions = {row["code"]: row["regions"] for row in document["candidates"]}
    products = [dict(code=code, name="product", specification="1", price_minor=2550,
                     channels=["mini_program", "wechat_shop"], source_regions=regions[code]) for code in codes]
    review = dict(batch_id="fixture", documents=[pin], selected_pages={pin: [1]}, scope_attested={pin: True},
                  page_reviews={pin: [1]}, page_notes={}, excluded_codes={}, rows=products)
    response = client.post(ROUTE + "/pdf-confirmation", params=params, data={"review": json.dumps(review)},
                           headers={"Idempotency-Key": "fixture"}, files={"files": ("test.pdf", pdf, "application/pdf")})
    if interrupted:
        assert response.status_code == 503, response.text
        return next(iter(client.app.state.pilot.service.rows[(BRAND, APP)]))
    assert response.status_code == 201, response.text
    task = response.json()["task"]
    return task["task_id"]


def search_batch(codes, ids):
    pages = [dict(page=i // 20 + 1, total=len(ids), ids=ids[i:i + 20]) for i in range(0, len(ids) or 1, 20)]
    return dict(codes=codes, before=pages, after=deepcopy(pages))


def source_packets(task, amount, *, links=None):
    codes = task["codes"]
    data = dict(format="catalogue-source-v1", captured_at=time(), requested_codes=codes)
    listed = dict(id=1, code="x", status=3, sku_ids=list(range(7, 7 + len(codes))))
    mini_page = dict(page=1, pages=1, total=1, rows=[listed])
    mini_shop = dict(id="9911", name="mini", status=1)
    items = [dict(item_id=1, item_code="x", name=None, sku_id=i, sku_code=code, sku_status=1, store_sale_price=None)
             for i, code in enumerate(codes, 7)]
    mini = dict(data, channel="mini_program", shop_before=mini_shop, shop_after=mini_shop, before=[mini_page],
                after=[mini_page], queries=[dict(code=item["sku_code"], pages=[dict(mini_page, rows=[item])])
                                            for item in items])
    shop = [dict(id=ROW["channel_shops"]["wechat_shop"], name="shop")]
    if links is None:
        links = {3: [CODE]}
    products, details = [], []
    for pid, variants in links.items():
        skus = [dict(product_id=pid, sku_id=i, snapshot="r1", sku_code=code, status=5, detail_price=None)
                for i, code in enumerate(variants, 6)]
        ids = [row["sku_id"] for row in skus]
        products.append(dict(id=pid, sku_ids=ids, status=5, name=None,
                             quotes=[dict(sku_id=i, snapshot="r1", list_price=None) for i in ids]))
        details.append(dict(requested_id=pid, rows=skus))
    pages = [dict(page=i // 20 + 1, total=len(products), rows=products[i:i + 20])
             for i in range(0, len(products) or 1, 20)]
    wechat = dict(data, channel="wechat_shop", shop_before=shop, shop_after=shop,
                  before=pages, after=pages, details=details)
    if task.get("wechat_search") == "batch-v2":
        wechat["identity_source"] = "account-shop-id-v1"
        wechat["search_batches"] = []
        for i in range(0, len(codes), 2):
            group = codes[i:i + 2]
            hits = [str(pid) for pid, variants in links.items() if any(code.strip() in group for code in variants)]
            wechat["search_batches"].append(search_batch(group, hits))
    body = dict(task_id=task["task_id"], standard_sha256=task["standard_sha256"], captures=[mini, wechat])
    plan = dict(deepcopy(body), format="rituals-source-index-v1")
    for item in items:
        item.update(name="one", store_sale_price="25.50")
    for product, detail in zip(products, details):
        for quote, sku in zip(product["quotes"], detail["rows"]):
            if sku["sku_code"].strip() in codes:
                product.update(name="three")
                sku["detail_price"] = quote["list_price"] = amount
    return plan, body


def test_recover_only_own_unfinished_pdf_before_dispatch(session):
    client, core, _ = session
    core.fail_upload = 2
    tid = confirmed(client, interrupted=True)
    endpoint = ROUTE + "/tasks/" + tid + "/resume"
    core.pending_operation = False
    task = PREFIX + "/tasks/" + tid
    original = client.get(task).json()
    assert original["state"] == "AWAITING_ORIGINAL"
    assert client.post(task + "/dispatch").status_code == 409
    assert client.post(endpoint, headers={"X-Fixture-Owner": "other"}).status_code == 404
    packet = client.post(endpoint).json()
    assert packet["task_id"] == tid and packet["standard_sha256"] == original["standard_sha256"]
    assert packet["codes"] == [CODE] and len(core.uploads) == 2
    assert client.post(endpoint).status_code == 409
    assert client.post(task + "/dispatch").status_code == 200
    assert client.post(endpoint).status_code == 409


def test_read_confirmed_original_page_requires_owner_and_archive_digest(session):
    client, core, _ = session
    tid = confirmed(client)
    pin = core.part[-1]
    path = f"{ROUTE}/tasks/{tid}/pdf-sources/{pin}/pages/1"
    assert client.get(path, headers={"X-Fixture-Owner": "other"}).status_code == 404
    page = client.get(path)
    assert page.status_code == 200, page.text[:200]
    assert page.json()["document_sha256"] == pin and page.json()["base64"].startswith("iVBORw0KGgo")
    core.part = (*core.part[:-1], "0" * 64)
    assert client.get(path).status_code == 503


def test_unknown_dispatch_never_repeats(session):
    client, core, devices = session
    task = PREFIX + "/tasks/" + confirmed(client)
    devices.lose_dispatch = True
    assert client.post(task + "/dispatch").status_code == 503
    assert client.get(task).json()["state"] == "UNKNOWN"
    assert client.post(task + "/dispatch").json()["state"] == "UNKNOWN"
    assert devices.calls == 1 and len(core.uploads) == 2


def employee_views(client, task):
    detail = client.get(task)
    audit = client.get(task + "/audit")
    history = client.get(PREFIX + "/tasks", params={"brand_id": BRAND, "application_id": APP})
    for response in (detail, audit, history):
        assert response.status_code == 200, response.text
    row, = history.json()["items"]
    assert not {"parameters", "result", "review_result", "result_receipt"} & row.keys()
    return detail.json(), audit.json(), row


def assert_unconfirmed(client, task):
    for row in employee_views(client, task):
        assert row["state"] not in ("COMPLETED", "INCOMPLETE")
        assert row.get("review_outcome") is None and row.get("result_receipt") is None
        assert "result" not in row and "review_result" not in row
        assert row["file_archive"]["output"]["files"] == []


@pytest.mark.parametrize("amount,outcome,complete", [
    (2550, "PASS", True), (2549, "FAIL", True), (None, "INCOMPLETE", False), (2551, "FAIL", False),
])
def test_bound_device_review_and_receipts(session, amount, outcome, complete):
    client, core, devices = session
    tid = confirmed(client)
    task, device = PREFIX + "/tasks/" + tid, ROUTE + "/tasks/" + tid
    assert client.get(task).json()["state"] == "PREPARED"
    assert client.get(task, headers={"X-Fixture-Owner": "other"}).status_code == 404
    assert client.get(device + "/input", headers=DEVICE).status_code == 409
    assert client.post(task + "/dispatch").json()["state"] == "QUEUED"
    assert client.get(device + "/input").status_code == 403
    packet = client.get(device + "/input", headers=DEVICE).json()
    assert packet["stop_proof_required"] and packet["codes"] == [CODE] and "parameters" not in packet
    assert "wechat_search" not in packet
    plan, data = source_packets(packet, amount)
    if amount == 2551:
        data["captures"][0]["queries"][0]["pages"][0]["rows"][0]["store_sale_price"] = None
    for url in (ROUTE + "/tasks", device + "/captures", device + "/capture-plan"):
        assert client.post(url, json=data).status_code == 404
    assert client.post(task + "/results", headers=DEVICE, json={"result_id": tid, "details": {}}).status_code == 403
    post = lambda suffix, body: client.post(device + "/device-" + suffix, json=body, headers=DEVICE)
    if amount == 2550:
        browser_plan, browser_data = source_packets(dict(packet, wechat_search="batch-v2"), amount)
        assert post("plan", browser_plan).status_code == post("captures", browser_data).status_code == 422
        for document in (browser_plan, browser_data):
            document["captures"][1].pop("identity_source")
        assert post("plan", browser_plan).status_code == post("captures", browser_data).status_code == 422
        identity = deepcopy(plan)
        identity["captures"][1]["identity_source"] = "account-shop-id-v1"
        assert post("plan", identity).status_code == 422
    assert post("plan", dict(plan, task_id="0" * 32)).status_code == 409
    wrong = deepcopy(plan)
    wrong["captures"][0]["shop_before"]["id"] = "7722"
    assert post("plan", wrong).status_code == 422
    assert post("captures", data).status_code == 409
    assert post("plan", plan).status_code == 200
    wrong = deepcopy(data)
    wrong["captures"][1]["captured_at"] -= 2
    assert post("captures", wrong).status_code == 409
    assert post("captures", dict(data, result={"outcome": "PASS"})).status_code == 422
    if outcome == "FAIL":
        core.fail_upload = 3
        assert post("captures", data).status_code == 503
        assert post("captures", data).status_code == 503
        assert client.get(device + "/collector-result", headers=DEVICE).status_code == 503
        assert_unconfirmed(client, task)
        operation = core.uploads[-1]
        core.pending_operation = False
        replacement = {**DEVICE, "X-P4-Lease-Id": "replacement"}
        assert client.get(device + "/collector-result", headers=replacement).status_code == 409
        assert core.rows[(BRAND, APP)][tid]["payload"]["archive"]["output"]["state"] == "PENDING"
        assert client.get(device + "/collector-result", headers=DEVICE).status_code == 200
        assert len(core.uploads) == 3 and core.uploads[-1] == operation
    received = post("captures", data)
    assert received.status_code == 200, received.text
    assert len(core.uploads) == 3 and devices.calls == 1
    result = client.get(device + "/collector-result", headers=DEVICE).json()
    assert result["result"]["outcome"] == outcome
    assert result["review_result"]["complete"] is complete
    assert_unconfirmed(client, task)
    assert result["file_archive"]["inputs"]["files"][0]["name"] == "confirmed-standard.json"
    assert core.output["result"] == result["result"] and core.output["captures"] == data["captures"]
    assert digest(data["captures"]) == received.json()["capture_sha256"]
    summary = core.rows[(BRAND, APP)][tid]["summary"]
    assert summary["collection"]["state"] == "COMPLETE" and summary["collection"]["recordCount"] == 2
    assert summary["review_result"] == result["review_result"]
    assert summary["timing"]["executionMs"] >= 0 and summary["executionFinishedAt"]
    if outcome != "FAIL":
        assert summary["timing"]["deliveryMs"] >= 0 and summary["deliveryFinishedAt"]
    assert summary["batch_id"] == "fixture" and not {"parameters", "_rituals_index", "_rituals_pdf_parts"} & summary.keys()
    assert result["file_archive"]["state"] == "VERIFIED"
    artifact = result["file_archive"]["output"]["files"][0]
    run_id = collector_run_id(tid, digest(result["result"]), artifact)
    proof = dict(LEASE, task_id=tid, brand_id=BRAND, application_id=APP, store_id=SHOP, key_id="test",
                 input_sha256=packet["standard_sha256"], local_run_id=run_id, active_operations=0,
                 control_channel="CLOSED", version="P4_STOP_V1", stopped_at=stamp())
    signed = dict(payload=proof, signature=hmac.digest(b"synthetic", canonical(proof), "sha256").hex())
    assert client.post(task + "/stop-proof", json=signed, headers=DEVICE).json()["state"] == "RECORDED"
    closed = dict(devices.execution, dispatch_state="EXECUTION_COMPLETED", closure_state="RECEIVED",
                  result_ref=tid, result_sha256=digest(result["result"]), output_file_id=artifact["file_id"],
                  output_sha256=artifact["sha256"])
    if amount == 2550:
        for invalid in (None, httpx.ReadTimeout("unknown"), dict(closed, dispatch_state="FAILED"),
                        dict(closed, closure_state="PENDING"), dict(closed, output_file_id="wrong"),
                        dict(closed, result_ref="wrong"), dict(closed, result_sha256="a" * 64),
                        dict(closed, output_sha256="a" * 64), dict(closed, execution_id="other")):
            devices.execution = invalid
            assert_unconfirmed(client, task)
        assert client.post(task + "/files/" + artifact["file_id"] + "/access-authorizations").status_code == 409
        retry = client.post(task + "/archive/retry").json()
        assert not retry.get("review_outcome") and not retry.get("result")
    devices.execution = closed
    if amount == 2550:
        # Historical reads never renew an expired binding or dispatch a replacement.
        devices.bind = lambda *args: pytest.fail("history rebound the task")
        core.rows[(BRAND, APP)][tid]["payload"]["task"].pop("_execution_submission")
        assert client.post(task + "/files/" + artifact["file_id"] + "/access-authorizations").status_code == 200
    detail, audit, history = employee_views(client, task)
    for row in (detail, audit, history):
        assert row["state"] == ("COMPLETED" if complete else "INCOMPLETE")
        assert row["review_outcome"] == outcome
    assert history["execution_state"] == "EXECUTION_COMPLETED"
    assert detail["result"] == result["result"]


def browser_lease(devices, tid):
    headers = {**DEVICE, "Authorization": AUTH, "X-P4-Rituals-Search": "batch-v2",
               "X-P4-Resource-Id": "autostart-" + "a" * 32,
               "X-P4-Lease-Id": "lease", "X-P4-Fencing-Token": "7", "X-P4-Resource-Generation": "2"}
    lease = dict(LEASE, task_id=tid, resource_id=headers["X-P4-Resource-Id"], brand_id=BRAND,
                 employee_id="employee", application_id=APP, execution_target="EMPLOYEE_AGENT", execution_revision=2,
                 lease_expires_at=(datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat(),
                 binding_id="f" * 32, binding_generation=4, chrome_rituals_price=True)

    def core(request):
        assert request.headers["Authorization"] == AUTH
        assert request.url.path.endswith("/executions/test-execution/lease-checks")
        return httpx.Response(200, json=lease)
    devices.lease = CoreReviewDevices("https://fixture.invalid", brand=BRAND, application=APP,
                                      transport=httpx.MockTransport(core)).lease
    return headers, lease


def test_browser_verifies_account_shop_before_plan_and_before_archive(session):
    client, core, devices = session
    tid = confirmed(client)
    assert client.post(PREFIX + "/tasks/" + tid + "/dispatch").status_code == 200
    device = ROUTE + "/tasks/" + tid
    headers, _ = browser_lease(devices, tid)
    packet = client.get(device + "/input", headers=headers).json()
    plan, data = source_packets(packet, 2550)
    shop = dict(id=packet["channel_shops"]["wechat_shop"], name="shop")
    wrong = dict(shop, id="wxbbbbbbbbbbbbbbbb")
    renamed = dict(shop, name="other")
    blank = dict(shop, name="  ")

    for path, body in (("plan", plan), ("captures", data)):
        endpoint = device + "/device-" + path
        mini, wechat = body["captures"]
        missing = dict(wechat)
        missing.pop("identity_source")
        for invalid in (
            missing, dict(wechat, identity_source="direct"), dict(wechat, identity_source=None),
            dict(wechat, shop_before=[]), dict(wechat, shop_after=[]),
            dict(wechat, shop_before=[shop, shop]), dict(wechat, shop_after=[shop, wrong]),
            dict(wechat, shop_before=[wrong]), dict(wechat, shop_after=[wrong]),
            dict(wechat, shop_before=[wrong], shop_after=[wrong]),
            dict(wechat, shop_before=[renamed]), dict(wechat, shop_after=[renamed]),
            dict(wechat, shop_before=[blank], shop_after=[blank]),
            dict(wechat, shop_after=[dict(shop, id=shop["id"] + " ")]),
            dict(wechat, shop_before=[dict(shop, merchant_id="other")]),
        ):
            rejected = client.post(endpoint, headers=headers, json=dict(body, captures=[mini, invalid]))
            assert rejected.status_code == 422, rejected.text
        mixed = dict(body, captures=[dict(mini, identity_source="account-shop-id-v1"), wechat])
        assert client.post(endpoint, headers=headers, json=mixed).status_code == 422
        if path == "plan":
            assert "device_plan" not in client.get(device + "/input", headers=headers).json()
        else:
            # Consistency within the final capture cannot replace the original identity on the plan.
            changed = dict(wechat, shop_before=[renamed], shop_after=[renamed])
            assert client.post(endpoint, headers=headers, json=dict(body, captures=[mini, changed])).status_code == 409
        assert len(core.uploads) == 2
        accepted = client.post(endpoint, headers=headers, json=body)
        assert accepted.status_code == 200, accepted.text
    assert core.output["captures"] == data["captures"] and core.output["result"]["outcome"] == "PASS"


def test_browser_search_paging_cross_group_skus_and_archive(session):
    client, core, devices = session
    codes = [CODE, "00123457", "00123458"]
    tid = confirmed(client, codes=codes)
    assert client.post(PREFIX + "/tasks/" + tid + "/dispatch").status_code == 200
    device = ROUTE + "/tasks/" + tid
    headers, _ = browser_lease(devices, tid)
    packet = client.get(device + "/input", headers=headers).json()
    assert packet["codes"] == codes
    links = {i: [CODE] for i in range(1, 22)}
    links[1] += [" " + codes[2] + " ", "unrelated"]
    links[2].append(codes[2])
    links[22] = [codes[2]]
    plan, data = source_packets(packet, 2550, links=links)
    post = lambda path, body: client.post(device + "/device-" + path, json=body, headers=headers)
    shop = plan["captures"][1]
    first, last = shop["search_batches"]
    page, tail = first["before"]
    assert tail["ids"] == ["21"] and last["before"][0]["ids"] == ["1", "2", "22"]

    def reject(**changes):
        bad = dict(plan, captures=[plan["captures"][0], dict(shop, **changes)])
        response = post("plan", bad)
        assert response.status_code == 422, response.text

    reject(requested_codes=codes[::-1])
    reject(search_batches=[first])
    reject(search_batches=[last, first])
    reject(search_batches=[dict(first, codes=codes[:1]), dict(last, codes=codes[1:])])
    reject(search_batches=[dict(first, extra=1), last])
    reject(search_batches=[dict(first, after=[page]), last])
    for pages in ([page], [page, tail, tail], [page, dict(tail, page=1)], [page, dict(tail, total=20)],
                  [page, dict(tail, ids=[])], [page, dict(tail, ids=["1"])], [page, dict(tail, ids=[21])],
                  [page, dict(tail, ids=["21 "])], [page, dict(tail, extra=1)], [dict(page, page=True), tail],
                  [dict(page, total="21"), tail], [dict(page, ids=page["ids"][::-1]), tail]):
        reject(search_batches=[dict(first, before=pages, after=pages), last])
    # Every exact match must appear in its group. A hit in the other group cannot cover it.
    for bad_hits in (["1", "22"], ["1", "2", "3", "22"], ["1", "2"]):
        reject(search_batches=[first, search_batch(codes[2:], bad_hits)])
    reject(details=shop["details"][1:])
    reject(details=shop["details"][::-1])
    # The remaining SKUs still cover both groups. The missing one must fail catalogue validation.
    reject(details=[dict(shop["details"][0], rows=shop["details"][0]["rows"][:2]), *shop["details"][1:]])
    reject(after=[dict(shop["after"][0], rows=shop["after"][0]["rows"][::-1]), shop["after"][1]])
    misplaced = deepcopy(plan)
    misplaced["captures"][0]["search_batches"] = [first]
    assert post("plan", misplaced).status_code == 422
    duplicate = canonical(plan).replace(b'"search_batches":', b'"search_batches":[],"search_batches":', 1)
    assert client.post(device + "/device-plan", content=duplicate, headers=headers).status_code == 422
    assert "device_plan" not in client.get(device + "/input", headers=headers).json()

    selected = post("plan", plan).json()
    assert selected["plan_sha256"] == digest(plan["captures"])
    assert len(selected["fields"]["wechat_shop"]["details"]) == 24
    assert [0, 2] not in selected["fields"]["wechat_shop"]["details"]
    bad = deepcopy(data)
    # Reordering only shared products leaves the aggregate unchanged but changes the plan.
    bad["captures"][1]["search_batches"][1] = search_batch(codes[2:], ["2", "1", "22"])
    assert post("captures", bad).status_code == 409
    bad["captures"][1]["search_batches"][1] = search_batch(codes[2:], ["1", "22"])
    assert post("captures", bad).status_code == 422
    bad = deepcopy(data)
    bad_shop = bad["captures"][1]
    bad_shop["after"] = deepcopy(bad_shop["before"])
    bad_shop["after"][1]["rows"][0]["quotes"][0]["list_price"] = 2500
    assert post("captures", bad).status_code == 422
    bad_shop["after"][1]["rows"][0]["quotes"][0]["list_price"] = 2550
    bad_shop["after"][1]["rows"][0]["name"] = "changed"
    assert post("captures", bad).status_code == 422
    assert len(core.uploads) == 2
    receipt = post("captures", data)
    assert receipt.status_code == 200 and receipt.json()["capture_sha256"] == digest(data["captures"])
    result = client.get(device + "/collector-result", headers=headers).json()["result"]
    assert result["outcome"] == "INCOMPLETE" and not result["complete"]
    a, b, c = [row["channels"]["wechat_shop"] for row in result["rows"]]
    assert len(a["matches"]) == 21 and a["status"] == "PASS"
    assert not b["matches"] and b["reasons"] == ["NOT_FOUND"]
    assert [item["product_id"] for item in c["matches"]] == ["1", "2", "22"] and c["status"] == "PASS"
    assert core.output["captures"] == data["captures"] and len(core.uploads) == 3


def test_browser_zero_hits_requires_one_empty_page_and_never_passes(session):
    client, core, devices = session
    tid = confirmed(client)
    assert client.post(PREFIX + "/tasks/" + tid + "/dispatch").status_code == 200
    device = ROUTE + "/tasks/" + tid
    headers, _ = browser_lease(devices, tid)
    packet = client.get(device + "/input", headers=headers).json()
    plan, data = source_packets(packet, 2550, links={})
    for pages in ([], [dict(page=1, total=False, ids=[])], [dict(page=1, total=0, ids=["1"])]):
        bad = deepcopy(plan)
        bad["captures"][1]["search_batches"][0].update(before=pages, after=pages)
        assert client.post(device + "/device-plan", headers=headers, json=bad).status_code == 422
    selected = client.post(device + "/device-plan", headers=headers, json=plan)
    assert selected.status_code == 200 and not selected.json()["fields"]["wechat_shop"]["details"]
    receipt = client.post(device + "/device-captures", headers=headers, json=data)
    assert receipt.status_code == 200 and receipt.json()["complete"] is False
    assert core.output["result"]["outcome"] == "INCOMPLETE" and core.output["captures"] == data["captures"]


def test_browser_lease_plan_recovery_archive_and_signed_closure(session):
    client, core, devices = session
    tid = confirmed(client)
    task, device = PREFIX + "/tasks/" + tid, ROUTE + "/tasks/" + tid
    assert client.post(task + "/dispatch").json()["state"] == "QUEUED"
    headers, lease = browser_lease(devices, tid)
    get = lambda path: client.get(device + "/" + path, headers=headers)
    post = lambda path, body: client.post(device + "/device-" + path, json=body, headers=headers)
    credential = lambda: client.post(task + "/stop-credential", headers=headers, content=PROOF)
    stop = lambda body: client.post(task + "/stop-proof", headers=headers, json=body)
    assert credential().status_code == 409
    for key, bad in (("binding_generation", True), ("binding_id", ""), ("chrome_rituals_price", False),
                     ("employee_id", "other"), ("lease_expires_at", "2020-01-01T00:00:00Z")):
        valid, lease[key] = lease[key], bad
        assert get("input").status_code == 403
        lease[key] = valid
    headers.pop("X-P4-Rituals-Search")
    for version in (None, "batch-v0", "batch-v1"):
        if version:
            headers["X-P4-Rituals-Search"] = version
        incompatible = get("input")
        assert incompatible.status_code == 409 and incompatible.json() == {"detail": "RITUALS_SEARCH_VERSION_REQUIRED"}
    headers["X-P4-Rituals-Search"] = "batch-v2"
    duplicate = [*headers.items(), ("X-P4-Rituals-Search", "batch-v1")]
    assert client.get(device + "/input", headers=duplicate).status_code == 409
    packet = get("input").json()
    assert packet["wechat_search"] == "batch-v2"
    assert packet["chrome_rituals_price"] and packet["binding_generation"] == 4
    assert packet["binding_id"] == lease["binding_id"] and "device_plan" not in packet
    plan, data = source_packets(packet, 2550)
    old_plan, old_data = source_packets(dict(packet, wechat_search=None), 2550)
    assert post("plan", old_plan).status_code == 422
    selection = post("plan", plan).json()
    assert selection["format"] == "rituals-source-fields-v1"
    assert selection["plan_sha256"] == digest(plan["captures"])
    assert post("captures", old_data).status_code == 422
    assert get("input").json()["device_plan"] == selection
    assert post("plan", plan).json() == selection
    assert get("collector-result").status_code == 503
    headers["X-P4-Rituals-Plan"] = selection["plan_sha256"]
    before = core.rows[(BRAND, APP)][tid]["revision"]
    missing = get("collector-result")
    assert missing.status_code == 409 and missing.json()["detail"] == "RITUALS_CAPTURE_NOT_RECEIVED"
    assert core.rows[(BRAND, APP)][tid]["revision"] == before
    lease.pop("chrome_rituals_price")
    assert get("input").status_code == 403
    lease["chrome_rituals_price"] = True
    lease["binding_generation"] = 5
    assert get("input").status_code == post("captures", data).status_code == 403
    lease["binding_generation"] = 4
    fresh, captured = source_packets(packet, 2549)
    updated = post("plan", fresh).json()
    assert get("collector-result").json()["detail"] == "RITUALS_CAPTURE_PLAN_MISMATCH"
    headers["X-P4-Rituals-Plan"] = updated["plan_sha256"]
    assert post("plan", plan).status_code == post("captures", data).status_code == 409
    assert credential().status_code == 409
    core.fail_upload = 3
    assert post("captures", captured).status_code == 503
    assert get("collector-result").status_code == 503
    assert credential().status_code == 409
    core.pending_operation = False
    result = get("collector-result").json()
    assert "pending_captures" not in core.rows[(BRAND, APP)][tid]["payload"]["task"]["_rituals_index"]
    assert result["chrome_rituals_price"] and result["binding_generation"] == 4
    assert result["complete"] and result["result"]["outcome"] == "FAIL"
    output, = result["file_archive"]["output"]["files"]
    assert result["local_run_id"] == collector_run_id(tid, digest(result["result"]), output)
    assert result["result_sha256"] == digest(core.output["result"])
    assert core.output["captures"] == captured["captures"]
    assert result["capture_sha256"] == digest(captured["captures"])
    original = dict(core.file_receipts)
    core.file_receipts.clear()
    assert credential().status_code == 409
    core.file_receipts.update(original)
    assert post("plan", fresh).status_code == 409
    assert client.post(task + "/stop-credential", headers=headers, content=b"B" * 43).status_code == 403
    issued = credential().json()
    assert_unconfirmed(client, task)

    def signed(run, *, native=False):
        payload = dict(issued["scope"], key_id="test" if native else issued["key_id"], version="P4_STOP_V1",
                       local_run_id=run, active_operations=0, control_channel="CLOSED", stopped_at=stamp())
        key = b"synthetic" if native else urlsafe_b64decode(issued["key"] + "=")
        return dict(payload=payload, signature=hmac.digest(key, canonical(payload), "sha256").hex())

    assert stop(signed(result["local_run_id"], native=True)).status_code == 422
    assert stop(signed("0" * 32)).status_code == 422
    proof = signed(result["local_run_id"])
    assert stop(proof).json()["state"] == "RECORDED"
    index = core.rows[(BRAND, APP)][tid]["payload"]["task"]["_rituals_index"]
    assert index["stop_sha256"] == digest(proof)
    assert credential().status_code == 409
    assert stop(proof).status_code == 200
    assert stop(signed(result["local_run_id"])).status_code == 409
    assert len(core.uploads) == 3 and devices.calls == 1
    assert "_rituals_index" not in client.get(task).json()


def test_browser_late_capture_wins_before_replan_and_missing_archive_recovers_same_operation(session):
    client, core, devices = session
    tid = confirmed(client)
    device = ROUTE + "/tasks/" + tid
    assert client.post(PREFIX + "/tasks/" + tid + "/dispatch").status_code == 200
    headers, lease = browser_lease(devices, tid)
    packet = client.get(device + "/input", headers=headers).json()
    plan, body = source_packets(packet, 2550)
    selected = client.post(device + "/device-plan", headers=headers, json=plan).json()
    headers["X-P4-Rituals-Plan"] = selected["plan_sha256"]
    result = lambda: client.get(device + "/collector-result", headers=headers)
    assert result().json()["detail"] == "RITUALS_CAPTURE_NOT_RECEIVED"
    replacement, _ = source_packets(packet, 2549)
    core.fail_upload = 3
    core.commit_before_failure = False
    assert client.post(device + "/device-captures", headers=headers, json=body).status_code == 503
    stale = client.post(device + "/device-plan", headers=headers, json=replacement)
    assert stale.status_code == 409 and stale.json()["detail"] == "REVIEW_ALREADY_STARTED"
    original_id = core.uploads[-1]
    frozen = deepcopy(core.output)
    row = core.rows[(BRAND, APP)][tid]
    assert row["payload"]["task"]["_rituals_index"]["pending_captures"] == body["captures"]
    assert "_rituals_index" not in row["summary"]
    assert result().status_code == 503 and len(core.uploads) == 3
    core.pending_operation = False
    lease["binding_generation"] += 1
    assert result().status_code == 403 and len(core.uploads) == 3
    lease["binding_generation"] -= 1
    row["payload"]["task"]["_rituals_index"]["pending_captures"].pop()
    assert result().json()["detail"] == "TASK_RECEIPT_CONFLICT" and len(core.uploads) == 3
    row["payload"]["task"]["_rituals_index"]["pending_captures"] = body["captures"]
    response = result()
    assert response.status_code == 200, response.text
    assert response.json()["capture_sha256"] == digest(body["captures"])
    assert core.uploads[2:] == [original_id, original_id] and core.output == frozen
    assert "pending_captures" not in row["payload"]["task"]["_rituals_index"]
    assert result().status_code == 200 and len(core.uploads) == 4 and devices.calls == 1
