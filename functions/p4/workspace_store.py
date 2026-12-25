"""Core-backed review tasks and the original file archive."""

from collections.abc import Callable, Mapping
from contextlib import contextmanager
from copy import deepcopy
from datetime import datetime, timezone
from typing import Protocol
from uuid import uuid4

from fastapi import HTTPException

from platform_task_workspace import TaskWorkspaceClient, WorkspaceError
from .core_files import ServiceFileArchive, digest, file_scope
from .core_service_files import CoreServiceFileTransport, FILE_RETENTION_EXPIRED_CODE


DEFAULT_DRAFT_RETENTION_DAYS = 3
DEFAULT_DETAIL_FILE_RETENTION_DAYS = 180
RETENTION_STATE_DETAIL_PRUNED = "DETAIL_PRUNED"

Scope = tuple[str, str]
Projector = Callable[[dict], dict]


class ReviewTaskStore(Protocol):
    def create(
        self, *, scope: Scope, owner: str, idempotency_key: str, fields: dict,
        projector: Projector | None = None,
    ) -> dict: ...

    def get(self, task_id: str, *, scope: Scope) -> dict: ...

    def list(
        self, *, scope: Scope, owner: str, cursor: str = "0", idempotency_key: str | None = None,
    ) -> dict: ...

    def mutate(
        self, task_id: str, *, scope: Scope, transition: Callable[[dict], None],
        projector: Projector | None = None,
    ) -> dict: ...


def default_summary_projection(task: dict) -> dict:
    keys = (
        "task_id", "employee_id", "brand_id", "application_id", "shop_id",
        "tool", "operation", "state", "created_at", "updated_at",
    )
    return {key: task[key] for key in keys if key in task}


@contextmanager
def _workspace_errors(operation: str):
    try:
        yield
    except WorkspaceError as exc:
        status = exc.status_code
        if status == 409 and operation == "create":
            raise HTTPException(409, "IDEMPOTENCY_CONFLICT") from exc
        if status == 409 and operation == "replace":
            if exc.code == "TASK_WORKSPACE_RETENTION_PRUNED":
                raise HTTPException(409, exc.code) from exc
            raise HTTPException(409, "REVISION_CONFLICT") from exc
        if status == 404 and operation == "get":
            raise HTTPException(404, "TASK_NOT_FOUND") from exc
        if status in (401, 503) or (operation in ("get", "replace") and status >= 500):
            raise HTTPException(503, "TASK_WORKSPACE_UNAVAILABLE") from exc
        raise HTTPException(status, exc.code) from exc


def _unpack(document: dict, scope: Scope, task_id: str | None = None) -> dict:
    payload = document["payload"]
    task = payload.get("task")
    if payload.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
        # Projections may omit identity fields. Check any supplied identities
        # against the authenticated envelope and scope below.
        task = {
            "task_id": document["task_id"], "employee_id": document["employee_id"],
            "brand_id": scope[0], "application_id": scope[1],
            **document["summary"],
            "retention_state": RETENTION_STATE_DETAIL_PRUNED,
            "detail_pruned_at": document.get("detail_pruned_at") or payload.get("pruned_at"),
            "retention_days": payload.get("retention_days", DEFAULT_DETAIL_FILE_RETENTION_DAYS),
        }
    archive = payload.get("archive", {})
    if (
        not isinstance(task, dict) or not isinstance(archive, dict)
        or task.get("task_id") != document["task_id"]
        or (task_id is not None and document["task_id"] != task_id)
        or task.get("employee_id") != document["employee_id"]
        or (task.get("brand_id"), task.get("application_id")) != scope
        or (document.get("brand_id", scope[0]), document.get("application_id", scope[1])) != scope
    ):
        raise HTTPException(503, "TASK_WORKSPACE_RESPONSE_INVALID")
    return {**deepcopy(task), "revision": document["revision"], "_pilot_archive": deepcopy(archive)}


def _payload(task: dict) -> dict:
    # The revision lives on the Core envelope, the archive alongside the task.
    return {
        "task": {key: value for key, value in task.items() if key not in ("revision", "_pilot_archive")},
        "archive": task["_pilot_archive"],
    }


class CoreWorkspaceStore:
    def __init__(self, clients: Mapping[Scope, TaskWorkspaceClient]) -> None:
        self.clients = dict(clients)

    def _client(self, scope: Scope) -> TaskWorkspaceClient:
        if scope not in self.clients:
            raise HTTPException(404, "WORKSPACE_SCOPE_NOT_FOUND")
        return self.clients[scope]

    def create(
        self, *, scope: Scope, owner: str, idempotency_key: str, fields: dict,
        projector: Projector | None = None,
    ) -> dict:
        client = self._client(scope)
        fingerprint = digest(fields)
        task = {
            **fields, "task_id": uuid4().hex, "employee_id": owner,
            "brand_id": scope[0], "application_id": scope[1],
            "state": fields.get("state", "AWAITING_ORIGINAL"),
            "created_at": datetime.now(timezone.utc).isoformat(), "updated_at": None,
            "_pilot_archive": {},
        }
        summary = (projector or default_summary_projection)(task)
        with _workspace_errors("create"):
            document = client.create(
                task["task_id"], owner, idempotency_key, fingerprint, _payload(task), summary,
            )
        # An idempotent replay returns the original task ID, not the proposed UUID.
        if (
            document.get("employee_id") != owner
            or document.get("idempotency_key") != idempotency_key
            or document.get("request_sha256") != fingerprint
        ):
            raise HTTPException(503, "TASK_WORKSPACE_RESPONSE_INVALID")
        return _unpack(document, scope)

    def get(self, task_id: str, *, scope: Scope) -> dict:
        with _workspace_errors("get"):
            document = self._client(scope).get(task_id)
        return _unpack(document, scope, task_id)

    def list(
        self, *, scope: Scope, owner: str, cursor: str = "0", idempotency_key: str | None = None,
    ) -> dict:
        with _workspace_errors("list"):
            body = self._client(scope).list(owner, cursor=cursor, idempotency_key=idempotency_key)
        if any(item.get("employee_id") != owner for item in body["items"]):
            raise HTTPException(503, "TASK_WORKSPACE_RESPONSE_INVALID")
        return {
            "items": [item["summary"] for item in body["items"]],
            "next_cursor": body.get("next_cursor"),
        }

    def mutate(
        self, task_id: str, *, scope: Scope, transition: Callable[[dict], None],
        projector: Projector | None = None,
    ) -> dict:
        previous = self.get(task_id, scope=scope)
        if previous.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
            raise HTTPException(409, "TASK_WORKSPACE_RETENTION_PRUNED")
        updated = deepcopy(previous)
        transition(updated)
        if updated == previous:
            return previous
        for key in ("task_id", "employee_id", "brand_id", "application_id"):
            if updated.get(key) != previous[key]:
                raise HTTPException(503, "TASK_WORKSPACE_RESPONSE_INVALID")
        updated["updated_at"] = datetime.now(timezone.utc).isoformat()
        summary = (projector or default_summary_projection)(updated)
        # Never replay a transition on top of another worker's revision.
        with _workspace_errors("replace"):
            document = self._client(scope).replace(
                task_id, previous["revision"], _payload(updated), summary,
            )
        return _unpack(document, scope, task_id)


class ReviewFileGateway:
    def __init__(self, transport: CoreServiceFileTransport) -> None:
        self.transport = transport
        self.archive = ServiceFileArchive(transport)

    def upload_archived(self, task: dict, item: dict, content: bytes) -> str:
        return self.archive.archive(task, item, content)

    def recover_receipt(self, task: dict, item: dict) -> str | None:
        return self.archive.recover(task, item)

    def download_original(
        self, task: dict, *, operation_id: str, expected_size: int, expected_sha256: str,
    ) -> bytes:
        # read_original verifies the response headers and the streamed bytes.
        return self.transport.read_original(
            file_scope(task), operation_id, expected_size=expected_size, expected_sha256=expected_sha256,
        )
