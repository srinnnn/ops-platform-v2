from contextlib import closing
from datetime import datetime, timedelta
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from time import sleep

import httpx
import pytest
from fastapi.testclient import TestClient
from openpyxl import Workbook

from p4.core_files import ServiceFileReceipt
from p4.pilot import create_pilot_app
from p4.pilot_authority import PilotAuthority
from p4.pilot_worker import run_af_hco_review_assignment
from p4.web_authority import CSRF, SESSION

APP = "p4-anf-hco-review"
ORIGIN = "https://pilot.test"
WRITE = {"Origin": ORIGIN, "X-CSRF-Token": "test-csrf", "Idempotency-Key": "one"}
SCOPES = [
    dict(brand=b, tool="anf", brand_id=b.lower(), shop_id=b + "0S01", application_id=APP)
    for b in ("ANF", "HCO")
]


class Files:
    def __init__(self):
        self.data = {}
        self.receipts = {}
        self.fail_once = True
        self.attempts = []
        self.http = httpx.Client(
            base_url=ORIGIN, transport=httpx.MockTransport(lambda req: httpx.Response(201))
        )

    def workload_bearer(self):
        return "test"

    def receipt(self, scope, operation_id):
        return self.receipts.get(operation_id)

    def upload(self, scope, operation_id, role, name, content, sha256):
        self.attempts.append(operation_id)
        if self.fail_once:
            self.fail_once = False
            raise httpx.ReadTimeout("synthetic disconnection")
        rec = ServiceFileReceipt(operation_id, "file" + operation_id, len(content), sha256, role, name)
        self.data[operation_id] = content
        self.receipts[operation_id] = rec
        return rec

    def read_original(self, scope, operation_id, **expected):
        return self.data[operation_id]


@pytest.mark.parametrize("brand", ["ANF", "HCO"])
def test_scoped_review_from_original_engine(tmp_path, brand, monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "tools/anf"))
    from anf.app import create_review_app as anf_app
    from anf.domain import Activity, SHANGHAI, store_for_brand
    from anf.pioneer import ProductPage
    from anf.service import Settings

    class Browser:
        def __init__(self, profile):
            self.evidence = []
            self.product_progress = {}
            self.stage = "synthetic"

        def begin(self, *args):
            pass

        def set_brand(self, brand):
            self.brand = brand

        def collect_products(self, aid, progress, source, on_page):
            now = datetime.now(SHANGHAI)
            shop = store_for_brand(self.brand)
            on_page(ProductPage(1, 1, ("SYNTHETIC01",), source, "a" * 64, 0, now.isoformat(), aid, shop))
            return Activity(
                aid,
                "SYNTHETIC",
                "生效中",
                now - timedelta(hours=1),
                now + timedelta(hours=1),
                "SYNTHETIC",
                (shop,),
            ), ["SYNTHETIC01"]

        def collect_activities(self, *args):
            return []

        def close(self):
            pass

    active = True
    execution = None
    row = next(v for v in SCOPES if v["brand"] == brand)
    files = Files()

    def core(req):
        nonlocal execution
        import json

        path = req.url.path
        emp = "foreign" if "foreign" in req.headers.get("Cookie", "") else "employee"
        if path.endswith("/me"):
            return httpx.Response(200, json={"employee_id": emp})
        if path.endswith("/permissions"):
            assert req.url.params["brand_id"] == row["brand_id"]
            return httpx.Response(
                200,
                json={
                    "brand_id": row["brand_id"],
                    "employee_id": emp,
                    "permissions": [
                        dict(action=a, module_id="P4", application_id=APP)
                        for a in ("view", "execute")
                        if active
                    ],
                },
            )
        if "/service-task-bindings/" in path:
            return httpx.Response(200, json={"state": "ACTIVE", "binding_id": "binding"})
        if path.endswith("/my-review-executions"):
            execution = {
                "task_id": json.loads(req.content)["task_id"],
                "execution_id": "execution",
                "source_application": "ops-p4-review",
            }
            return httpx.Response(202, json=execution)
        if "/my-review-executions/" in path:
            return httpx.Response(200 if execution else 404, json=execution)
        if path.endswith("/lease-checks"):
            body = json.loads(req.content)
            assert "cookie" not in req.headers and body["brand_id"] == row["brand_id"]
            if req.headers["authorization"] != "Bearer valid" or body["fencing_token"] != 7:
                return httpx.Response(403)
            return httpx.Response(
                200,
                json={
                    **body,
                    "employee_id": "employee",
                    "execution_id": "execution",
                    "execution_target": "EMPLOYEE_AGENT",
                },
            )
        if path.endswith("/access-authorizations"):
            fid = path.split("/")[-2]
            return httpx.Response(201, json={"file_id": fid, "authorization_id": "grant"})
        if path.endswith("/content"):
            if req.url.params.get("authorization_id") != "grant":
                return httpx.Response(403)
            return httpx.Response(200, content=files.data[path.split("/")[-2].removeprefix("file")])
        raise AssertionError(path)

    authority = PilotAuthority(ORIGIN, ORIGIN, files, transport=httpx.MockTransport(core))
    app = create_pilot_app(tmp_path / "p4", authority, SCOPES, service=files)
    localapp = anf_app(
        Settings(tmp_path / "app", tmp_path / "profile", tmp_path / "reviews"),
        Browser,
        archive_token="synthetic",
    )
    with (
        TestClient(app, base_url=ORIGIN) as api,
        TestClient(localapp, headers={"Authorization": "Bearer synthetic"}) as local,
    ):
        book = Workbook()
        book.active.title = "standard"
        book.active.append(["Brand", "Price Flag", "商品编号"])
        book.active.append([brand, "RL", "SYNTHETIC01"])
        stream = BytesIO()
        book.save(stream)
        original = stream.getvalue()
        body = {k: row[k] for k in ("tool", "brand_id", "shop_id", "application_id")}
        body.update(
            operation="activity_review",
            standard_sha256=sha256(original).hexdigest(),
            parameters={"activity_id": "P123", "sheets": ["standard"]},
        )
        prefix = "/api/p4/v1/tasks"
        assert api.post(prefix, json=body, headers=WRITE).status_code == 401
        api.cookies.update({SESSION: "employee", CSRF: "test-csrf"})
        assert api.post(prefix, json=body, headers={"Idempotency-Key": "one"}).status_code == 403
        assert api.post(prefix, json={**body, "shop_id": "other"}, headers=WRITE).status_code == 404
        result = api.post(prefix, json=body, headers=WRITE)
        result.raise_for_status()
        tid = result.json()["task_id"]
        path = prefix + "/" + tid
        query = {"brand_id": row["brand_id"], "application_id": APP}
        assert (
            api.get("/api/p4/v1/pilot-shops", params=query).json()["items"][0]["shop_id"] == row["shop_id"]
        )
        assert [item["task_id"] for item in api.get(prefix, params=query).json()["items"]] == [tid]
        assert api.post(prefix, json=body, headers=WRITE).json()["task_id"] == tid
        assert api.post(path + "/dispatch", headers=WRITE).status_code == 409
        r = api.put(path + "/original", headers={**WRITE, "X-P4-Filename": "source.xlsx"}, content=original)
        assert r.status_code == 503
        pending = api.get(path + "/audit").json()["file_archive"]["inputs"]
        assert pending["state"] == "PENDING" and pending["files"][0]["file_id"] is None
        assert api.post(path + "/archive/retry", headers=WRITE).json()["state"] == "PREPARED"
        r = api.put(path + "/original", headers={**WRITE, "X-P4-Filename": "source.xlsx"}, content=original)
        assert r.status_code == 200, r.text
        assert files.attempts[:2] == [pending["files"][0]["operation_id"]] * 2
        assert api.post(path + "/dispatch", headers=WRITE).json()["execution_id"] == "execution"
        assert api.get(path + "/input").status_code == 403
        assignment = dict(
            task_id=tid,
            execution_id="execution",
            brand_id=row["brand_id"],
            application_id=APP,
            execution_target="EMPLOYEE_AGENT",
            lease_id="lease",
            fencing_token=7,
            payload_ref=tid,
            task_type="review",
        )
        with closing(
            TestClient(
                app,
                base_url=ORIGIN,
                headers={
                    "Authorization": "Bearer valid",
                    "X-P4-Resource-Id": "device",
                    "X-P4-Resource-Generation": "1",
                },
            )
        ) as device:
            lease = {"X-P4-Execution-Id": "execution", "X-P4-Lease-Id": "lease", "X-P4-Fencing-Token": "7"}

            def progress(revision, state, **override):
                return device.post(
                    path + "/progress",
                    headers={**lease, **override},
                    json={"status": state, "revision": revision},
                )

            assert progress(1, "WAITING_FOR_USER", **{"X-P4-Fencing-Token": "6"}).status_code == 403
            assert progress(1, "WAITING_FOR_USER").status_code == 200
            assert progress(1, "WAITING_FOR_USER").status_code == 200
            assert progress(1, "RUNNING").status_code == 409
            assert progress(3, "RUNNING").status_code == 409
            assert progress(2, "AUTH_EXPIRED").status_code == 200
            assert api.get(path).json()["state"] == "AUTH_EXPIRED"
            receipt = run_af_hco_review_assignment(
                device,
                local,
                assignment,
                journal=tmp_path / "device.json",
                verify_lease=lambda: None,
                wait=lambda _: sleep(0.01),
            )
            assert progress(4, "UNKNOWN").status_code == 409
        assert receipt["result_id"] and receipt["result_sha256"]
        task = api.get(path).json()
        assert task["state"] == "COMPLETED" and task["review_outcome"] == "PASS"
        assert task["file_archive"]["state"] == "VERIFIED" and len(files.receipts) == 2
        fid = task["file_archive"]["inputs"]["files"][0]["file_id"]
        file_path = path + "/files/" + fid
        assert (
            api.post(file_path + "/access-authorizations", headers=WRITE).json()["authorization_id"]
            == "grant"
        )
        assert api.get(file_path, params={"authorization_id": "grant"}).content == original
        api.cookies.set(SESSION, "foreign")
        assert api.get(path).status_code == 404
        api.cookies.set(SESSION, "employee")
        active = False
        assert api.get(path + "/audit").status_code == 403
        assert api.get(file_path, params={"authorization_id": "grant"}).status_code == 403
