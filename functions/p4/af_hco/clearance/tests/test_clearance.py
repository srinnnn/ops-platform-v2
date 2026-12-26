"""Exercise P3 through the SIT router against a simulated Core only."""
from hashlib import sha256
from io import BytesIO
from urllib.parse import unquote
from zipfile import ZipFile

from fastapi.testclient import TestClient
import httpx
from openpyxl import load_workbook
import pytest

from p4.af_hco.clearance import APPLICATION_ID
from p4.af_hco.clearance.engine import CATEGORY_COLUMNS, PRICE_COLUMNS, calculate
from p4.af_hco.daily.tests.test_daily import CoreFixture, xlsx
from p4.af_hco.domain import BRAND_IDS, ReviewError
from p4.af_hco.sit_runtime import create_sit_app
from p4.af_hco.tests.test_af_hco_review import PUBLIC, sit_env
from p4.web_auth import CSRF_COOKIE, SESSION_COOKIE

BASE = "/api/p3/v1/af-hco/clearance/"
KEYS = {bid: c * 43 for bid, c in zip(BRAND_IDS.values(), "XY")}
FIRST, SECOND = "KIC_1-2-3-4", "KIC_2-3-4-5"


class ClearanceCore(CoreFixture):
    def __call__(self, request):
        path = request.url.path.removeprefix("/api/core/v1/")
        if path in ("me", "me/permissions"):
            employee = next(c.split("=")[1] for c in request.headers["cookie"].split("; ")
                            if c.startswith(SESSION_COOKIE + "="))
            if path == "me":
                return httpx.Response(200, json={"employee_id": employee})
            params = request.url.params
            assert params["module_id"] == "P3" and params["application_id"] == APPLICATION_ID
            actions = ["view"] if employee == "viewer" else ["view", "execute", "file.upload", "file.download"]
            return httpx.Response(200, json=dict(employee_id=employee, brand_id=params["brand_id"], permissions=[
                dict(module_id="P3", application_id=APPLICATION_ID, action=action) for action in actions]))
        prefix, module, app, brand, tasks, *tail = path.split("/")
        assert (prefix, module, app, tasks) == ("service-task-workspaces", "P3", APPLICATION_ID, "tasks")
        assert request.headers["Authorization"] == "Bearer " + KEYS[brand] and "cookie" not in request.headers
        if len(tail) <= 1:
            return self.workspace(request, brand, tail)
        task, files, operation = tail
        assert files == "files" and (brand, task) in self.tasks
        if request.method == "GET":
            if operation not in self.archives:
                return self.error(404, "ARCHIVE_RECEIPT_NOT_FOUND")
            return httpx.Response(200, json=self.archives[operation][0])
        assert request.method == "PUT" and operation not in self.archives
        name = unquote(request.headers["content-disposition"].split("''")[1])
        data = request.content
        receipt = dict(file_id=operation, original_name=name, size=len(data), sha256=sha256(data).hexdigest(),
                       file_role=request.headers["x-file-role"],
                       scope=dict(module_id="P3", application_id=app, brand_id=brand, task_id=task))
        self.archives[operation] = receipt, data
        if self.fail_after == name:
            raise httpx.ReadTimeout("lost receipt")
        return httpx.Response(201, json=receipt)


@pytest.fixture
def portal(monkeypatch):
    env, core = sit_env(), ClearanceCore()
    for brand, bid in BRAND_IDS.items():
        env[f"OPS_P3_{brand}_CLEARANCE_WORKSPACE_SECRET"] = KEYS[bid]
    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", lambda _, req: core(req))
    with TestClient(create_sit_app(env), headers={"Origin": PUBLIC, "X-CSRF-Token": "test"},
                    cookies={SESSION_COOKIE: "owner", CSRF_COOKIE: "test"}) as client:
        yield client, core


def price(brand, code=FIRST, flag="RL", stock=2, marked="Y-新增"):
    return [code, brand, brand + "女", "女", None, flag, None, stock, marked]


def prices(*rows):
    return xlsx("资料表", ["清仓"], [[], PRICE_COLUMNS, *rows])


@pytest.mark.parametrize("brand", BRAND_IDS)
def test_scope_replay_and_retention(portal, brand):
    client, core = portal
    other = next(b for b in BRAND_IDS if b != brand)
    path = BASE + BRAND_IDS[brand]
    data = prices(price(brand), price(brand, SECOND, marked=None), price(other, "KIC_3-4-5-6"),
                  price(brand, "KIC_4-5-6-7", stock=0))

    def post(mode="new", confirmed=None, key="test"):
        fields = dict(category_date="2026-12-26", gender="女", mode=mode)
        if confirmed:
            fields["preview_sha256"] = confirmed
        return client.post(path + ("/tasks" if confirmed else "/preview"), data=fields,
                           files={"file": ("原表.xlsx", data)}, headers={"Idempotency-Key": key})

    preview = post().json()
    assert preview["read_only"] and preview["batches"] == [[FIRST]] and preview["excluded_count"] == 1
    digest = preview["preview_sha256"]
    rebuilt = post("rebuild").json()
    assert rebuilt["batches"] == [[FIRST, SECOND]]
    assert post("rebuild", digest).status_code == 409
    assert post("new", digest, "").status_code == 422
    assert not core.tasks and not core.archives
    core.fail_after = "clearance.xlsx"
    response = post("new", digest)
    assert response.status_code == 200, response.text
    task = response.json()
    assert task["state"] == "COMPLETED" and task["read_only"]
    assert post("new", digest).json() == task and len(core.archives) == 2
    conflict = post("rebuild", rebuilt["preview_sha256"])
    assert conflict.status_code == 409 and conflict.json()["detail"] == "IDEMPOTENCY_CONFLICT"
    endpoint = path + "/tasks/" + task["task_id"]
    assert client.get(endpoint).json() == task
    assert core.archives[task["original_file"]["file_id"]][1] == data
    content = client.get(endpoint + "/export").content
    assert core.archives[task["result_file"]["file_id"]][1] == content
    assert load_workbook(BytesIO(content)).active["F2"].value == FIRST
    assert client.get(BASE + BRAND_IDS[other] + "/tasks/" + task["task_id"]).status_code == 404
    client.cookies.set(SESSION_COOKIE, "viewer")
    assert client.get(endpoint).status_code == 404 and client.get(endpoint + "/export").status_code == 403
    assert not client.get(path + "/tasks").json()["items"]
    assert post().status_code == 200 and post("new", digest).status_code == 403
    client.cookies.set(SESSION_COOKIE, "owner")
    doc = core.tasks[BRAND_IDS[brand], task["task_id"]]
    doc["retention_state"] = "DETAIL_PRUNED"
    doc["payload"] = {"retention_state": "DETAIL_PRUNED"}
    for row in (client.get(endpoint).json(), client.get(path + "/tasks").json()["items"][0]):
        assert row["retention_state"] == "DETAIL_PRUNED" and row["member_count"] == 1
        assert not {"batches", "result_file", "original_file", "excluded_rows"}.intersection(row)
    expired = client.get(endpoint + "/export")
    assert expired.status_code == 410 and expired.json()["detail"] == "FILE_RETENTION_EXPIRED"


def test_merge_and_validation():
    def merge(*rows):
        return calculate(xlsx("分类明细", CATEGORY_COLUMNS, rows), "ANF", "merge", "女", "2026-12-26")

    base = ["ANF", "1", "上期全部整合 女", "VALID", "SYNCED", 1, FIRST]
    added = ["ANF", "2", "新增 女装", "VALID", "SYNCED", 2, SECOND]
    plan = merge(base, added, [*added[:-1], FIRST])
    assert plan["batches"] == [[FIRST, SECOND]] and plan["excluded_count"] == 1
    for invalid in (added, ["HCO", *base[1:]], [*base[:2], "1226 全部整合 女", *base[3:]],
                    [*base[:4], "PENDING", *base[5:]]):
        with pytest.raises(ReviewError):
            merge(invalid)


def test_invalid_inputs_no_archives(portal):
    client, core = portal
    bomb = BytesIO()
    with ZipFile(bomb, "w") as archive:
        for i in range(2001):
            archive.writestr(str(i), "")
    for data, status in [(prices(price("ANF", stock="=1+1")), 422), (bomb.getvalue(), 413),
                         (prices(price("ANF"), price("ANF", flag="RP")), 422),
                         (b"broken", 422), (b"x" * ((20 << 20) + 1), 413)]:
        response = client.post(BASE + BRAND_IDS["ANF"] + "/preview", files={"file": ("原表.xlsx", data)},
                               data=dict(mode="new", gender="女", category_date="2026-12-26"))
        assert response.status_code == status, response.text
    assert not core.tasks and not core.archives
