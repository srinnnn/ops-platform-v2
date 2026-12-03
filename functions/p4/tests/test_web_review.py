from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from openpyxl import Workbook

from p4.platform import Store
from p4.web_authority import APP, BRAND, WebAuthority
from p4.web_review import create_web_app, report_findings


class Authority:
    def __init__(self):
        self.owner = "employee-1"
        self.intents = set()
        self.revoked = False

    def employee(self, request, action):
        return self.owner

    def intent(self, task):
        self.intents.add(task["task_id"])

    def device(self, request, employee):
        return {"state": "READY", "message": "fixture"}

    def dispatch(self, request, task):
        assert task["task_id"] in self.intents
        return "execution-1"

    def lease(self, request, task):
        if self.revoked or request.headers.get("authorization") != "Bearer isolated-device":
            raise HTTPException(403, "NO_LEASE")


def example():
    book = Workbook()
    sheet = book.active
    sheet.title = "试点"
    sheet.append(["商品ID", "SKU ID", "活动价", "到手价"])
    sheet.append(["123451", "111111", "19.00", "19.00"])
    stream = BytesIO()
    book.save(stream)
    return stream.getvalue()


@pytest.mark.parametrize("scheduled", [False, True])
def test_web_task_from_real_xlsx(tmp_path, scheduled):
    trust = Authority()
    app = create_web_app(tmp_path, trust)
    with TestClient(app) as client:
        api = "/api/p4/v2"
        blob = example()
        inp = client.post(api + "/inputs", params={"filename": "试点.xlsx"}, content=blob)
        assert inp.status_code == 201, inp.text
        path = api + "/inputs/" + inp.json()["upload_id"]
        form = {
            "sheet": "试点",
            "start_row": 2,
            "end_row": 2,
            "columns": {"item_id": "A", "sku_id": "B", "activity_price": "C", "target_price": "D"},
            "absent_fields": ["official_discount", "coupon_discount", "item_discount", "gift"],
            "phase_start": "2026-11-22T00:00:00+08:00",
            "phase_end": "2026-11-26T23:59:00+08:00",
            "shop_id": "试点店",
        }
        preview = client.post(path + "/preview", json=form)
        assert preview.status_code == 200, preview.text
        frozen = preview.json()
        assert frozen["entries"][0]["item_id"] == "123451"
        assert (
            client.post(path + "/preview", json=form).json()["input_manifest_ref"]
            == frozen["input_manifest_ref"]
        )
        creation = {k: frozen[k] for k in ("input_manifest_ref", "standard")} | {
            "tool": "biore",
            "operation": "review",
            "brand_id": BRAND,
            "application_id": APP,
            "shop_id": "试点店",
        }

        def create():
            return client.post(api + "/tasks", headers={"Idempotency-Key": "web-request-1"}, json=creation)

        first = create()
        assert first.status_code == 201, first.text
        tid = first.json()["task_id"]
        assert create().json()["task_id"] == tid
        recovered = client.get(api + "/tasks", params={"idempotency_key": "web-request-1"})
        assert [t["task_id"] for t in recovered.json()["items"]] == [tid]
        trust.intents.clear()
        assert client.post(api + "/tasks/" + tid + "/intent").is_success
        assert trust.intents == {tid}
        task = api + "/tasks/" + tid
        trust.owner = "employee-2"
        assert client.get(task).status_code == 404
        assert client.get(path).status_code == 404
        trust.owner = "employee-1"
        if scheduled:
            def schedule(request, row, due):
                assert row["input_manifest_ref"] == frozen["input_manifest_ref"]
                return {"task_id":tid,"execution_id":"execution-1","schedule_id":"schedule-1","status":"SCHEDULED"}
            trust.schedule = schedule
            form = {"due_at":"2030-01-01T01:00:00Z"}
            trust.owner="employee-2"
            assert client.post(task + "/schedule", json=form).status_code==404
            trust.owner="employee-1"
            assert client.post(task + "/schedule", json={**form, "employee_id":"other"}).status_code==422
            for _ in range(2):
                assert client.post(task + "/schedule", json=form).json()["schedule_id"]=="schedule-1"
            trust.schedules=lambda request: {"execution-1":{"task_id":tid,"status":"CANCELLED"}}
            assert client.get(task).json()["state"]=="CANCELLED"
            assert client.get(api+"/tasks").json()["items"][0]["execution_state"]=="CANCELLED"
            assert client.post(task + "/dispatch").status_code==409
        else:
            assert client.post(task + "/dispatch").status_code == 200
        assert client.get(task + "/input").status_code == 403
        auth = {"Authorization": "Bearer isolated-device"}
        snapshot = client.get(task + "/input", headers=auth).json()
        assert snapshot["standard_sha256"] == frozen["standard"]["sha256"]
        assert client.get(task + "/input/files/" + inp.json()["sha256"], headers=auth).content == blob
        assert client.post(
            task + "/progress",
            headers=auth,
            json={
                "execution_id": "execution-1",
                "channel": "oms",
                "status": "WAITING_LOGIN",
                "plan_id": "plan-1",
                "run_id": "run-1",
            },
        ).is_success
        assert client.get(task).json()["progress"]["oms"] == "WAITING_LOGIN"
        result = {
            "task_id": tid,
            "tool": "biore",
            "standard_sha256": snapshot["standard_sha256"],
            "complete": False,
            "outcome": "UNKNOWN",
            "details": {
                "run": {
                    "id": "run-1",
                    "plan_id": "plan-1",
                    "plan_sha256": snapshot["standard_sha256"],
                    "status": "COMPLETED",
                    "finalization": {"stage": "complete"},
                    "report": {"checked": 0, "expected": 5, "conclusion": "INCOMPLETE"},
                }
            },
        }
        msg = {"execution_id": "execution-1", "result_id": "result-1", "result": result}
        receipt = client.post(task + "/results", headers=auth, json=msg)
        assert receipt.is_success, receipt.text
        assert client.post(task + "/results", headers=auth, json=msg).json() == receipt.json()
        assert client.get(task + "/result-receipts/result-1", headers=auth).json() == receipt.json()
        assert client.get(task).json()["review_outcome"] == "UNKNOWN"
        trust.revoked = True
        assert client.get(task + "/input", headers=auth).status_code == 403
        assert client.get(task + "/result-receipts/result-1", headers=auth).status_code == 403
    app.state.store.db.close()


def test_employee_authority_fails_closed():
    authority = WebAuthority("https://portal.example", "https://core.example", None)
    request = SimpleNamespace(
        cookies={"__Host-ops-core-session": "test", "__Host-ops-core-csrf": "expected"},
        headers={"origin": "https://portal.example", "x-csrf-token": "wrong"},
        method="POST",
    )
    with pytest.raises(HTTPException) as err:
        authority.employee(request, "execute")
    assert err.value.status_code == 403
    assert authority.device(request, "e")["state"] == "UNAVAILABLE"
    with pytest.raises(HTTPException) as err:
        authority.dispatch(request, {})
    assert err.value.status_code == 503


def test_concurrent_create_uses_one_task_across_connections(tmp_path):
    stores = [Store(tmp_path) for _ in range(5)]
    try:

        def create(store):
            return store.create("employee", "same-click", {"tool": "biore"})["task_id"]

        with ThreadPoolExecutor(max_workers=len(stores)) as pool:
            assert len(set(pool.map(create, stores))) == 1
        with pytest.raises(ValueError, match="IDEMPOTENCY_CONFLICT"):
            stores[0].create("employee", "same-click", {"tool": "other"})
    finally:
        for store in stores:
            store.db.close()


def test_report_surfaces_only_the_matching_observation_metadata():
    row = {"entry_id": "item-1", "module": "gift", "status": "FAIL", "expected": "gift-A", "actual": "gift-B"}
    matched = {
        "entry_id": "item-1",
        "module": "gift",
        "evidence_id": "e1",
        "captured_at": "2026-11-23T02:00:00Z",
        "shop_name": "Shop A",
        "provenance": "browser",
        "source_url": "https://example/unused",
    }
    other = {**matched, "entry_id": "item-2", "evidence_id": "e2"}
    run = {"report": {"results": [row]}, "observations": [matched, other]}
    assert report_findings(run) == [
        {**row, **{k: matched[k] for k in ("evidence_id", "captured_at", "shop_name", "provenance")}}
    ]

def test_schedule_proxy_freezes_scope_and_validates_receipt():
    from datetime import datetime
    import json
    import httpx
    from p4.web_device_authority import CoreReviewDevices
    from p4.web_authority import CSRF, SESSION

    task = {"task_id":"a-task","shop_id":"test-shop","dispatch_issued_at":"2030-01-01T00:00:00Z"}
    due = datetime.fromisoformat("2030-01-01T12:00:00+00:00")
    request = SimpleNamespace(cookies={SESSION:"sample", CSRF:"example","extra":"private"}, headers={"X-CSRF-Token":"example"})
    wrong = False

    def core(req):
        assert req.method=="POST" and req.url.path.endswith("/automation/my-review-schedules")
        assert "private" not in req.headers["cookie"] and req.headers["x-csrf-token"]=="example"
        payload = json.loads(req.content)
        env = payload["envelope"]
        assert env["idempotency_key"]==env["task_id"]==env["payload_ref"]=="a-task"
        assert env["brand_id"]==BRAND and env["application_id"]==APP and env["expires_at"]=="2030-01-01T14:00:00Z"
        return httpx.Response(201,json={"schedule_id":"s","execution_id":"e","task_id":"wrong" if wrong else "a-task",
                                       "brand_id":BRAND,"application_id":APP,"status":"SCHEDULED","due_at":payload["due_at"]})

    devices = CoreReviewDevices("https://core.example.test",transport=httpx.MockTransport(core))
    assert devices.schedule(request,task,due)["execution_id"]=="e"
    wrong = True
    with pytest.raises(HTTPException) as error:
        devices.schedule(request,task,due)
    assert error.value.status_code==503

@pytest.mark.parametrize("advanced", ["RUNNING", "COMPLETED", "FAILED"])
def test_late_schedule_receipt_only_attaches_metadata(tmp_path, advanced):
    trust = Authority()
    app = create_web_app(tmp_path, trust)
    store = app.state.store
    task = store.create(trust.owner, "test", {"brand_id":BRAND,"application_id":APP,"tool":"biore","input_manifest_ref":"frozen"})
    tid = task["task_id"]
    path = "/api/p4/v2/tasks/"+tid+"/schedule"
    form = {"due_at":"2030-01-01T01:00:00Z"}
    receipt = {"task_id":tid,"execution_id":"ex","schedule_id":"sc","status":"DISPATCHED"}
    def delayed(request, row, due):
        # A verified device advanced the same task before HTTP returned.
        current = store.get(tid)
        store.update({**current,"execution_id":"ex","state":advanced},current["revision"])
        return receipt
    trust.schedule = delayed
    with TestClient(app) as client:
        assert client.post(path,json=form).status_code == 200
        current = store.get(tid)
        assert (current["state"],current["schedule_id"]) == (advanced,"sc")
        current.pop("schedule_id")
        store.update(current,current["revision"])
        # An ordinary immediate execution has no trusted schedule record.
        trust.schedules = lambda request: {}
        assert client.post(path,json=form).status_code == 409
        assert "schedule_id" not in store.get(tid)
        trust.schedules = lambda request: {"ex":receipt}
        assert client.post(path,json=form).status_code == 200
        current = store.get(tid)
        assert (current["state"],current["schedule_id"]) == (advanced,"sc")
