"""Acceptance tests for REQ-20261225-03: P4 generic zero-brand server runtime base."""
from __future__ import annotations

import hashlib
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
FUNCTIONS_DIR = REPO_ROOT / "functions"
P4_DIR = FUNCTIONS_DIR / "p4"
REQUIREMENTS_CI = FUNCTIONS_DIR / "requirements-ci.txt"
CHECK_LOCAL = FUNCTIONS_DIR / "scripts" / "check-local.py"

EXPECTED_NEW_FILES = (
    P4_DIR / "web_auth.py",
    P4_DIR / "workspace_store.py",
    P4_DIR / "runtime_base.py",
    P4_DIR / "tests" / "test_runtime_base.py",
)

FORBIDDEN_BRAND_TOKENS = (
    "anf",
    "abercrombie",
    "hco",
    "hollister",
    "bape",
    "aape",
    "rapido",
    "rituals",
    "biore",
)

FORBIDDEN_CORPORATE_LITERALS = (
    "rscsiyu-sit.baozun.com",
    "10.90.2.10",
    "rsc-1zu-ops-p1-data.sit.svc.cluster.local",
)

DYNAMIC_PYTEST_SCRIPT = r'''
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import sys

from fastapi import APIRouter, HTTPException, Request
from fastapi.testclient import TestClient
import httpx
import pytest

from p4.core_files import FileArchiveError, digest, file_scope
from p4.core_service_files import CoreServiceFileTransport
from p4.runtime_base import ReviewServiceConfig, create_review_service_app
from p4.web_auth import CSRF_COOKIE, CSRF_HEADER, CoreSessionAuthorizer, SESSION_COOKIE
from p4.workspace_store import CoreWorkspaceStore, ReviewFileGateway, default_summary_projection
from platform_task_workspace import TaskWorkspaceClient


PUBLIC_ORIGIN = "https://portal.example.invalid"
CORE_ORIGIN = "https://core.example.invalid"
SCOPE = ("brand-alpha", "p4-generic-review")
FOREIGN_SCOPE = ("brand-beta", "p4-generic-review")


def _json_response(status: int, body: dict) -> httpx.Response:
    return httpx.Response(status, json=body)


def _error_response(status: int, code: str) -> httpx.Response:
    return httpx.Response(status, json={"error": {"code": code}})


def _build_auth_app(core_handler, *, modules=None, store=None, files=None, closers=()):
    authorizer = CoreSessionAuthorizer(
        public_origin=PUBLIC_ORIGIN,
        core_origin=CORE_ORIGIN,
        http_transport=httpx.MockTransport(core_handler),
    )
    config = ReviewServiceConfig(
        public_origin=PUBLIC_ORIGIN,
        core_origin=CORE_ORIGIN,
        allowed_scopes=frozenset({SCOPE}),
    )
    return create_review_service_app(
        config,
        modules=modules or (),
        authorizer=authorizer,
        store=store,
        files=files,
        closers=closers,
    )


class _DummyModule:
    def __init__(self, name: str = "demo-review"):
        self.name = name
        self.mutations = 0

    def build_router(self, runtime):
        router = APIRouter(prefix="/api/p4/v1/demo")

        @router.get("/items")
        def read_items(request: Request, brand_id: str = SCOPE[0], application_id: str = SCOPE[1]):
            employee = runtime.authorize(
                request,
                brand_id=brand_id,
                application_id=application_id,
                actions=("view",),
            )
            return {"employee_id": employee, "brand_id": brand_id}

        @router.post("/items")
        def create_item(request: Request, brand_id: str = SCOPE[0], application_id: str = SCOPE[1]):
            employee = runtime.authorize(
                request,
                brand_id=brand_id,
                application_id=application_id,
                actions=("view", "execute", "file.upload"),
            )
            self.mutations += 1
            return {"employee_id": employee, "mutations": self.mutations}

        return router


def test_auth_missing_cookie_rejected_401():
    called = 0

    def core(request: httpx.Request) -> httpx.Response:
        nonlocal called
        called += 1
        return _json_response(200, {"employee_id": "emp-1", "status": "ACTIVE"})

    app = _build_auth_app(core, modules=(_DummyModule(),))
    with TestClient(app) as client:
        res = client.get("/api/p4/v1/demo/items")
        assert res.status_code == 401
        assert called == 0


def test_auth_write_csrf_and_origin_guards_403_no_core_call():
    core_calls = 0
    mod = _DummyModule()

    def core(request: httpx.Request) -> httpx.Response:
        nonlocal core_calls
        core_calls += 1
        if request.url.path == "/api/core/v1/me":
            return _json_response(200, {"employee_id": "emp-1", "status": "ACTIVE"})
        return _json_response(
            200,
            {
                "employee_id": "emp-1",
                "brand_id": SCOPE[0],
                "permissions": [
                    {"module_id": "P4", "application_id": SCOPE[1], "action": "view"},
                    {"module_id": "P4", "application_id": SCOPE[1], "action": "execute"},
                    {"module_id": "P4", "application_id": SCOPE[1], "action": "file.upload"},
                ],
            },
        )

    app = _build_auth_app(core, modules=(mod,))
    with TestClient(app) as client:
        # Missing CSRF on write
        r1 = client.post(
            "/api/p4/v1/demo/items",
            headers={"Origin": PUBLIC_ORIGIN},
            cookies={SESSION_COOKIE: "sess-1"},
        )
        assert r1.status_code == 403
        # Mismatched CSRF token on write
        r2 = client.post(
            "/api/p4/v1/demo/items",
            headers={"Origin": PUBLIC_ORIGIN, CSRF_HEADER: "wrong"},
            cookies={SESSION_COOKIE: "sess-1", CSRF_COOKIE: "good"},
        )
        assert r2.status_code == 403
        # Foreign origin on GET/POST rejected by middleware before reaching Core
        r3 = client.post(
            "/api/p4/v1/demo/items",
            headers={"Origin": "https://evil.example.invalid", CSRF_HEADER: "good"},
            cookies={SESSION_COOKIE: "sess-1", CSRF_COOKIE: "good"},
        )
        assert r3.status_code == 403
        assert core_calls == 0
        assert mod.mutations == 0

        # Valid write succeeds
        r4 = client.post(
            "/api/p4/v1/demo/items",
            headers={"Origin": PUBLIC_ORIGIN, CSRF_HEADER: "good"},
            cookies={SESSION_COOKIE: "sess-1", CSRF_COOKIE: "good"},
        )
        assert r4.status_code == 200
        assert r4.json() == {"employee_id": "emp-1", "mutations": 1}


def test_auth_permission_scope_and_no_cookie_leak_between_requests():
    seen_cookies = []
    mod = _DummyModule()

    def core(request: httpx.Request) -> httpx.Response:
        cookie = request.headers.get("cookie", "")
        seen_cookies.append(cookie)
        if "sess-reader" in cookie:
            if request.url.path == "/api/core/v1/me":
                return _json_response(200, {"employee_id": "emp-reader", "status": "ACTIVE"})
            return _json_response(
                200,
                {
                    "employee_id": "emp-reader",
                    "brand_id": SCOPE[0],
                    "permissions": [
                        {"module_id": "P4", "application_id": SCOPE[1], "action": "view"},
                    ],
                },
            )
        if "sess-writer" in cookie:
            if request.url.path == "/api/core/v1/me":
                return _json_response(200, {"employee_id": "emp-writer", "status": "ACTIVE"})
            return _json_response(
                200,
                {
                    "employee_id": "emp-writer",
                    "brand_id": SCOPE[0],
                    "permissions": [
                        {"module_id": "P4", "application_id": SCOPE[1], "action": "view"},
                        {"module_id": "P4", "application_id": SCOPE[1], "action": "execute"},
                        {"module_id": "P4", "application_id": SCOPE[1], "action": "file.upload"},
                    ],
                },
            )
        return _error_response(401, "UNAUTHENTICATED")

    app = _build_auth_app(core, modules=(mod,))
    with TestClient(app) as client:
        # Writer can POST
        res_ok = client.post(
            "/api/p4/v1/demo/items",
            headers={"Origin": PUBLIC_ORIGIN, CSRF_HEADER: "tok-w"},
            cookies={SESSION_COOKIE: "sess-writer", CSRF_COOKIE: "tok-w"},
        )
        assert res_ok.status_code == 200
        assert res_ok.json()["employee_id"] == "emp-writer"

        # Reader lacks execute/file.upload -> 403, must not inherit writer cookie
        before_reader = len(seen_cookies)
        res_denied = client.post(
            "/api/p4/v1/demo/items",
            headers={"Origin": PUBLIC_ORIGIN, CSRF_HEADER: "tok-r"},
            cookies={SESSION_COOKIE: "sess-reader", CSRF_COOKIE: "tok-r"},
        )
        assert res_denied.status_code == 403
        assert mod.mutations == 1
        reader_cookies = seen_cookies[before_reader:]
        assert reader_cookies and all("sess-writer" not in c for c in reader_cookies)

        # Foreign scope rejected with 404 before Core call
        before = len(seen_cookies)
        res_scope = client.get(
            f"/api/p4/v1/demo/items?brand_id={FOREIGN_SCOPE[0]}&application_id={FOREIGN_SCOPE[1]}",
            cookies={SESSION_COOKIE: "sess-writer"},
        )
        assert res_scope.status_code == 404
        assert len(seen_cookies) == before


def test_auth_upstream_failure_blocks_mutation():
    mod = _DummyModule()

    def core_500(request: httpx.Request) -> httpx.Response:
        return _error_response(500, "INTERNAL_ERROR")

    app_500 = _build_auth_app(core_500, modules=(mod,))
    with TestClient(app_500) as client:
        res = client.post(
            "/api/p4/v1/demo/items",
            headers={"Origin": PUBLIC_ORIGIN, CSRF_HEADER: "tok"},
            cookies={SESSION_COOKIE: "sess-1", CSRF_COOKIE: "tok"},
        )
        assert res.status_code == 503
        assert mod.mutations == 0

    def core_timeout(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectTimeout("core timed out")

    app_timeout = _build_auth_app(core_timeout, modules=(mod,))
    with TestClient(app_timeout) as client:
        res = client.post(
            "/api/p4/v1/demo/items",
            headers={"Origin": PUBLIC_ORIGIN, CSRF_HEADER: "tok"},
            cookies={SESSION_COOKIE: "sess-1", CSRF_COOKIE: "tok"},
        )
        assert res.status_code == 503
        assert mod.mutations == 0


class _MemoryCoreWorkspaceBackend:
    def __init__(self):
        self.docs: dict[str, dict] = {}
        self.by_key: dict[tuple[str, str], str] = {}
        self.fail_next_put_status: int | None = None
        self.put_calls = 0

    def handler(self, request: httpx.Request) -> httpx.Response:
        prefix = f"/api/core/v1/service-task-workspaces/P4/{SCOPE[1]}/{SCOPE[0]}/tasks"
        path = request.url.path
        assert path.startswith(prefix), f"unexpected path {path}"
        suffix = path[len(prefix):]

        if request.method == "POST" and suffix == "":
            body = json.loads(request.content)
            key = (body["employee_id"], body["idempotency_key"])
            if key in self.by_key:
                existing = self.docs[self.by_key[key]]
                if existing["request_sha256"] != body["request_sha256"]:
                    return _error_response(409, "IDEMPOTENCY_CONFLICT")
                return _json_response(200, existing)
            row = {
                "task_id": body["task_id"],
                "employee_id": body["employee_id"],
                "idempotency_key": body["idempotency_key"],
                "request_sha256": body["request_sha256"],
                "revision": 1,
                "payload": body["payload"],
                "summary": body["summary"],
            }
            self.docs[row["task_id"]] = row
            self.by_key[key] = row["task_id"]
            return _json_response(201, row)

        if request.method == "GET" and suffix == "":
            emp = request.url.params.get("employee_id")
            idem = request.url.params.get("idempotency_key")
            items = []
            for doc in self.docs.values():
                if doc["employee_id"] != emp:
                    continue
                if idem is not None and doc["idempotency_key"] != idem:
                    continue
                items.append({k: v for k, v in doc.items() if k != "payload"})
            return _json_response(200, {"items": items, "next_cursor": None})

        if suffix.startswith("/"):
            tid = suffix[1:]
            doc = self.docs.get(tid)
            if doc is None:
                return _error_response(404, "TASK_NOT_FOUND")
            if request.method == "GET":
                return _json_response(200, doc)
            if request.method == "PUT":
                self.put_calls += 1
                if self.fail_next_put_status is not None:
                    code = self.fail_next_put_status
                    self.fail_next_put_status = None
                    return _error_response(code, "REVISION_CONFLICT" if code == 409 else "UPSTREAM_UNAVAILABLE")
                body = json.loads(request.content)
                if body["expected_revision"] != doc["revision"]:
                    return _error_response(409, "REVISION_CONFLICT")
                updated = {
                    **doc,
                    "revision": doc["revision"] + 1,
                    "payload": body["payload"],
                    "summary": body["summary"],
                }
                self.docs[tid] = updated
                return _json_response(200, updated)
        return _error_response(404, "NOT_FOUND")


def _make_store(backend: _MemoryCoreWorkspaceBackend) -> tuple[CoreWorkspaceStore, httpx.Client]:
    http = httpx.Client(
        base_url=CORE_ORIGIN + "/api/core/v1/",
        transport=httpx.MockTransport(backend.handler),
        follow_redirects=False,
        trust_env=False,
    )
    client = TaskWorkspaceClient(http, "P4", SCOPE[1], SCOPE[0], lambda: "svc-token")
    return CoreWorkspaceStore({SCOPE: client}), http


def test_workspace_create_idempotency_retains_original():
    backend = _MemoryCoreWorkspaceBackend()
    store, http = _make_store(backend)
    try:
        fields = {"shop_id": "SHOP01", "tool": "generic", "operation": "check"}
        first = store.create(scope=SCOPE, owner="emp-1", idempotency_key="idem-1", fields=fields)
        second = store.create(scope=SCOPE, owner="emp-1", idempotency_key="idem-1", fields=fields)
        assert second["task_id"] == first["task_id"]
        assert len(backend.docs) == 1

        # Same idempotency key with different payload -> 409 conflict
        with pytest.raises(HTTPException) as exc:
            store.create(
                scope=SCOPE,
                owner="emp-1",
                idempotency_key="idem-1",
                fields={**fields, "operation": "other"},
            )
        assert exc.value.status_code == 409
        assert len(backend.docs) == 1

        # Unregistered scope -> 404
        with pytest.raises(HTTPException) as foreign:
            store.get(first["task_id"], scope=FOREIGN_SCOPE)
        assert foreign.value.status_code == 404
    finally:
        http.close()


def test_workspace_mutate_revision_conflict():
    backend = _MemoryCoreWorkspaceBackend()
    store, http = _make_store(backend)
    try:
        created = store.create(
            scope=SCOPE,
            owner="emp-1",
            idempotency_key="idem-2",
            fields={"shop_id": "SHOP01", "tool": "generic", "operation": "check"},
        )
        tid = created["task_id"]

        # No-op transition does not issue PUT
        unchanged = store.mutate(tid, scope=SCOPE, transition=lambda t: None)
        assert unchanged["revision"] == 1
        assert backend.put_calls == 0

        # Simulated 409 conflict preserves original state
        backend.fail_next_put_status = 409
        with pytest.raises(HTTPException) as conflict:
            store.mutate(tid, scope=SCOPE, transition=lambda t: t.__setitem__("state", "RUNNING"))
        assert conflict.value.status_code == 409
        assert store.get(tid, scope=SCOPE)["state"] == "AWAITING_ORIGINAL"

        # Simulated 503 failure does not auto-retry and keeps original state
        before_puts = backend.put_calls
        backend.fail_next_put_status = 503
        with pytest.raises(HTTPException) as unavailable:
            store.mutate(tid, scope=SCOPE, transition=lambda t: t.__setitem__("state", "RUNNING"))
        assert unavailable.value.status_code == 503
        assert backend.put_calls == before_puts + 1
        assert store.get(tid, scope=SCOPE)["state"] == "AWAITING_ORIGINAL"

        # Normal mutation succeeds and increments revision
        advanced = store.mutate(tid, scope=SCOPE, transition=lambda t: t.__setitem__("state", "RUNNING"))
        assert advanced["state"] == "RUNNING"
        assert advanced["revision"] == 2
        listed = store.list(scope=SCOPE, owner="emp-1")
        assert len(listed["items"]) == 1
        assert listed["items"][0]["state"] == "RUNNING"
    finally:
        http.close()


def test_legacy_workspace_record_backward_compatible():
    backend = _MemoryCoreWorkspaceBackend()
    legacy_tid = "a" * 32
    legacy_task = {
        "task_id": legacy_tid,
        "employee_id": "emp-legacy",
        "brand_id": SCOPE[0],
        "application_id": SCOPE[1],
        "shop_id": "SHOP01",
        "state": "COMPLETED",
        "legacy_sheets": [{"sheet_name": "Sheet1", "matched_count": 12}],
    }
    legacy_archive = {
        "inputs": {
            "state": "VERIFIED",
            "files": [{"operation_id": "legacy-op-1", "file_id": "file-1", "name": "orig.xlsx"}],
        }
    }
    backend.docs[legacy_tid] = {
        "task_id": legacy_tid,
        "employee_id": "emp-legacy",
        "idempotency_key": "legacy-idem",
        "request_sha256": digest(legacy_task),
        "revision": 3,
        "payload": {"task": legacy_task, "archive": legacy_archive},
        "summary": default_summary_projection(legacy_task),
    }

    store, http = _make_store(backend)
    try:
        loaded = store.get(legacy_tid, scope=SCOPE)
        assert loaded["task_id"] == legacy_tid
        assert loaded["revision"] == 3
        assert loaded["state"] == "COMPLETED"
        assert loaded["legacy_sheets"] == [{"sheet_name": "Sheet1", "matched_count": 12}]
        assert loaded["_pilot_archive"] == legacy_archive
        # Missing optional newer fields must not raise or mutate stored document
        assert "promotion_review" not in loaded
        assert backend.put_calls == 0
    finally:
        http.close()


def test_original_download_integrity_mismatch_rejected():
    content = b"original workbook bytes"
    good_sha = sha256(content).hexdigest()
    task = {"brand_id": SCOPE[0], "application_id": SCOPE[1], "task_id": "b" * 32, "employee_id": "emp-1"}
    operation_id = "op-orig-1"
    corrupt_mode = {"corrupt": False}

    def core(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/core/v1/service-credentials":
            assert json.loads(request.content) == file_scope(task)
            expires = (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()
            return _json_response(200, {"access_token": "tok-svc", "token_type": "Bearer", "expires_at": expires})
        if request.url.path == f"/api/core/v1/service-file-uploads/{operation_id}/content":
            payload = (b"X" * len(content)) if corrupt_mode["corrupt"] else content
            return httpx.Response(
                200,
                headers={
                    "Content-Type": "application/octet-stream",
                    "Content-Length": str(len(payload)),
                    "X-File-SHA256": good_sha,
                },
                content=payload,
            )
        return _error_response(404, "NOT_FOUND")

    transport = CoreServiceFileTransport(
        CORE_ORIGIN,
        lambda: "workload-bearer",
        http_transport=httpx.MockTransport(core),
    )
    gateway = ReviewFileGateway(transport)
    try:
        downloaded = gateway.download_original(
            task,
            operation_id=operation_id,
            expected_size=len(content),
            expected_sha256=good_sha,
        )
        assert downloaded == content

        corrupt_mode["corrupt"] = True
        with pytest.raises(FileArchiveError, match="FILE_DOWNLOAD_INTEGRITY_MISMATCH"):
            gateway.download_original(
                task,
                operation_id=operation_id,
                expected_size=len(content),
                expected_sha256=good_sha,
            )
    finally:
        transport.close()


def test_module_registration_default_404_and_duplicate_rejected():
    closed = []

    def core_unused(request: httpx.Request) -> httpx.Response:
        raise AssertionError("Core should not be called")

    # Default empty modules: health works, arbitrary route 404, closers run on shutdown
    app = _build_auth_app(core_unused, modules=(), closers=(lambda: closed.append("closed"),))
    with TestClient(app) as client:
        health = client.get("/api/health")
        assert health.status_code == 200
        assert health.json() == {"status": "ok", "service": "p4-review-base", "modules": []}
        assert client.get("/api/p4/v1/demo/items").status_code == 404
    assert closed == ["closed"]

    # Duplicate or invalid module names rejected
    with pytest.raises(ValueError, match="INVALID_OR_DUPLICATE_REVIEW_MODULE"):
        _build_auth_app(core_unused, modules=(_DummyModule("dup"), _DummyModule("dup")))
    with pytest.raises(ValueError, match="INVALID_OR_DUPLICATE_REVIEW_MODULE"):
        _build_auth_app(core_unused, modules=(_DummyModule("Invalid Name!"),))
'''


def _has_p4_runtime_deps(python_exe: str) -> bool:
    probe = subprocess.run(
        [python_exe, "-c", "import fastapi, httpx, pydantic, pytest"],
        capture_output=True,
        text=True,
    )
    return probe.returncode == 0


def _ensure_acceptance_python() -> str:
    override = os.environ.get("P4_ACCEPTANCE_PYTHON")
    if override and Path(override).is_file() and _has_p4_runtime_deps(override):
        return override
    if _has_p4_runtime_deps(sys.executable):
        return sys.executable

    req_hash = hashlib.sha256(REQUIREMENTS_CI.read_bytes()).hexdigest()[:12]
    venv_dir = Path(tempfile.gettempdir()) / f"ops-p4-acceptance-venv-{req_hash}"
    venv_python = venv_dir / ("Scripts" if os.name == "nt" else "bin") / ("python.exe" if os.name == "nt" else "python")
    if not (venv_python.is_file() and _has_p4_runtime_deps(str(venv_python))):
        subprocess.run([sys.executable, "-m", "venv", str(venv_dir)], check=True)
        subprocess.run(
            [str(venv_python), "-m", "pip", "install", "--disable-pip-version-check", "--quiet", "-r", str(REQUIREMENTS_CI)],
            check=True,
        )
    if not _has_p4_runtime_deps(str(venv_python)):
        raise RuntimeError(f"Failed to prepare P4 acceptance Python environment at {venv_python}")
    return str(venv_python)


class TestReq2026122503P4RuntimeBase(unittest.TestCase):
    def test_expected_files_exist_and_zero_brand_and_no_corporate_literals(self) -> None:
        brand_re = re.compile(r"\b(?:" + "|".join(FORBIDDEN_BRAND_TOKENS) + r")\b", re.IGNORECASE)
        for path in EXPECTED_NEW_FILES:
            self.assertTrue(path.is_file(), f"Missing required file: {path.relative_to(REPO_ROOT)}")
            content = path.read_text(encoding="utf-8")
            self.assertIsNone(
                brand_re.search(content),
                f"Brand keyword leaked into zero-brand P4 runtime base file {path.relative_to(REPO_ROOT)}",
            )
            for literal in FORBIDDEN_CORPORATE_LITERALS:
                self.assertNotIn(
                    literal,
                    content,
                    f"Hardcoded corporate host '{literal}' leaked into {path.relative_to(REPO_ROOT)}",
                )

    def test_check_local_includes_runtime_base_tests_and_platform_preserved(self) -> None:
        check_local_src = CHECK_LOCAL.read_text(encoding="utf-8")
        self.assertIn("p4/tests/test_runtime_base.py", check_local_src)

        platform_src = (P4_DIR / "platform.py").read_text(encoding="utf-8")
        self.assertIn("TOOLS = frozenset()", platform_src)
        self.assertIn("local_synthetic", platform_src)

    def test_dynamic_p4_runtime_base_acceptance_suite(self) -> None:
        python_exe = _ensure_acceptance_python()
        with tempfile.TemporaryDirectory(prefix="req_20261225_03_") as tmp:
            suite_file = Path(tmp) / "test_acceptance_suite.py"
            suite_file.write_text(DYNAMIC_PYTEST_SCRIPT, encoding="utf-8")
            env = {
                **os.environ,
                "PYTHONPATH": os.pathsep.join([str(FUNCTIONS_DIR), str(REPO_ROOT)]),
                "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1",
                "PYTHONDONTWRITEBYTECODE": "1",
            }
            proc = subprocess.run(
                [
                    python_exe,
                    "-B",
                    "-m",
                    "pytest",
                    "-q",
                    "-p",
                    "no:cacheprovider",
                    "--rootdir",
                    str(tmp),
                    "--basetemp",
                    str(Path(tmp) / "pt"),
                    str(suite_file),
                ],
                cwd=str(tmp),
                env=env,
                capture_output=True,
                text=True,
            )
            if proc.returncode != 0:
                self.fail(
                    f"Dynamic P4 runtime base acceptance suite failed (exit {proc.returncode}).\n"
                    f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
                )


if __name__ == "__main__":
    unittest.main()
