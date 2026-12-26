"""Exercise the mounted routes with in-memory employee and Core responses."""
from io import BytesIO

from fastapi.testclient import TestClient
import httpx
from openpyxl import load_workbook
import pytest

from p4.af_hco.daily.tests.test_daily import CoreFixture
from p4.af_hco.domain import BRAND_IDS
from p4.af_hco.sit_runtime import create_sit_app
from p4.af_hco.sort_preview import APPLICATION_ID
from p4.af_hco.sort_preview.archive import EXPORT_NAME, export_workbook
from p4.af_hco.sort_preview.engine import CATEGORIES, PreviewError, sort_preview
from p4.af_hco.tests.test_af_hco_review import PUBLIC, sit_env
from p4.web_auth import CSRF_COOKIE, SESSION_COOKIE

BASE = "/api/p3/v1/af-hco/sort/"
KEYS = {bid: c * 43 for bid, c in zip(BRAND_IDS.values(), "XY")}


class SortCore(CoreFixture):
    def __call__(self, request):
        path = request.url.path.removeprefix("/api/core/v1/")
        if path in ("me", "me/permissions"):
            employee = next(c.split("=")[1] for c in request.headers["cookie"].split("; ")
                            if c.startswith(SESSION_COOKIE + "="))
            if path == "me":
                return httpx.Response(200, json={"employee_id": employee})
            params = request.url.params
            assert params["module_id"] == "P3" and params["application_id"] == APPLICATION_ID
            actions = ["view"] if employee == "viewer" else ["view", "execute", "file.upload"]
            return httpx.Response(200, json=dict(employee_id=employee, brand_id=params["brand_id"], permissions=[
                dict(module_id="P3", application_id=APPLICATION_ID, action=a) for a in actions]))
        prefix, module, app, brand, tasks, *tail = path.split("/")
        assert (prefix, module, app, tasks) == ("service-task-workspaces", "P3", APPLICATION_ID, "tasks")
        assert request.headers["Authorization"] == "Bearer " + KEYS[brand] and "cookie" not in request.headers
        if len(tail) <= 1:
            return self.workspace(request, brand, tail)
        try:
            response = self.archive(request, brand, tail)
        finally:
            if request.method == "PUT":
                receipt, _ = self.archives[brand, tail[0], tail[2]]
                assert receipt["file_role"] == "result"
                receipt["scope"].update(module_id=module, application_id=app)
        if request.method == "PUT":
            return httpx.Response(201, json=receipt)
        return response


@pytest.fixture
def portal(monkeypatch):
    env, core = sit_env(), SortCore()
    for brand, bid in BRAND_IDS.items():
        env[f"OPS_P3_{brand}_SORT_WORKSPACE_SECRET"] = KEYS[bid]
    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", lambda _, req: core(req))
    with TestClient(create_sit_app(env), headers={"Origin": PUBLIC, "X-CSRF-Token": "test"},
                    cookies={SESSION_COOKIE: "owner", CSRF_COOKIE: "test"}) as client:
        yield client, core


def sample():
    products = [dict(code="A", source_row=3, grade="WHITE"), dict(code="B", source_row=2, grade="WHITE"),
                dict(code="=1+2", source_row=9, grade="MODEL"), dict(code="D", source_row=10, grade="SCENE_MODEL")]
    return dict(listing_date="2026-12-26", groups=[
        dict(category="女上", new_products=products, snapshot=["old", "B", "last"])])


@pytest.mark.parametrize("brand", BRAND_IDS)
def test_preview_confirmation_replay_and_retention(portal, brand):
    client, core = portal
    bid = BRAND_IDS[brand]
    path = BASE + bid
    data = sample()
    plan = client.post(path + "/preview", json=data).json()
    assert plan["read_only"] and plan["summary"]["changed_groups"] == 1
    assert plan["groups"][0]["proposed_order"] == ["D", "=1+2", "B", "A", "old", "last"]
    data["preview_sha256"] = plan["preview_sha256"]
    assert client.post(path + "/tasks", json=data).status_code == 422

    def submit(body):
        return client.post(path + "/tasks", json=body, headers={"Idempotency-Key": "first"})

    assert submit(dict(data, listing_date="2026-12-25")).status_code == 409
    assert not core.tasks and not core.archives
    core.fail_after = EXPORT_NAME
    task = submit(data).json()
    assert task["state"] == "COMPLETED" and task["read_only"]
    assert submit(data).json() == task and core.commits == [EXPORT_NAME]
    other_data = dict(sample(), listing_date="2026-12-25")
    other_data["preview_sha256"] = client.post(path + "/preview", json=other_data).json()["preview_sha256"]
    assert submit(other_data).status_code == 409
    receipt, content = next(iter(core.archives.values()))
    assert task["result_file"]["sha256"] == receipt["sha256"]
    assert export_workbook(task) == content
    sheet = load_workbook(BytesIO(content)).active
    assert sheet["F3"].value == "=1+2" and sheet["F3"].data_type == "s"
    suffix = "/tasks/" + task["task_id"]
    assert client.get(path + suffix).json() == task
    assert client.get(BASE + next(v for v in BRAND_IDS.values() if v != bid) + suffix).status_code == 404
    client.cookies.set(SESSION_COOKIE, "viewer")
    assert client.get(path + suffix).status_code == 404 and submit(data).status_code == 403
    assert not client.get(path + "/tasks").json()["items"]
    assert client.post(path + "/preview", json=sample()).status_code == 200
    client.cookies.set(SESSION_COOKIE, "owner")
    doc = core.tasks[bid, task["task_id"]]
    doc.update(retention_state="DETAIL_PRUNED", payload={"retention_state": "DETAIL_PRUNED"})
    for row in (client.get(path + suffix).json(), client.get(path + "/tasks").json()["items"][0]):
        assert row["retention_state"] == "DETAIL_PRUNED" and row["summary"] == plan["summary"]
        assert "groups" not in row and "result_file" not in row


def test_all_categories_and_unpublished_rule(portal):
    client, core = portal
    bid = BRAND_IDS["ANF"]
    data = sample()
    data["groups"] = [dict(category=c, new_products=[dict(code=c, source_row=i, grade="MODEL")],
                           snapshot=[c]) for i, c in enumerate(CATEGORIES, 2)]
    assert sort_preview(data, bid)["summary"] == dict(groups=5, new_products=5, changed_groups=0, issues=0)
    data["groups"][0]["snapshot"] = dict(brand_id=bid, observed_at="2026-12-26T00:00:00Z",
                                        rule_code="1", published=False, order=[])
    plan = client.post(BASE + bid + "/preview", json=data).json()
    assert plan["status"] == "NEEDS_INPUT" and plan["groups"][0]["proposed_order"] is None
    assert client.post(BASE + bid + "/tasks", headers={"Idempotency-Key": "key"},
                       json=dict(data, preview_sha256=plan["preview_sha256"])).status_code == 422
    assert not core.tasks and not core.archives
    with pytest.raises(PreviewError, match="SNAPSHOT_BRAND_MISMATCH"):
        sort_preview(data, BRAND_IDS["HCO"])


@pytest.mark.parametrize("change,error", [
    (dict(code=" #x"), "INVALID_PRODUCT_CODE"), (dict(code=" A "), "DUPLICATE_NEW_PRODUCT"),
    (dict(source_row=3), "DUPLICATE_SOURCE_ROW"), (dict(source_row=True), "INVALID_SOURCE_ROW"),
    (dict(grade=None), "IMAGE_GRADE_UNCONFIRMED"), (dict(grade="unknown"), "IMAGE_GRADE_UNCONFIRMED"),
])
def test_invalid_across_groups(change, error):
    data = sample()
    item = dict(code="X", source_row=5, grade="MODEL")
    item.update(change)
    data["groups"].append(dict(category="裙装", snapshot=[], new_products=[item]))
    with pytest.raises(PreviewError, match=error):
        sort_preview(data, BRAND_IDS["ANF"])


@pytest.mark.parametrize("day", ["2026-02-29", "20261226", "2026-12-26T00:00", None])
def test_date(day):
    with pytest.raises(PreviewError, match="INVALID_LISTING_DATE"):
        sort_preview(dict(sample(), listing_date=day), BRAND_IDS["HCO"])
