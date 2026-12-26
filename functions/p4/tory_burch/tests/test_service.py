"""Synthetic Core workspace and NAS, no external accounts."""
from datetime import date, timedelta
from io import BytesIO
import json

from fastapi.testclient import TestClient
import httpx
from openpyxl import Workbook, load_workbook
import pytest

from p4.runtime_base import ReviewServiceConfig, create_review_service_app
from p4.workspace_store import CoreWorkspaceStore
from p4.tory_burch.engine import HEADERS
from p4.tory_burch.service import APPLICATION_ID, CONTRACT, PREFIX, ToryBurchWeeklyModule
from p4.tory_burch.sit_runtime import WeeklyFiles, WeeklyWorkspaceClient, load_sit_config

BRAND = "1" * 32
SCOPE = BRAND, APPLICATION_ID
WEEK = {"week_start": "2025-12-28", "week_end": "2026-01-03"}
KEY = {"Idempotency-Key": "week1"}


def details():
    return {kind: [[(date(2025, 12, 28) + timedelta(days=i)).isoformat(), "渠道", "朋友圈推广", "01", 1]
                   + [1] * (len(headers) - 5) for i in range(7)] for kind, headers in HEADERS.items()}


class Core:
    def __init__(self):
        self.row = None
        self.files = {}
        self.puts = []
        self.pending = None
        self.actions = []

    def authenticate(self, request, **kwargs):
        assert kwargs["module_id"] == "P1" and kwargs["application_id"] == APPLICATION_ID
        assert kwargs["brand_id"] == BRAND
        self.actions.append(kwargs["actions"])
        return request.headers.get("owner", "alice")

    def handle(self, request):
        assert request.headers["Authorization"] == "Bearer fixture"
        prefix = f"/service-task-workspaces/P1/{APPLICATION_ID}/{BRAND}/tasks"
        path = request.url.path
        assert path.startswith(prefix)
        row = self.row
        if "/files/" in path:
            operation = path.split("/files/")[1].split("/")[0]
            if request.method == "PUT":
                self.puts.append(operation)
                fields = request.headers
                meta = {"scope": {"brand_id": BRAND, "application_id": APPLICATION_ID,
                                  "module_id": "P1", "task_id": row["task_id"]},
                        "size": len(request.content), "file_id": operation,
                        "sha256": fields["x-file-sha256"], "file_role": fields["x-file-role"],
                        "original_name": fields["content-disposition"].split("''")[1]}
                self.files[operation] = meta, request.content
                if operation == self.pending:
                    raise httpx.ReadTimeout("lost")
            if operation == self.pending:
                return httpx.Response(404)
            meta, data = self.files[operation]
            if path.endswith("/content"):
                return httpx.Response(200, content=data, headers={"x-file-sha256": meta["sha256"]})
            return httpx.Response(200, json=meta)
        if request.method == "POST":
            body = json.loads(request.content)
            if row and body["request_sha256"] != row["request_sha256"]:
                return httpx.Response(409)
            self.row = row = row or {**body, "revision": 1}
        elif request.method == "PUT":
            body = json.loads(request.content)
            assert body.pop("expected_revision") == row["revision"]
            row.update(**body, revision=row["revision"] + 1)
        elif path == prefix:
            rows = [row] if row and request.url.params["employee_id"] == row["employee_id"] else []
            return httpx.Response(200, json={"items": rows, "next_cursor": None})
        return httpx.Response(200, json=row)


@pytest.fixture
def service():
    core = Core()
    cfg = ReviewServiceConfig("https://portal.invalid", "https://core.invalid", frozenset({SCOPE}))
    with httpx.Client(base_url=cfg.core_origin, transport=httpx.MockTransport(core.handle)) as http:
        client = WeeklyWorkspaceClient(http, "P1", APPLICATION_ID, BRAND, lambda: "fixture")
        files = WeeklyFiles(client, cfg)
        files.download_archived = lambda request, task, item: core.files[item["file_id"]][1]
        app = create_review_service_app(cfg, modules=[ToryBurchWeeklyModule(BRAND)], authorizer=core,
                                        store=CoreWorkspaceStore({SCOPE: client}), files=files)
        with TestClient(app, base_url=cfg.public_origin + PREFIX + "/") as api:
            yield api, core


def create(api):
    row = api.post("tasks", json=WEEK, headers=KEY).json()
    assert row["state"] == "PREPARED"
    return "tasks/" + row["task_id"]


def test_scope_and_week(service):
    api, core = service
    assert api.get("config").json() == {"brand_id": BRAND, "application_id": APPLICATION_ID,
                                         "execution_contract": CONTRACT}
    assert core.actions[-1] == ("view",)
    assert api.post("tasks", json=WEEK).status_code == 422
    for dates in [{**WEEK, "week_end": "2026-01-04"}, {"week_start": "2025-12-29", "week_end": "2026-01-04"}]:
        assert api.post("tasks", json=dates, headers=KEY).status_code == 422
    path = create(api)
    assert create(api) == path
    assert core.actions[-1] == ("execute", "file.upload")
    assert api.get("tasks", headers={"owner": "bob"}).json()["items"] == []
    for endpoint in [path, path + "/files/uv"]:
        assert api.get(endpoint, headers={"owner": "bob"}).status_code == 404
    assert api.post(path + "/submit", json=details(), headers={"owner": "bob"}).status_code == 404
    assert not core.files


def test_files_and_pruning(service):
    api, core = service
    path = create(api)
    book = Workbook()
    data = details()
    book.active.append(HEADERS["uv"])
    for row in data["uv"]:
        book.active.append(row)
    raw = BytesIO()
    book.save(raw)
    files = {"uv": ("source.xlsx", raw.getvalue()), "paid": ("paid.json", json.dumps(data["paid"]))}
    response = api.post(path + "/submit", files=files)
    assert response.json()["state"] == "COMPLETED"
    assert core.actions[-1] == ("execute", "file.upload")
    assert len(core.files) == 4
    assert core.row["payload"]["task"]["retention_lifecycle"] == "TERMINAL"
    for kind in HEADERS:
        response = api.get(path + "/files/" + kind)
        assert core.actions[-1] == ("view", "file.download")
        output = load_workbook(BytesIO(response.content))
        assert output.worksheets[1]._pivots and output.worksheets[1]["B4"].value == 7
        assert output.worksheets[1]["A2"].value == ("朋友圈广告" if kind == "paid" else "渠道")
    core.row.update(payload={"retention_state": "DETAIL_PRUNED"}, retention_state="DETAIL_PRUNED")
    assert api.get(path).json()["counts"] == {"uv": 7, "paid": 7}
    assert api.get("tasks").json()["items"][0]["retention_state"] == "DETAIL_PRUNED"
    expired = api.get(path + "/files/paid")
    assert expired.status_code == 410 and expired.json()["detail"] == "FILE_RETENTION_EXPIRED"


def test_incomplete_or_mixed_data(service):
    api, core = service
    path = create(api)
    for bad in ([], details()["uv"][:-1], details()["uv"] * 2, details()["paid"]):
        assert api.post(path + "/submit", json={**details(), "uv": bad}).status_code == 422
    rows = details()
    rows["paid"][0][0] = "2026-01-04"
    assert api.post(path + "/submit", json=rows).status_code == 422
    assert not core.puts


def test_resume_only_from_confirmed_receipts(service):
    api, core = service
    path = create(api)
    core.pending = core.row["task_id"] + "-uv"
    assert api.post(path + "/submit", json=details()).status_code == 503
    assert api.get(path).json()["can_resume"]
    assert core.row["payload"]["task"]["retention_lifecycle"] == "COMMITTED"
    assert api.post(path + "/submit", json={}).status_code == 503
    changed = details()
    changed["paid"][0][5] = 123
    assert api.post(path + "/submit", json=changed).status_code == 409
    core.pending = None
    assert api.post(path + "/submit", json={}).json()["state"] == "COMPLETED"
    assert len(core.puts) == len(set(core.puts)) == 4
    assert api.post(path + "/submit", json=details()).status_code == 409


def test_config():
    cfg = {"brand_id": BRAND, "core_origin": "https://core.invalid", "public_origin": "https://portal.invalid"}
    env = {"ENV_ORIGIN": "sit", "OPS_TORY_BURCH_WEEKLY_CONFIG_JSON": json.dumps(cfg)}
    assert load_sit_config(env) == cfg
    with pytest.raises(ValueError):
        load_sit_config({"ENV_ORIGIN": "sit"})
