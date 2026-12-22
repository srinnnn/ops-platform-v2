"""Scoped transport for Core-owned task workspaces shared by approved business modules."""

from __future__ import annotations

import re
from collections.abc import Callable

import httpx


_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
_SHA = re.compile(r"[a-f0-9]{64}")
_CODE = re.compile(r"[A-Z][A-Z0-9_]{1,95}")


class WorkspaceError(Exception):
    def __init__(self, status_code: int, code: str):
        super().__init__(code)
        self.status_code = status_code
        self.code = code


def _bad_response() -> WorkspaceError:
    return WorkspaceError(503, "TASK_WORKSPACE_RESPONSE_INVALID")


def _envelope(row: dict, *, full: bool = True) -> dict:
    if not (
        isinstance(row, dict)
        and isinstance(row.get("task_id"), str)
        and _ID.fullmatch(row["task_id"])
        and isinstance(row.get("employee_id"), str)
        and _ID.fullmatch(row["employee_id"])
        and isinstance(row.get("idempotency_key"), str)
        and row["idempotency_key"]
        and isinstance(row.get("request_sha256"), str)
        and _SHA.fullmatch(row["request_sha256"])
        and type(row.get("revision")) is int
        and row["revision"] >= 1
        and isinstance(row.get("summary"), dict)
        and (not full or isinstance(row.get("payload"), dict))
    ):
        raise _bad_response()
    return row


class TaskWorkspaceClient:
    def __init__(self, http: httpx.Client, module_id: str, application_id: str,
                 brand_id: str, bearer: Callable[[], str]):
        bape_coupon = (module_id, application_id, brand_id) == (
            "P3", "p3-bape-promotion-config", "b3fcfcc319ba669fae2a92780cc62601")
        if not (module_id in ("P1", "P4") or bape_coupon) or not all(
            isinstance(value, str) and _ID.fullmatch(value)
            for value in (application_id, brand_id)
        ):
            raise ValueError("INVALID_TASK_WORKSPACE_SCOPE")
        self.brand_id = brand_id
        self.application_id = application_id
        self.http = http
        self.bearer = bearer
        self.path = f"service-task-workspaces/{module_id}/{application_id}/{brand_id}/tasks"

    def _request(self, method: str, path: str, expected: tuple[int, ...], **kwargs) -> dict:
        return self._request_at(method, self.path + path, expected, **kwargs)

    def _request_at(self, method: str, path: str, expected: tuple[int, ...], *, idempotency_key=None, **kwargs) -> dict:
        token = self.bearer()
        if not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9_~-]{1,8192}", token):
            raise WorkspaceError(503, "TASK_WORKSPACE_CREDENTIAL_UNAVAILABLE")
        headers = {"Authorization": f"Bearer {token}"}
        if idempotency_key is not None:
            if not isinstance(idempotency_key, str) or not _ID.fullmatch(idempotency_key):
                raise WorkspaceError(422, "IDEMPOTENCY_KEY_REQUIRED")
            headers["Idempotency-Key"] = idempotency_key
        try:
            response = self.http.request(
                method, path, headers=headers,
                follow_redirects=False, **kwargs,
            )
        except httpx.RequestError as error:
            raise WorkspaceError(503, "TASK_WORKSPACE_UNAVAILABLE") from error
        try:
            body = response.json()
        except ValueError:
            body = None
        if response.status_code not in expected:
            detail = body.get("error") if isinstance(body, dict) else None
            code = detail.get("code") if isinstance(detail, dict) else None
            code = code if isinstance(code, str) and _CODE.fullmatch(code) else "TASK_WORKSPACE_UNAVAILABLE"
            status = response.status_code if 400 <= response.status_code <= 599 else 503
            raise WorkspaceError(status, code)
        if not isinstance(body, dict):
            raise _bad_response()
        return body

    @staticmethod
    def _task_path(task_id: str) -> str:
        if not isinstance(task_id, str) or not _ID.fullmatch(task_id):
            raise WorkspaceError(404, "TASK_NOT_FOUND")
        return "/" + task_id

    def create(self, task_id, employee_id, idempotency_key, request_sha256, payload, summary) -> dict:
        identity = {"employee_id": employee_id, "idempotency_key": idempotency_key,
                    "request_sha256": request_sha256}
        row = _envelope(self._request("POST", "", (200, 201), json={
            "task_id": task_id, "payload": payload, "summary": summary, **identity,
        }))
        if any(row[key] != value for key, value in identity.items()):
            raise _bad_response()
        return row

    def get(self, task_id: str) -> dict:
        row = _envelope(self._request("GET", self._task_path(task_id), (200,)))
        if row["task_id"] != task_id:
            raise _bad_response()
        return row

    def list(self, employee_id: str, cursor: str = "0", *, idempotency_key: str | None = None) -> dict:
        params = {"employee_id": employee_id, "cursor": cursor}
        if idempotency_key is not None:
            params["idempotency_key"] = idempotency_key
        body = self._request("GET", "", (200,), params=params)
        next_cursor = body.get("next_cursor")
        if not isinstance(body.get("items"), list) or (
            next_cursor is not None
            and (not isinstance(next_cursor, str) or not re.fullmatch(r"[0-9]+", next_cursor))
        ):
            raise _bad_response()
        for item in body["items"]:
            row = _envelope(item, full=False)
            if row["employee_id"] != employee_id or (
                idempotency_key is not None and row["idempotency_key"] != idempotency_key
            ):
                raise _bad_response()
        return body

    def replace(self, task_id, expected_revision, payload, summary) -> dict:
        row = _envelope(self._request("PUT", self._task_path(task_id), (200,), json={
            "expected_revision": expected_revision, "payload": payload, "summary": summary,
        }))
        if (row["task_id"] != task_id or row["revision"] != expected_revision + 1
                or row["payload"] != payload or row["summary"] != summary):
            raise _bad_response()
        return row
