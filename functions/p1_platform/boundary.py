"""Verify Core identity and authorization at the P1 service boundary."""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import sqlite3
from base64 import urlsafe_b64decode, urlsafe_b64encode
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from fastapi import HTTPException, Request

SESSION_COOKIE = "__Host-ops-core-session"
CSRF_COOKIE = "__Host-ops-core-csrf"
CORE_PREFIX = "/api/core/v1"
ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\Z")
READ_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})


@dataclass(frozen=True)
class Actor:
    employee_id: str
    brand_id: str
    application_id: str


def origin(value: str, *, internal: bool = False) -> str:
    parsed = urlsplit(value)
    loopback = parsed.hostname in {"127.0.0.1", "::1", "localhost"}
    if (
        not parsed.hostname or parsed.username is not None or parsed.password is not None
        or parsed.path not in {"", "/"} or parsed.query or parsed.fragment
        or (parsed.scheme != "https" and not (internal and loopback and parsed.scheme == "http"))
    ):
        raise ValueError("Expected an HTTPS origin or a loopback HTTP upstream")
    return value.rstrip("/")


class ObjectStore:
    """Durably bind an object to its original employee and application scope."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(self._connect()) as db, db:
            db.execute(
                """CREATE TABLE IF NOT EXISTS object_owners (
                    kind TEXT NOT NULL, object_id TEXT NOT NULL,
                    brand_id TEXT NOT NULL, application_id TEXT NOT NULL, employee_id TEXT NOT NULL,
                    PRIMARY KEY (kind, object_id, brand_id, application_id)
                )"""
            )

    def _connect(self) -> sqlite3.Connection:
        return sqlite3.connect(self.path, timeout=5)

    @staticmethod
    def _key(kind: str, object_id: str, actor: Actor) -> tuple[str, str, str, str]:
        return kind, object_id, actor.brand_id, actor.application_id

    def record(self, kind: str, object_id: str, actor: Actor) -> None:
        key = self._key(kind, object_id, actor)
        with closing(self._connect()) as db, db:
            db.execute(
                "INSERT INTO object_owners VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
                (*key, actor.employee_id),
            )
            self._require(db, key, actor.employee_id)

    def require(self, kind: str, object_id: str, actor: Actor) -> None:
        with closing(self._connect()) as db, db:
            self._require(db, self._key(kind, object_id, actor), actor.employee_id)

    def owner_id(self, kind: str, object_id: str, brand_id: str, application_id: str) -> str | None:
        with closing(self._connect()) as db:
            row = db.execute(
                """SELECT employee_id FROM object_owners WHERE kind=? AND object_id=?
                   AND brand_id=? AND application_id=?""", (kind, object_id, brand_id, application_id),
            ).fetchone()
        return row[0] if row else None

    @staticmethod
    def _require(db: sqlite3.Connection, key: tuple[str, str, str, str], employee_id: str) -> None:
        row = db.execute(
            """SELECT employee_id FROM object_owners WHERE kind=? AND object_id=?
               AND brand_id=? AND application_id=?""", key,
        ).fetchone()
        if row != (employee_id,):
            raise HTTPException(404, "RESOURCE_NOT_FOUND")


class CoreBoundary:
    def __init__(
        self, core_origin: str, public_origin: str, brand_id: str, application_id: str,
        state_root: Path, *, transport: httpx.AsyncBaseTransport | None = None,
        workspace=None, authorization_only: bool = False,
    ) -> None:
        if any(not ID.fullmatch(v) or v.endswith(".") for v in (brand_id, application_id)):
            raise ValueError("Core brand/application IDs must be valid path components")
        self.core_origin = origin(core_origin, internal=True)
        self.public_origin = origin(public_origin)
        self.brand_id = brand_id
        self.application_id = application_id
        root = state_root.resolve()
        scope_hash = hashlib.sha256(json.dumps([brand_id, application_id]).encode()).hexdigest()
        self.state_dir = (root / scope_hash).resolve()
        if not self.state_dir.is_relative_to(root) or self.state_dir == root:
            raise ValueError("P1 state must stay inside its configured directory")
        self.workspace = workspace
        self.objects = (
            ObjectStore(self.state_dir / "owners.sqlite3")
            if workspace is None and not authorization_only else None
        )
        self._transport = transport
        from .files import CoreFiles

        self.files = None if authorization_only else CoreFiles(
            self, int(os.environ.get("P1_CORE_MAX_FILE_BYTES", 10 << 20))
        )

    def queue_report_audit(self, task_id: str, employee_id: str, occurred_at: str) -> None:
        from .core_work import CoreWork

        actor = Actor(employee_id, self.brand_id, self.application_id)
        CoreWork(self.state_dir / "core-work.sqlite3", actor).audit_completed(task_id, occurred_at)

    @classmethod
    def from_environment(cls) -> CoreBoundary | None:
        mode = os.environ.get("P1_MODE", "standalone")
        if mode == "standalone":
            return None
        if mode != "core":
            raise ValueError("P1_MODE must be core or standalone")
        core = os.environ["P1_CORE_ORIGIN"]
        public = os.environ["P1_PUBLIC_ORIGIN"]
        brand = os.environ["P1_BRAND_ID"]
        app = os.environ["P1_APPLICATION_ID"]
        state_root = Path(os.environ["P1_STATE_DIR"])
        storage = os.getenv("P1_WORKSPACE_STORAGE", "local")
        if storage == "local":
            return cls(core, public, brand, app, state_root)
        if storage != "core" or app != "p1-biore-daily-report":
            raise ValueError("Unsupported P1 workspace configuration")
        secret = os.getenv("OPS_P1_BIORE_WORKSPACE_SECRET", "")
        if (not re.fullmatch(r"[A-Za-z0-9_-]{43}", secret)
                or urlsafe_b64encode(urlsafe_b64decode(secret + "=")).decode().rstrip("=") != secret):
            raise ValueError("CORE_P1_WORKSPACE_SECRET_MISSING_OR_INVALID")
        from platform_task_workspace import TaskWorkspaceClient
        from .workspace import DailyWorkspaces

        http = httpx.Client(base_url=origin(core, internal=True) + CORE_PREFIX + "/",
                            timeout=15, trust_env=False, follow_redirects=False)
        workspace = DailyWorkspaces(TaskWorkspaceClient(http, "P1", app, brand, lambda: secret))
        return cls(core, public, brand, app, state_root, workspace=workspace)

    @staticmethod
    def _session(request: Request) -> str:
        session = request.cookies.get(SESSION_COOKIE, "")
        if not session or len(session) > 256 or not session.isascii() or any(c in session for c in '\r\n;'):
            raise HTTPException(401, "UNAUTHENTICATED")
        return session

    def verify_write(self, request: Request) -> None:
        if request.method in READ_METHODS:
            return
        header = request.headers.get("x-csrf-token", "")
        cookie = request.cookies.get(CSRF_COOKIE, "")
        if (
            request.headers.get("origin") != self.public_origin
            or not header or len(header) > 256 or not header.isascii()
            or not cookie.isascii() or not hmac.compare_digest(header, cookie)
        ):
            raise HTTPException(403, "CSRF_FAILED")

    async def authorize(self, request: Request, action: str) -> Actor:
        routed_scope = request.headers.get("x-p1-brand-id"), request.headers.get("x-p1-application-id")
        if routed_scope != (None, None) and routed_scope != (self.brand_id, self.application_id):
            raise HTTPException(404, "RESOURCE_NOT_FOUND")
        session = self._session(request)
        self.verify_write(request)
        async with httpx.AsyncClient(
            base_url=self.core_origin, cookies={SESSION_COOKIE: session},
            timeout=5, follow_redirects=False, trust_env=False, transport=self._transport,
        ) as client:
            identity = await self._get(client, "/me")
            grants = await self._get(client, "/me/permissions", params={
                "brand_id": self.brand_id, "module_id": "P1", "application_id": self.application_id,
            })
        employee_id = identity.get("employee_id")
        if (
            not isinstance(employee_id, str) or not ID.fullmatch(employee_id)
            or grants.get("employee_id") != employee_id or grants.get("brand_id") != self.brand_id
            or not isinstance(grants.get("permissions"), list)
        ):
            raise HTTPException(503, "INVALID_CORE_IDENTITY_RESPONSE")
        if not any(
            isinstance(p, dict) and p.get("module_id") == "P1"
            and p.get("application_id") == self.application_id and p.get("action") == action
            for p in grants["permissions"]
        ):
            raise HTTPException(403, "PERMISSION_DENIED")
        return Actor(employee_id, self.brand_id, self.application_id)

    @staticmethod
    async def _get(client: httpx.AsyncClient, path: str, **kwargs) -> dict:
        try:
            response = await client.get(CORE_PREFIX + path, **kwargs)
            if response.status_code in {401, 403, 404}:
                raise HTTPException(response.status_code, {
                    401: "UNAUTHENTICATED", 403: "PERMISSION_DENIED", 404: "RESOURCE_NOT_FOUND",
                }[response.status_code])
            if response.status_code != 200:
                raise HTTPException(503, "CORE_UNAVAILABLE")
            body = response.json()
            if not isinstance(body, dict):
                raise ValueError("invalid Core response")
            return body
        except (httpx.HTTPError, ValueError) as exc:
            raise HTTPException(503, "CORE_UNAVAILABLE") from exc
