"""Core-backed publication of owned, staged P1 artifacts."""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
import secrets
import sqlite3
import uuid
from contextlib import closing
from pathlib import Path
from urllib.parse import quote

import httpx
from fastapi import HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool

from .boundary import Actor, CORE_PREFIX, CSRF_COOKIE, ID, SESSION_COOKIE


class CoreFiles:
    def __init__(self, boundary, max_bytes: int) -> None:
        if max_bytes < 1:
            raise ValueError("P1 file limit must be positive")
        self.boundary = boundary
        self._publish_lock = asyncio.Lock()
        self.max_bytes = max_bytes
        self.workspace = getattr(boundary, "workspace", None)
        self.db_path = boundary.state_dir / "files.sqlite3"
        if self.workspace is not None:
            return
        with closing(sqlite3.connect(self.db_path)) as db, db:
            db.execute("""CREATE TABLE IF NOT EXISTS delivered_files (
                employee_id TEXT NOT NULL, task_id TEXT NOT NULL, kind TEXT NOT NULL,
                file_id TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL,
                name TEXT NOT NULL, version INTEGER NOT NULL,
                PRIMARY KEY(employee_id, task_id, kind)
            )""")
            db.execute("""CREATE TABLE IF NOT EXISTS delivered_file_receipts (
                file_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL
            )""")

    def _operation_id(self, idem: str) -> str:
        with closing(sqlite3.connect(self.db_path)) as db, db:
            db.execute("CREATE TABLE IF NOT EXISTS upload_operations (idem TEXT PRIMARY KEY, operation_id TEXT NOT NULL)")
            db.execute("INSERT OR IGNORE INTO upload_operations VALUES (?, ?)", (idem, str(uuid.uuid4())))
            return db.execute("SELECT operation_id FROM upload_operations WHERE idem=?", (idem,)).fetchone()[0]

    def _key(self, actor: Actor, task_id: str, kind: str) -> tuple[str, str, str]:
        if (
            actor.brand_id != self.boundary.brand_id or actor.application_id != self.boundary.application_id
            or not ID.fullmatch(task_id) or not ID.fullmatch(kind)
        ):
            raise HTTPException(404, "RESOURCE_NOT_FOUND")
        return actor.employee_id, task_id, kind

    def _get(self, key):
        if self.workspace is not None:
            employee, task, kind = key
            return self.workspace.file(task, employee, kind)
        with closing(sqlite3.connect(self.db_path)) as db:
            db.row_factory = sqlite3.Row
            row = db.execute(
                "SELECT * FROM delivered_files WHERE employee_id=? AND task_id=? AND kind=?", key,
            ).fetchone()
        return dict(row) if row else None

    def _client(self, request: Request):
        session = self.boundary._session(request)
        self.boundary.verify_write(request)
        csrf = request.cookies.get(CSRF_COOKIE, "") if request.method == "POST" else ""
        cookies = {SESSION_COOKIE: session}
        headers = {}
        if csrf:
            cookies[CSRF_COOKIE] = csrf
            headers = {"Origin": self.boundary.public_origin, "X-CSRF-Token": csrf}
        return httpx.AsyncClient(
            base_url=self.boundary.core_origin, cookies=cookies, headers=headers,
            timeout=30, follow_redirects=False, trust_env=False, transport=self.boundary._transport,
        )

    @staticmethod
    async def _call(client, method, path, expected, **kwargs):
        try:
            response = await client.request(method, CORE_PREFIX + path, **kwargs)
        except httpx.HTTPError as exc:
            raise HTTPException(503, "CORE_FILE_RESULT_UNCONFIRMED") from exc
        if response.status_code in (expected if isinstance(expected, tuple) else (expected,)):
            return response
        try:
            detail = response.json().get("error", {})
            code = detail.get("code")
        except (ValueError, AttributeError):
            code = None
        status = response.status_code if response.status_code in {401, 403, 404, 409, 413, 422} else 503
        raise HTTPException(status, code if isinstance(code, str) and ID.fullmatch(code) else "CORE_FILE_REQUEST_FAILED")

    @staticmethod
    def _json(response):
        try:
            body = response.json()
            if isinstance(body, dict):
                return body
        except ValueError:
            pass
        raise HTTPException(503, "INVALID_CORE_FILE_RESPONSE")

    async def publish(self, request: Request, actor: Actor, task_id: str, kind: str, path: Path) -> dict:
        async with self._publish_lock:
            return await self._publish(request, actor, task_id, kind, path)

    @staticmethod
    def _upload_arguments(key, actor, task_id, name, sha, old=None):
        fields = {"brand_id": actor.brand_id, "module_id": "P1", "application_id": actor.application_id,
                  "task_id": task_id}
        if old:
            fields["previous_file_id"] = old["file_id"]
        idem = hashlib.sha256(json.dumps([*key, fields, sha, name], sort_keys=True).encode()).hexdigest()
        return fields, idem

    def _archive_path(self, actor, task_id, operation_id):
        return (f"/service-task-workspaces/P1/{actor.application_id}/{actor.brand_id}"
                f"/tasks/{task_id}/files/{operation_id}")

    @staticmethod
    def _archive_operation_id(actor, task_id, kind):
        identity = json.dumps([actor.brand_id, actor.application_id, actor.employee_id, task_id, kind])
        return str(uuid.uuid5(uuid.NAMESPACE_URL, "ops-p1-data/immutable-artifact/" + identity))

    def _archive_client(self):
        secret = self.workspace.client.bearer()
        if not isinstance(secret, str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", secret):
            raise HTTPException(503, "P1_WORKSPACE_CREDENTIAL_UNAVAILABLE")
        return httpx.AsyncClient(
            base_url=self.boundary.core_origin, headers={"Authorization": f"Bearer {secret}"},
            timeout=30, follow_redirects=False, trust_env=False, transport=self.boundary._transport,
        )

    @staticmethod
    def _role(kind):
        return "original" if kind in {"template", "page"} or kind.startswith("input-") else "result"

    async def _record_archive(self, actor, task_id, kind, operation_id, result, expected):
        file_id = result.get("file_id")
        scope = result.get("scope")
        size, sha = result.get("size"), result.get("sha256")
        fields = {"module_id": "P1", "application_id": actor.application_id,
                  "brand_id": actor.brand_id, "task_id": task_id}
        if (not isinstance(file_id, str) or not ID.fullmatch(file_id)
                or not isinstance(scope, dict) or any(scope.get(k) != v for k, v in fields.items())
                or result.get("file_role") != self._role(kind)
                or result.get("original_name") != expected["name"]
                or type(size) is not int or not 0 < size <= self.max_bytes
                or not isinstance(sha, str) or not re.fullmatch(r"[a-f0-9]{64}", sha)
                or any(result.get(field) != value for field, value in expected.items() if field != "name")):
            raise HTTPException(503, "CORE_FILE_METADATA_MISMATCH")
        receipt = {"name": expected["name"], "size": size, "sha256": sha,
                   "operation_id": operation_id, "file_id": file_id, "version": 1}
        await run_in_threadpool(self.workspace.record_file, task_id, actor.employee_id, kind, receipt, None)
        return receipt

    async def recover_initial_file(self, actor, task_id, kind, expected):
        """Recover an interrupted immutable publish even when the scratch bytes are gone."""
        if self.workspace is None:
            raise RuntimeError("Recovery requires a durable P1 workspace")
        key = self._key(actor, task_id, kind)
        operation_id = self._archive_operation_id(actor, task_id, kind)
        old = await run_in_threadpool(self._get, key)
        if old:
            if old.get("operation_id") != operation_id or any(old.get(k) != v for k, v in expected.items()):
                raise HTTPException(409, "P1_FILE_VERSION_CHANGED")
            return old
        async with self._archive_client() as client:
            try:
                result = self._json(await self._call(
                    client, "GET", self._archive_path(actor, task_id, operation_id), 200,
                ))
            except HTTPException as exc:
                if exc.status_code == 404 and exc.detail == "ARCHIVE_RECEIPT_NOT_FOUND":
                    return None
                raise
        return await self._record_archive(actor, task_id, kind, operation_id, result, expected)

    async def _publish_archive(self, actor, task_id, kind, filename, sha, content):
        expected = {"name": filename, "size": len(content), "sha256": sha}
        identity = expected if self._role(kind) == "original" else {"name": filename}
        previous = await self.recover_initial_file(actor, task_id, kind, identity)
        if previous is not None:
            return previous
        operation_id = self._archive_operation_id(actor, task_id, kind)
        try:
            async with self._archive_client() as client:
                result = self._json(await self._call(
                    client, "PUT", self._archive_path(actor, task_id, operation_id), (200, 201),
                    content=content, headers={
                        "Content-Type": "application/octet-stream",
                        "Content-Disposition": "attachment; filename*=UTF-8''" + quote(filename, safe=""),
                        "X-File-Role": self._role(kind), "X-File-Size": str(len(content)), "X-File-SHA256": sha,
                    },
                ))
        except HTTPException as exc:
            if exc.status_code == 409 and exc.detail == "IDEMPOTENCY_CONFLICT":
                winner = await self.recover_initial_file(actor, task_id, kind, identity)
                if winner is not None:
                    return winner
            raise
        return await self._record_archive(actor, task_id, kind, operation_id, result, expected)

    async def read_archive_original(self, actor, task_id, kind, expected):
        if self._role(kind) != "original":
            raise HTTPException(404, "RESOURCE_NOT_FOUND")
        receipt = await self.recover_initial_file(actor, task_id, kind, expected)
        if receipt is None:
            raise HTTPException(409, "P1_INPUT_PUBLICATION_PENDING")
        path = self._archive_path(actor, task_id, receipt["operation_id"]) + "/content"
        size, sha = receipt["size"], receipt["sha256"]
        try:
            async with self._archive_client() as client, client.stream("GET", CORE_PREFIX + path) as response:
                response.raise_for_status()
                if (response.status_code != 200
                        or response.headers.get("Content-Type") != "application/octet-stream"
                        or response.headers.get("Content-Length") != str(size)
                        or response.headers.get("X-File-SHA256") != sha):
                    raise HTTPException(503, "CORE_FILE_INTEGRITY_FAILED")
                content = bytearray()
                async for piece in response.aiter_bytes():
                    content.extend(piece)
                    if len(content) > size:
                        raise HTTPException(503, "CORE_FILE_INTEGRITY_FAILED")
        except httpx.HTTPError as exc:
            raise HTTPException(503, "CORE_FILE_RESULT_UNCONFIRMED") from exc
        if len(content) != size or hashlib.sha256(content).hexdigest() != sha:
            raise HTTPException(503, "CORE_FILE_INTEGRITY_FAILED")
        return content

    async def _publish(self, request: Request, actor: Actor, task_id: str, kind: str, path: Path) -> dict:
        key = self._key(actor, task_id, kind)
        path = path.resolve()
        if not path.is_relative_to(self.boundary.state_dir) or not path.is_file():
            raise HTTPException(404, "RESOURCE_NOT_FOUND")
        with path.open("rb") as stream:
            content = stream.read(self.max_bytes + 1)
        if len(content) > self.max_bytes:
            raise HTTPException(413, "P1_FILE_TOO_LARGE_FOR_CORE")
        sha = hashlib.sha256(content).hexdigest()
        if self.workspace is not None:
            return await self._publish_archive(actor, task_id, kind, path.name, sha, content)
        old = await run_in_threadpool(self._get, key)
        confirmed_operation_id = None
        async with self._client(request) as client:
            if old and old["sha256"] == sha and old["name"] == path.name:
                result = self._json(await self._call(
                    client, "GET", f"/files/{old['file_id']}/metadata", 200, params={"brand_id": actor.brand_id},
                ))
                expected_id = old["file_id"]
                expected_version = old["version"]
            else:
                fields, idem = self._upload_arguments(key, actor, task_id, path.name, sha, old)
                operation_id = self._operation_id(idem)
                response = await self._call(
                    client, "POST", "/files", (200, 201), data=fields,
                    files={"file": (path.name, content, "application/octet-stream")},
                    headers={"Idempotency-Key": idem, "Operation-Id": operation_id},
                )
                result = self._json(response)
                if response.status_code == 200:
                    result = await self._read_operation(client, operation_id, actor.brand_id)
                    confirmed_operation_id = operation_id
                elif response.headers.get("Operation-Id") == operation_id:
                    confirmed_operation_id = operation_id
                expected_id = result.get("file_id")
                expected_version = old["version"] + 1 if old else 1
            if (
                not isinstance(expected_id, str) or not ID.fullmatch(expected_id)
                or result.get("file_id") != expected_id or result.get("sha256") != sha
                or result.get("size") != len(content) or result.get("version") != expected_version
                or result.get("brand_id") != actor.brand_id or result.get("application_id") != actor.application_id
                or result.get("module_id") != "P1" or result.get("task_id") != task_id
                or result.get("original_name") != path.name
            ):
                raise HTTPException(503, "CORE_FILE_METADATA_MISMATCH")
        with closing(sqlite3.connect(self.db_path)) as db, db:
            cursor = db.execute(
                """INSERT INTO delivered_files VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(employee_id, task_id, kind) DO UPDATE SET
                    file_id=excluded.file_id, sha256=excluded.sha256, size=excluded.size,
                    name=excluded.name, version=excluded.version
                WHERE delivered_files.version < excluded.version
                   OR delivered_files.file_id = excluded.file_id""",
                (*key, expected_id, sha, len(content), path.name, expected_version),
            )
            if cursor.rowcount != 1:
                raise HTTPException(409, "P1_FILE_VERSION_CHANGED")
            if confirmed_operation_id is not None:
                db.execute(
                    "INSERT OR IGNORE INTO delivered_file_receipts VALUES (?, ?)",
                    (expected_id, confirmed_operation_id),
                )
            receipt = db.execute(
                "SELECT operation_id FROM delivered_file_receipts WHERE file_id=?",
                (expected_id,),
            ).fetchone()
        if receipt is not None:
            result = {**result, "operation_id": receipt[0]}
        return result

    async def _read_operation(self, client, operation_id, brand_id):
        receipt = self._json(await self._call(client, "GET", f"/operations/{operation_id}", 200))
        ref = receipt.get("result_ref")
        if (receipt.get("operation_id") != operation_id or receipt.get("state") != "COMMITTED"
                or not isinstance(ref, dict) or not isinstance(ref.get("id"), str)
                or not ID.fullmatch(ref["id"])):
            raise HTTPException(503, "CORE_FILE_RESULT_UNCONFIRMED")
        return self._json(await self._call(
            client, "GET", f"/files/{ref['id']}/metadata", 200, params={"brand_id": brand_id},
        ))

    def _published(self, actor, task_id, kind):
        row = self._get(self._key(actor, task_id, kind))
        if not row:
            raise HTTPException(409, "CORE_FILE_PUBLICATION_PENDING")
        return row

    async def authorize_download(self, request: Request, actor: Actor, task_id: str, kind: str) -> dict:
        row = await run_in_threadpool(self._published, actor, task_id, kind)
        async with self._client(request) as client:
            result = self._json(await self._call(
                client, "POST", f"/files/{row['file_id']}/access-authorizations", 201,
                json={"brand_id": actor.brand_id, "operation": "DOWNLOAD", "reason": "P1 report download"},
                headers={"Idempotency-Key": secrets.token_hex(16)},
            ))
        authorization = result.get("authorization_id")
        if not isinstance(authorization, str) or not ID.fullmatch(authorization) or result.get("file_id") != row["file_id"]:
            raise HTTPException(503, "INVALID_CORE_FILE_RESPONSE")
        return result

    async def download(self, request: Request, actor: Actor, task_id: str, kind: str, authorization_id: str) -> Response:
        if not ID.fullmatch(authorization_id):
            raise HTTPException(422, "CORE_DOWNLOAD_AUTHORIZATION_REQUIRED")
        row = await run_in_threadpool(self._published, actor, task_id, kind)
        async with self._client(request) as client:
            result = await self._call(
                client, "GET", f"/files/{row['file_id']}/content", 200,
                params={"brand_id": actor.brand_id, "authorization_id": authorization_id},
            )
        if len(result.content) != row["size"] or hashlib.sha256(result.content).hexdigest() != row["sha256"]:
            raise HTTPException(503, "CORE_FILE_INTEGRITY_FAILED")
        return Response(result.content, media_type="application/octet-stream", headers={
            "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
            "Content-Disposition": "attachment; filename*=UTF-8''" + quote(row["name"], safe=""),
        })
