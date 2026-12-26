from contextlib import closing
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
from unittest.mock import Mock
from uuid import UUID

from fastapi import APIRouter, HTTPException, Request
from fastapi.testclient import TestClient
import httpx
import pytest

from p4.core_files import FileArchiveError, digest, file_scope
from p4.core_service_files import CoreServiceFileTransport
from p4.runtime_base import ReviewServiceConfig, create_review_service_app
from p4.web_auth import CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE, CoreSessionAuthorizer
from p4.workspace_store import CoreWorkspaceStore, ReviewFileGateway, default_summary_projection
from platform_task_workspace import TaskWorkspaceClient, WorkspaceError


PUBLIC = "https://portal.example.test"
CORE = "https://core.example.test"
SCOPE = ("example", "review")
CONFIG = ReviewServiceConfig(PUBLIC, CORE, frozenset({SCOPE}))
IDENTITY = {"employee_id": "user", "brand_id": SCOPE[0], "application_id": SCOPE[1]}
TASK = {**IDENTITY, "task_id": "original", "state": "READY", "legacy": [{"count": 1}]}
COOKIE = f"{SESSION_COOKIE}=one; {CSRF_COOKIE}=echo"
HEADERS = {"Cookie": COOKIE, "Origin": PUBLIC, CSRF_HEADER: "echo"}


def authorizer(handler):
    return CoreSessionAuthorizer(
        public_origin=PUBLIC, core_origin=CORE, http_transport=httpx.MockTransport(handler),
    )


class ExampleModule:
    name = "sample"

    def build_router(self, runtime):
        router = APIRouter()

        @router.post("/tasks")
        def create(request: Request, brand: str = SCOPE[0]):
            employee = runtime.authorize(
                request, brand_id=brand, application_id=SCOPE[1], actions=["view", "execute"],
            )
            return runtime.store.create(scope=SCOPE, owner=employee, idempotency_key="key", fields={})

        return router


@pytest.mark.parametrize("origin", [
    "http://localhost", "http://127.0.0.1:65536", "http://127.0.0.1/path",
    "http://127.0.0.1?q", "http://u@127.0.0.1", "http://127.0.0.1#f", CORE + "/api",
])
def test_origin_constraints(origin):
    with pytest.raises(ValueError):
        ReviewServiceConfig(origin, CORE, CONFIG.allowed_scopes, allow_local_http=True)
    with pytest.raises(ValueError):
        CoreSessionAuthorizer(public_origin=PUBLIC, core_origin=origin, allow_local_http=True)


def test_empty_service_and_shutdown_order():
    local = "http://127.0.0.1:8080"
    with pytest.raises(ValueError):
        ReviewServiceConfig(local, CORE, frozenset())
    config = ReviewServiceConfig(local, "http://127.0.0.1", frozenset(), allow_local_http=True)
    closed = []
    app = create_review_service_app(config, closers=(lambda: closed.append(1), lambda: closed.append(2)))
    assert app.state.review_runtime.authorizer.public_origin == local
    with TestClient(app) as client:
        assert client.get("/api/health", headers={"Origin": CORE}).json() == {
            "service": "p4-review-base", "modules": [], "status": "ok",
        }
        assert client.post("/api/health", headers={"Origin": CORE}).status_code == 403
        for path in ("/tasks", "/docs", "/redoc", "/openapi.json", "/api/health/"):
            assert client.get(path).status_code == 404
    assert closed == [2, 1]


@pytest.mark.parametrize("scope", [("bad/name", "app"), ("b", ""), ("b",), "ab", ("b", "x" * 161)])
def test_invalid_configuration_scope(scope):
    with pytest.raises(ValueError):
        ReviewServiceConfig(PUBLIC, CORE, frozenset({scope}))


@pytest.mark.parametrize("name", ["Invalid", "", "a" * 65, "sample", None])
def test_validate_all_modules_before_building(name):
    first, second = Mock(), Mock()
    first.name, second.name = "sample", name
    with pytest.raises(ValueError, match="INVALID_OR_DUPLICATE_REVIEW_MODULE"):
        create_review_service_app(CONFIG, modules=[first, second])
    first.build_router.assert_not_called()


@pytest.mark.parametrize("actions", [[], [" "], ["view", None], "view", None])
def test_invalid_auth_actions(actions):
    with pytest.raises(HTTPException) as error:
        authorizer(Mock()).authenticate(
            Request({"type": "http"}), brand_id=SCOPE[0], application_id=SCOPE[1], actions=actions,
        )
    assert (error.value.status_code, error.value.detail) == (422, "INVALID_AUTH_SCOPE")


@pytest.mark.parametrize("module_id", ["", "P9", "p1", " P3", None])
def test_invalid_module_rejected_before_core(module_id):
    core = Mock()
    with pytest.raises(HTTPException) as error:
        authorizer(core).authenticate(
            Request({"type": "http"}), brand_id=SCOPE[0], application_id=SCOPE[1],
            actions=["view"], module_id=module_id,
        )
    assert (error.value.status_code, error.value.detail) == (422, "INVALID_AUTH_SCOPE")
    core.assert_not_called()


@pytest.mark.parametrize("module_id", ["P1", "P2", "P3", "P4"])
def test_runtime_permissions_are_module_specific(module_id):
    def core(request):
        if request.url.path.endswith("/me"):
            return httpx.Response(200, json={"employee_id": "user"})
        assert request.url.params["module_id"] == module_id
        return httpx.Response(200, json={"permissions": [
            {"module_id": module_id, "action": "view"},
            {"module_id": "P4" if module_id != "P4" else "P1", "action": "execute"},
        ]})

    runtime = create_review_service_app(CONFIG, authorizer=authorizer(core)).state.review_runtime
    request = Request({"type": "http", "method": "GET", "headers": [(b"cookie", COOKIE.encode())]})
    scope = dict(brand_id=SCOPE[0], application_id=SCOPE[1], module_id=module_id)
    assert runtime.authorize(request, **scope, actions=["view"]) == "user"
    with pytest.raises(HTTPException) as error:
        runtime.authorize(request, **scope, actions=["execute"])
    assert (error.value.status_code, error.value.detail) == (403, "PERMISSION_DENIED")


def test_default_module_supports_original_authorizer_signature():
    class OriginalAuthorizer:
        def authenticate(self, request, *, brand_id, application_id, actions):
            return "user"

    runtime = create_review_service_app(CONFIG, authorizer=OriginalAuthorizer()).state.review_runtime
    assert runtime.authorize(
        Request({"type": "http"}), brand_id=SCOPE[0], application_id=SCOPE[1], actions=["view"],
    ) == "user"


def test_non_ascii_csrf_rejected_before_core():
    core = Mock()
    request = Request({"type": "http", "method": "POST", "headers": [
        (b"origin", PUBLIC.encode()), (b"x-csrf-token", b"\xe9"),
        (b"cookie", f"{SESSION_COOKIE}=one; {CSRF_COOKIE}=é".encode("latin-1")),
    ]})
    with pytest.raises(HTTPException) as error:
        authorizer(core).authenticate(request, brand_id=SCOPE[0], application_id=SCOPE[1], actions=["execute"])
    assert (error.value.status_code, error.value.detail) == (403, "CSRF_REJECTED")
    core.assert_not_called()


def test_request_boundary_and_independent_sessions():
    calls = []

    def core(request):
        calls.append(request.headers["cookie"])
        if request.url.path == "/api/core/v1/me":
            return httpx.Response(200, json={"employee_id": "user", "status": "ACTIVE"})
        assert request.url.path == "/api/core/v1/me/permissions"
        assert dict(request.url.params) == {
            "module_id": "P4", "brand_id": SCOPE[0], "application_id": SCOPE[1],
        }
        permissions = [{"action": "view"}, {"action": "execute", "module_id": "other"},
                       {"action": "execute", "application_id": "other"}]
        if calls[-1] == f"{SESSION_COOKIE}=one":
            permissions.append({"action": "execute"})
        return httpx.Response(200, json={**IDENTITY, "permissions": permissions})

    store = Mock()
    store.create.return_value = TASK
    app = create_review_service_app(CONFIG, modules=[ExampleModule()], authorizer=authorizer(core), store=store)
    with TestClient(app) as client:
        assert client.get("/api/health").json()["modules"] == ["sample"]
        assert client.post("/tasks").status_code == 401
        assert client.post("/tasks?brand=other", headers=HEADERS).status_code == 404
        for headers in [
            {"Cookie": COOKIE, CSRF_HEADER: "echo"}, {"Cookie": COOKIE, "Origin": PUBLIC},
            {**HEADERS, CSRF_HEADER: "wrong"}, {**HEADERS, "Origin": CORE},
        ]:
            assert client.post("/tasks", headers=headers).status_code == 403
        assert client.get("/tasks", headers={"Origin": CORE}).json() == {"detail": "ORIGIN_REJECTED"}
        assert not calls
        assert client.post("/tasks", headers=HEADERS, json={"employee_id": "other"}).json() == TASK
        denied = client.post("/tasks", headers={**HEADERS, "Cookie": COOKIE.replace("one", "two")})
        assert denied.status_code == 403
    assert calls == [f"{SESSION_COOKIE}={value}" for value in ("one", "one", "two", "two")]
    store.create.assert_called_once_with(scope=SCOPE, owner="user", idempotency_key="key", fields={})


@pytest.mark.parametrize(("me", "grants", "status", "detail"), [
    (401, None, 401, "UNAUTHENTICATED"),
    ({"employee_id": "user", "status": "DISABLED"}, None, 401, "UNAUTHENTICATED"),
    ({"employee_id": ""}, None, 401, "UNAUTHENTICATED"),
    (IDENTITY, 403, 403, "PERMISSION_DENIED"),
    (IDENTITY, 302, 503, "CORE_AUTH_UNAVAILABLE"),
    (500, None, 503, "CORE_AUTH_UNAVAILABLE"),
    (IDENTITY, httpx.ReadTimeout("timeout"), 503, "CORE_AUTH_UNAVAILABLE"),
    (IDENTITY, {"brand_id": "other"}, 503, "CORE_AUTH_INVALID_RESPONSE"),
    (IDENTITY, {"employee_id": "other"}, 503, "CORE_AUTH_INVALID_RESPONSE"),
])
def test_auth_failure_never_writes(me, grants, status, detail):
    def core(request):
        result = me if request.url.path.endswith("/me") else grants
        assert result is not None
        if isinstance(result, Exception):
            raise result
        return httpx.Response(result) if isinstance(result, int) else httpx.Response(200, json=result)

    store = Mock()
    app = create_review_service_app(CONFIG, modules=[ExampleModule()], authorizer=authorizer(core), store=store)
    with TestClient(app) as client:
        response = client.post("/tasks", headers=HEADERS)
        assert (response.status_code, response.json()) == (status, {"detail": detail})
    store.create.assert_not_called()


def test_create_replays_after_lost_response_without_duplicate():
    stored = {}
    calls = []

    def core(request):
        body = json.loads(request.content)
        calls.append(body)
        if not stored:
            stored.update(body, revision=1)
            raise httpx.ReadTimeout("lost response")
        if stored["request_sha256"] != body["request_sha256"]:
            return httpx.Response(409)
        return httpx.Response(200, json=stored)

    fields = {"employee_id": "other", "brand_id": "other", "private": "internal"}
    with httpx.Client(base_url=CORE, transport=httpx.MockTransport(core)) as http:
        client = TaskWorkspaceClient(http, "P4", SCOPE[1], SCOPE[0], lambda: "fixture")
        store = CoreWorkspaceStore({SCOPE: client})
        args = dict(scope=SCOPE, owner="user", idempotency_key="key")
        with pytest.raises(HTTPException) as lost:
            store.create(**args, fields=fields)
        assert lost.value.status_code == 503 and len(calls) == 1
        original = store.create(**args, fields=fields)
        assert original["task_id"] == UUID(stored["task_id"]).hex
        assert stored["request_sha256"] == digest(fields)
        assert IDENTITY.items() <= original.items()
        assert datetime.fromisoformat(original["created_at"]).tzinfo == timezone.utc
        assert original["state"] == "AWAITING_ORIGINAL" and original["updated_at"] is None
        assert "private" not in stored["summary"]
        assert stored["payload"]["archive"] == {}
        with pytest.raises(HTTPException) as conflict:
            store.create(**args, fields={"state": "READY"})
        assert conflict.value.detail == "IDEMPOTENCY_CONFLICT" and len(calls) == 3


@pytest.fixture
def workspace():
    client = Mock(spec=TaskWorkspaceClient)
    client.get.return_value = {
        "task_id": TASK["task_id"], "employee_id": "user", "revision": 4,
        "payload": {"task": deepcopy(TASK), "archive": {"inputs": {"files": ["old"]}}},
    }
    return CoreWorkspaceStore({SCOPE: client}), client


def test_legacy_fields_survive_nested_transition_and_list_projection(workspace):
    store, client = workspace
    doc = client.get.return_value
    loaded = store.get("original", scope=SCOPE)
    loaded["_pilot_archive"]["inputs"]["files"].clear()
    loaded["legacy"].clear()
    assert doc["payload"]["task"] == TASK
    assert doc["payload"]["archive"]["inputs"]["files"] == ["old"]
    assert store.mutate("original", scope=SCOPE, transition=lambda task: None)["revision"] == 4
    client.replace.assert_not_called()

    def replace(task_id, expected, payload, summary):
        assert (task_id, expected, summary) == ("original", 4, {"count": 2})
        assert payload["archive"] == doc["payload"]["archive"]
        assert "revision" not in payload["task"] and "_pilot_archive" not in payload["task"]
        return {**doc, "payload": payload, "revision": 5}

    client.replace.side_effect = replace
    updated = store.mutate(
        "original", scope=SCOPE, transition=lambda task: task["legacy"][0].update(count=2),
        projector=lambda task: task["legacy"][0],
    )
    assert updated["revision"] == 5 and updated["updated_at"]
    assert doc["payload"]["task"] == TASK
    row = {"employee_id": "user", "summary": {"count": 2}}
    client.list.return_value = {"items": [row], "next_cursor": "5"}
    assert store.list(scope=SCOPE, owner="user", cursor="3", idempotency_key="key") == {
        "items": [{"count": 2}], "next_cursor": "5",
    }
    client.list.assert_called_once_with("user", cursor="3", idempotency_key="key")
    row["employee_id"] = "other"
    with pytest.raises(HTTPException) as wrong_owner:
        store.list(scope=SCOPE, owner="user")
    assert wrong_owner.value.detail == "TASK_WORKSPACE_RESPONSE_INVALID"
    del doc["payload"]["archive"]
    assert store.get("original", scope=SCOPE)["_pilot_archive"] == {}
    assert default_summary_projection({"state": "READY"}) == {"state": "READY"}


@pytest.mark.parametrize("field", ["task_id", "employee_id", "brand_id", "application_id"])
def test_wrong_task_or_scope_rejected_before_transition(workspace, field):
    store, client = workspace
    client.get.return_value["payload"]["task"][field] = "other"
    transition = Mock()
    with pytest.raises(HTTPException) as error:
        store.mutate("original", scope=SCOPE, transition=transition)
    assert (error.value.status_code, error.value.detail) == (503, "TASK_WORKSPACE_RESPONSE_INVALID")
    transition.assert_not_called()
    client.replace.assert_not_called()


@pytest.mark.parametrize(("status", "expected", "detail"), [
    (409, 409, "REVISION_CONFLICT"), (401, 503, "TASK_WORKSPACE_UNAVAILABLE"),
    (503, 503, "TASK_WORKSPACE_UNAVAILABLE"), (500, 503, "TASK_WORKSPACE_UNAVAILABLE"),
    (422, 422, "INVALID_INPUT"),
])
def test_failed_transition_is_not_retried(workspace, status, expected, detail):
    store, client = workspace
    client.replace.side_effect = WorkspaceError(status, "INVALID_INPUT")
    with pytest.raises(HTTPException) as error:
        store.mutate("original", scope=SCOPE, transition=lambda task: task.update(state="RUNNING"))
    assert (error.value.status_code, error.value.detail) == (expected, detail)
    client.get.assert_called_once_with("original")
    client.replace.assert_called_once()
    assert client.get.return_value["payload"]["task"] == TASK


def test_workspace_missing_scope_and_task(workspace):
    store, client = workspace
    with pytest.raises(HTTPException) as missing:
        store.get("original", scope=("other", "review"))
    assert missing.value.detail == "WORKSPACE_SCOPE_NOT_FOUND"
    client.get.assert_not_called()
    client.get.side_effect = WorkspaceError(404, "NOT_FOUND")
    with pytest.raises(HTTPException) as error:
        store.get("original", scope=SCOPE)
    assert (error.value.status_code, error.value.detail) == (404, "TASK_NOT_FOUND")


def test_transition_cannot_change_owner_or_proceed_after_failed_read(workspace):
    store, client = workspace
    with pytest.raises(HTTPException) as error:
        store.mutate("original", scope=SCOPE, transition=lambda task: task.update(employee_id="other"))
    assert error.value.detail == "TASK_WORKSPACE_RESPONSE_INVALID"
    client.get.side_effect = WorkspaceError(502, "UPSTREAM_ERROR")
    transition = Mock()
    with pytest.raises(HTTPException) as error:
        store.mutate("original", scope=SCOPE, transition=transition)
    assert (error.value.status_code, error.value.detail) == (503, "TASK_WORKSPACE_UNAVAILABLE")
    transition.assert_not_called()
    client.replace.assert_not_called()


def test_pruned_workspace_is_read_only_and_checks_identity(workspace):
    store, client = workspace
    doc = client.get.return_value
    doc["payload"] = {"retention_state": "DETAIL_PRUNED", "retention_days": 185, "pruned_at": "2026-11-01T12:00:00Z"}
    doc["summary"] = {"conclusion": "MATCH"}
    view = store.get("original", scope=SCOPE)
    assert view["conclusion"] == "MATCH" and view["retention_days"] == 185
    assert view["detail_pruned_at"] == doc["payload"]["pruned_at"]
    transition = Mock()
    with pytest.raises(HTTPException) as error:
        store.mutate("original", scope=SCOPE, transition=transition)
    assert (error.value.status_code, error.value.detail) == (409, "TASK_WORKSPACE_RETENTION_PRUNED")
    transition.assert_not_called()
    client.replace.assert_not_called()
    doc["summary"]["brand_id"] = "other"
    with pytest.raises(HTTPException) as error:
        store.get("original", scope=SCOPE)
    assert error.value.status_code == 503


@pytest.mark.parametrize("code", ["FILE_RETENTION_EXPIRED", "OTHER_ERROR"])
def test_archive_expiry_after_authentication(code):
    def core(request):
        if request.method == "POST":
            expires = datetime.now(timezone.utc) + timedelta(minutes=5)
            return httpx.Response(200, json={"access_token": "fixture", "token_type": "Bearer",
                                             "expires_at": expires.isoformat()})
        return httpx.Response(410, json={"error": {"code": code}})

    with closing(CoreServiceFileTransport(CORE, lambda: "fixture", transport=httpx.MockTransport(core))) as transport:
        with pytest.raises(FileArchiveError if code == "FILE_RETENTION_EXPIRED" else httpx.HTTPStatusError) as error:
            ReviewFileGateway(transport).download_original(TASK, operation_id="op", expected_size=1, expected_sha256="a"*64)
        if code == "FILE_RETENTION_EXPIRED":
            assert str(error.value) == code


def test_archive_receipt_and_original_integrity():
    content = b"workbook"
    checksum = sha256(content).hexdigest()
    item = {"role": "frozen_plan_source", "operation_id": "op", "name": "input.xlsx",
            "size": len(content), "sha256": checksum}
    headers = {"Content-Type": "application/octet-stream", "X-File-SHA256": checksum}
    uploads = []

    def core(request):
        if request.url.path.endswith("/service-credentials"):
            assert json.loads(request.content) == file_scope(TASK)
            expires = datetime.now(timezone.utc) + timedelta(minutes=5)
            return httpx.Response(200, json={"access_token": "fixture", "token_type": "Bearer",
                                             "expires_at": expires.isoformat()})
        if request.url.path.endswith("/op/content"):
            return httpx.Response(200, headers=headers, content=content)
        assert request.url.path.endswith("/service-file-uploads/op")
        if request.method == "PUT":
            uploads.append(request.content)
        if not uploads:
            return httpx.Response(404, json={"error": {"code": "ARCHIVE_RECEIPT_NOT_FOUND"}})
        return httpx.Response(200, json={
            "scope": file_scope(TASK), "file_id": "file", "original_name": item["name"],
            "file_role": "original", "size": len(content), "sha256": checksum,
        })

    with closing(CoreServiceFileTransport(CORE, lambda: "fixture", http_transport=httpx.MockTransport(core))) as transport:
        gateway = ReviewFileGateway(transport)
        assert gateway.recover_receipt(TASK, item) is None
        assert gateway.upload_archived(TASK, item, content) == "file"
        assert gateway.recover_receipt(TASK, item) == "file"
        assert uploads == [content]
        args = dict(operation_id="op", expected_size=len(content), expected_sha256=checksum)
        assert gateway.download_original(TASK, **args) == content
        for field, value in [("Content-Type", "text/html"), ("Content-Length", "1"), ("X-File-SHA256", "0" * 64)]:
            with pytest.MonkeyPatch.context() as patch:
                patch.setitem(headers, field, value)
                with pytest.raises(FileArchiveError, match="FILE_DOWNLOAD_INTEGRITY_MISMATCH"):
                    gateway.download_original(TASK, **args)
