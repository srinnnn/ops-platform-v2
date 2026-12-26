"""Exercise the real SIT wiring against an in-process Core HTTP peer."""

from base64 import urlsafe_b64encode
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from io import BytesIO
import json
import time
from urllib.parse import unquote

from fastapi.testclient import TestClient
import httpx
from PIL import Image
import pytest

from p4.core_files import digest
from p4.web_auth import CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE
from p4.workspace_store import RETENTION_STATE_DETAIL_PRUNED
from p4.rituals.domain import APPLICATION_ID, RITUALS_BRAND_ID, SHOP_ID
from p4.rituals.sit_runtime import create_sit_app, load_sit_config

from .test_audit import SHOPS, mini_capture, standard


ROOT = "/api/p4/v1/rituals/price-audit"
PUBLIC = "https://portal.example.test"
CORE = "https://core.example.test"
WORKSPACE = "OPS_P4_RITUALS_WORKSPACE_SECRET"
WORKLOAD = "OPS_BUSINESS_CORE_WORKLOAD_SECRET"
CONFIG = "OPS_RITUALS_REVIEW_CONFIG_JSON"


def environment():
    config = {
        "public_origin": PUBLIC, "core_origin": CORE, "brand_id": RITUALS_BRAND_ID,
        "shop_id": SHOP_ID, "application_id": APPLICATION_ID, "workspace_secret_env": WORKSPACE,
        "channel_shops": SHOPS,
    }
    return {"ENV_ORIGIN": "sit", CONFIG: json.dumps(config),
            WORKSPACE: urlsafe_b64encode(b"w" * 32).decode().rstrip("="),
            WORKLOAD: urlsafe_b64encode(b"s" * 32).decode().rstrip("=")}


def test_sit_rejects_wrong_scope_and_reused_secret():
    env = environment()
    for invalid in ({"ENV_ORIGIN": "prod"}, {WORKLOAD: env[WORKSPACE]}, {WORKSPACE: ""}, {WORKLOAD: "x" * 43}):
        with pytest.raises(ValueError):
            create_sit_app({**env, **invalid})
    for change in ({"shop_id": "unknown"}, {"core_origin": "http://core.example.test"},
                   {"public_origin": CORE + "/a"}, {"extra": True}, {"workspace_secret_env": WORKLOAD}):
        with pytest.raises(ValueError):
            load_sit_config({**env, CONFIG: json.dumps({**json.loads(env[CONFIG]), **change})})


class Core:
    def __init__(self):
        self.employee = "owner"
        self.grants = {"view", "execute", "file.upload"}
        self.document = None
        self.receipts = {}
        self.files = {}
        self.download_keys = set()
        self.fail_replace = False
        self.expired = False

    def respond(self, request):
        method, path = request.method, request.url.path.removeprefix("/api/core/v1/")
        assert request.url.host == "core.example.test"
        if path == "me":
            return httpx.Response(200, json={"employee_id": self.employee})
        if path == "me/permissions":
            return httpx.Response(200, json={"permissions": [{"action": action} for action in self.grants]})
        if path.startswith("service-task-workspaces/"):
            assert request.headers["Authorization"] == "Bearer " + environment()[WORKSPACE]
            assert "cookie" not in request.headers
            if method == "POST":
                assert self.document is None
                self.document = {**json.loads(request.content), "revision": 1}
            elif method == "PUT":
                replacement = json.loads(request.content)
                assert replacement.pop("expected_revision") == self.document["revision"]
                if self.fail_replace:
                    self.fail_replace = False
                    raise httpx.ReadTimeout("receipt unavailable")
                self.document.update(replacement, revision=self.document["revision"] + 1)
            elif path.endswith("/tasks"):
                items = [self.document] if self.document and self.employee == self.document["employee_id"] else []
                return httpx.Response(200, json={"items": items, "next_cursor": None})
            return httpx.Response(200, json=self.document)
        if path in ("service-task-intents", "service-credentials"):
            assert request.headers["Authorization"] == "Bearer " + environment()[WORKLOAD]
            assert "cookie" not in request.headers
            if path == "service-task-intents":
                assert json.loads(request.content)["employee_id"] == "owner"
                return httpx.Response(200, json={"state": "PENDING"})
            return httpx.Response(200, json={
                "access_token": "fixture", "token_type": "Bearer",
                "expires_at": (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat(),
            })
        if path.startswith("service-file-uploads/"):
            assert request.headers["Authorization"] == "Bearer fixture"
            op = path.split("/")[-1]
            if method == "GET":
                if op in self.receipts:
                    return httpx.Response(200, json=self.receipts[op])
                return httpx.Response(404, json={"error": {"code": "ARCHIVE_RECEIPT_NOT_FOUND"}})
            assert method == "PUT" and op not in self.receipts
            file_id = f"file-{len(self.files)}"
            self.files[file_id] = request.content
            if request.headers["X-File-Role"] == "result":
                self.fail_replace = True
            self.receipts[op] = {
                "file_id": file_id, "file_role": request.headers["X-File-Role"],
                "original_name": unquote(request.headers["Content-Disposition"].split("''")[1]),
                "size": len(request.content), "sha256": sha256(request.content).hexdigest(),
                "scope": {"module_id": "P4", "brand_id": RITUALS_BRAND_ID, "application_id": APPLICATION_ID,
                          "task_id": self.document["task_id"]},
            }
            return httpx.Response(201, json=self.receipts[op])
        assert "Authorization" not in request.headers
        assert request.headers[CSRF_HEADER] == "test" and request.headers["Origin"] == PUBLIC
        assert SESSION_COOKIE in request.headers["cookie"]
        if path.startswith("service-task-bindings/"):
            return httpx.Response(200, json={"state": "ACTIVE", "binding_id": "binding"})
        _, file_id, action = path.split("/")
        if action == "access-authorizations":
            assert method == "POST"
            key = request.headers["Idempotency-Key"]
            assert key and key not in self.download_keys
            self.download_keys.add(key)
            if self.expired:
                return httpx.Response(410, json={"error": {"code": "FILE_RETENTION_EXPIRED"}})
            return httpx.Response(201, json={"file_id": file_id, "authorization_id": "grant"})
        assert action == "content" and request.url.params["authorization_id"] == "grant"
        return httpx.Response(200, content=self.files[file_id])


@pytest.fixture
def service(monkeypatch):
    peer = Core()
    transport = httpx.MockTransport(peer.respond)
    client_init = httpx.Client.__init__

    def local_client(self, **kwargs):
        if kwargs.get("base_url", "").startswith(CORE):
            kwargs["transport"] = transport
        client_init(self, **kwargs)

    monkeypatch.setattr(httpx.Client, "__init__", local_client)
    app = create_sit_app(environment())
    with TestClient(app, headers={"Origin": PUBLIC, CSRF_HEADER: "test",
                                  "Cookie": f"{SESSION_COOKIE}=user; {CSRF_COOKIE}=test"}) as client:
        assert client.get("/api/health").json()["modules"] == ["rituals"]
        yield client, peer
    assert app.state.review_runtime.files.transport.http.is_closed


def test_nonfinite_capture_returns_validation_error_without_echoing_inputs(service):
    client, peer = service
    body = {"standard_sha256": "0" * 64, "captures": [{**mini_capture(), "captured_at": float("nan")}]}
    response = client.post(ROOT + "/tasks/one/captures", content=json.dumps(body),
                           headers={"Content-Type": "application/json"})
    assert response.status_code == 422 and "queries" not in response.text
    assert not peer.files


def image_inputs():
    stream = BytesIO()
    Image.new("RGB", (1850, 96), "white").save(stream, "PDF")
    pdf = stream.getvalue()
    sha = sha256(pdf).hexdigest()
    row = standard().model_dump(mode="json")
    row["source_regions"][0]["document_sha256"] = sha
    review = {
        "batch_id": "launch-1", "documents": [sha], "selected_pages": {sha: [1]},
        "page_reviews": {sha: [1]}, "page_notes": {sha: {"1": "已核对原图"}}, "scope_attested": {sha: True},
        "rows": [row], "excluded_codes": {},
    }
    return ("原件.pdf", pdf, "application/pdf"), review


def prepare(client, file, review):
    return client.post(ROOT + "/preparations", headers={"Idempotency-Key": "same-key"},
                       files={"files": file}, data={"review": json.dumps(review)})


def test_image_review_limits_and_no_storage_during_preview(service):
    client, peer = service
    file, review = image_inputs()
    sha = review["documents"][0]
    peer.grants.remove("file.upload")
    assert client.post(ROOT + "/pdf-inspections", files={"files": file}).status_code == 403
    peer.grants.add("file.upload")
    doc = client.post(ROOT + "/pdf-inspections", files={"files": file},
                      data={"page_ranges": json.dumps({sha: "1"})}).json()["documents"][0]
    page = doc["page_reviews"][0]
    assert page["image_count"] and "IMAGE_CONTENT_REQUIRES_VISUAL_REVIEW" in page["reasons"]
    png = client.post(ROOT + "/pdf-page-render", files={"file": file}, data={"page": "1"})
    assert png.headers["cache-control"] == "no-store"
    assert max(Image.open(BytesIO(png.content)).size) <= 1600
    bad_page = client.post(ROOT + "/pdf-page-render", files={"file": file}, data={"page": "0"})
    assert bad_page.status_code == 422 and bad_page.json()["detail"] == "PAGE_OUT_OF_RANGE"
    for key, value in (("scope_attested", {sha: 1}), ("documents", ["1" * 64]),
                       ("selected_pages", {sha: [2]}), ("page_reviews", {sha: []})):
        assert prepare(client, file, {**review, key: value}).status_code == 422
    assert prepare(client, file, {**review, "page_notes": {}}).json()["detail"] == "IMAGE_PAGE_REVIEW_NOTE_REQUIRED"
    for bad in ({"rows": review["rows"] * 2}, {"excluded_codes": {"123456": "a"}},
                {"excluded_codes": {"234567": " "}}):
        assert prepare(client, file, {**review, **bad}).json()["detail"] == "CANDIDATE_COVERAGE_NOT_CONFIRMED"
    assert peer.document is None and not peer.files


def test_cross_site_download_rejected_before_core_authorization(service):
    client, peer = service
    task = prepare(client, *image_inputs()).json()["task"]
    path = ROOT + "/tasks/" + task["task_id"] + "/files/file-1"
    response = client.get(path, headers={"Sec-Fetch-Site": "cross-site"})
    assert response.status_code == 403 and response.json()["detail"] == "CSRF_REJECTED"
    assert not peer.download_keys
    assert client.get(path, headers={"Sec-Fetch-Site": "same-origin"}).content == peer.files["file-1"]


def test_pruned_task_list_preserves_core_retention_metadata(service):
    client, peer = service
    task = prepare(client, *image_inputs()).json()["task"]
    path = ROOT + "/tasks"
    assert "retention_state" not in client.get(path).json()["items"][0]
    # Core returns the retention fields alongside the summary, without a payload.
    del peer.document["payload"]
    pruned_at = "2026-12-26T08:00:00Z"
    peer.document.update(retention_state=RETENTION_STATE_DETAIL_PRUNED, detail_pruned_at=pruned_at)
    summary, = client.get(path).json()["items"]
    assert summary["task_id"] == task["task_id"]
    assert summary["retention_state"] == RETENTION_STATE_DETAIL_PRUNED
    assert summary["detail_pruned_at"] == pruned_at


def test_restore_inputs_and_result_without_new_uploads(service):
    client, peer = service
    file, review = image_inputs()
    peer.fail_replace = True
    assert prepare(client, file, review).status_code == 503
    assert len(peer.files) == 2
    lookup = client.get(ROOT + "/preparations?idempotency_key=same-key").json()
    assert lookup["found"] and lookup["task"]["file_archive"]["inputs"]["state"] == "PENDING"
    task = prepare(client, file, review).json()["task"]
    assert task["task_id"] == lookup["task"]["task_id"] and len(peer.files) == 2
    assert task["standard_sha256"] == digest(review["rows"]) and task["confirmation_sha256"] == digest(review)
    assert json.loads(peer.files["file-0"]) == review and peer.files["file-1"] == file[1]
    base = ROOT + "/tasks/" + task["task_id"]
    cap = {**mini_capture(), "captured_at": time.time()}
    body = {"standard_sha256": task["standard_sha256"], "captures": [cap]}
    assert client.post(base + "/captures", json={**body, "standard_sha256": "f" * 64}).status_code == 422
    assert client.post(base + "/captures", json=body).status_code == 503
    assert len(peer.files) == 3
    assert client.post(base + "/cancel").status_code == 409
    assert client.post(base + "/collection-state", json={"phase": "PAUSED"}).status_code == 409
    other = deepcopy(body)
    other["captures"][0]["captured_at"] += 1
    assert client.post(base + "/captures", json=other).status_code == 409
    restored = client.post(base + "/captures", json=body).json()["task"]
    assert restored["state"] == "COMPLETED" and restored["review_outcome"] == "PASS"
    assert restored["capture_sha256"] == digest(body["captures"]) and len(peer.files) == 3
    assert "queries" not in json.dumps(peer.document)
    assert "rows" not in peer.document["summary"]["result"]
    assert client.get(ROOT + "/tasks").json()["items"][0]["result"]["counts"]["PASS"] == 1
    assert client.get(base + "/files/unknown").status_code == 404
    path = base + "/files/file-1"
    assert client.get(path).content == file[1]
    peer.files["file-1"] = b"x" + file[1][1:]
    assert client.get(path).status_code == 502
    peer.files["file-1"] = file[1][:-1]
    assert client.get(path).status_code == 502
    peer.expired = True
    assert client.get(path).status_code == 410 and len(peer.download_keys) == 4
    peer.employee = "colleague"
    assert client.get(path).status_code == 404 and len(peer.download_keys) == 4
    assert client.post(base + "/cancel").status_code == 404
    peer.employee = "owner"
    peer.document["payload"] = {"retention_state": RETENTION_STATE_DETAIL_PRUNED}
    summary = client.get(base).json()["task"]
    assert summary["review_outcome"] == "PASS" and "rows" not in summary and "file_archive" not in summary
    assert client.get(path).status_code == 410
    assert client.post(base + "/cancel").status_code == 409
    peer.employee = "colleague"
    assert client.post(base + "/cancel").status_code == 404


def test_old_contract_readable_with_original_but_never_resumed(service):
    client, peer = service
    task = prepare(client, *image_inputs()).json()["task"]
    data = peer.document["payload"]["task"]
    del data["execution_contract"]
    data["summary_version"] = "p4-review-v2"
    peer.document["payload"]["archive"] = data.pop("file_archive")
    peer.document["summary"] = {
        "summary_version": "p4-review-v2", "identity": {k: task[k] for k in
                                                        ("task_id", "employee_id", "brand_id", "application_id")},
    }
    base = ROOT + "/tasks/" + task["task_id"]
    assert client.get(ROOT + "/tasks").json()["items"][0]["task_id"] == task["task_id"]
    assert client.get(base).json()["task"]["summary_version"] == "p4-review-v2"
    assert client.get(base + "/files/file-1").content == peer.files["file-1"]
    assert client.post(base + "/cancel").status_code == 409
