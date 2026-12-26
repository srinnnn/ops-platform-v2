"""Task-scoped service uploads and per-request employee downloads."""

from contextlib import contextmanager
from hashlib import sha256
from urllib.parse import quote
from uuid import uuid4

from fastapi import HTTPException, Request, Response
import httpx

from ..core_files import FileArchiveError, digest, file_path, file_scope, read_bytes
from ..core_service_files import FILE_RETENTION_EXPIRED_CODE
from ..web_auth import CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE
from ..workspace_store import RETENTION_STATE_DETAIL_PRUNED, ReviewFileGateway


@contextmanager
def _archive_errors():
    try:
        yield
    except httpx.HTTPStatusError as exc:
        status = exc.response.status_code
        if status == 410:
            raise HTTPException(410, FILE_RETENTION_EXPIRED_CODE) from exc
        if status in (401, 403, 413):
            code = {401: "UNAUTHENTICATED", 403: "PERMISSION_DENIED", 413: "FILE_TOO_LARGE"}[status]
            raise HTTPException(status, code) from exc
        raise HTTPException(503, "FILE_ARCHIVE_UNAVAILABLE") from exc
    except FileArchiveError as exc:
        if str(exc) == FILE_RETENTION_EXPIRED_CODE:
            raise HTTPException(410, FILE_RETENTION_EXPIRED_CODE) from exc
        raise HTTPException(502, str(exc)) from exc
    except (httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
        raise HTTPException(503, "FILE_ARCHIVE_UNAVAILABLE") from exc


class RitualsFileGateway(ReviewFileGateway):
    def __init__(self, transport, config):
        super().__init__(transport)
        self.config = config

    def _employee(self, request: Request):
        if request.headers.get("sec-fetch-site") == "cross-site":
            raise HTTPException(403, "CSRF_REJECTED")
        # Isolate the employee session from the long-lived workload transport.
        csrf = request.cookies.get(CSRF_COOKIE, "")
        session = request.cookies.get(SESSION_COOKIE, "")
        if not csrf or not csrf.isascii() or not session or not session.isascii():
            raise HTTPException(403, "CSRF_REJECTED")
        return httpx.Client(
            base_url=self.config.core_origin + "/api/core/v1/", timeout=30, trust_env=False,
            follow_redirects=False, cookies={SESSION_COOKIE: session, CSRF_COOKIE: csrf},
            headers={"Origin": self.config.public_origin, CSRF_HEADER: csrf},
        )

    def bind(self, request, task):
        scope = file_scope(task)
        self.transport.http.post(
            "service-task-intents", json={**scope, "employee_id": task["employee_id"]},
            headers={"Authorization": "Bearer " + self.transport.workload_bearer()},
        ).raise_for_status()
        with self._employee(request) as employee:
            task_id = scope.pop("task_id")
            binding = employee.put(f"service-task-bindings/{task_id}", json=scope).raise_for_status().json()
            if not isinstance(binding, dict) or binding.get("state") != "ACTIVE" or not binding.get("binding_id"):
                raise FileArchiveError("BINDING_UNCONFIRMED")

    def download_archived(self, request, task, item):
        path = file_path(item["file_id"]).lstrip("/")
        with self._employee(request) as employee:
            ticket = employee.post(
                path + "/access-authorizations", headers={"Idempotency-Key": uuid4().hex},
                json={"brand_id": task["brand_id"], "operation": "DOWNLOAD", "reason": "Rituals 上新核验归档下载"},
            ).raise_for_status().json()
            if (not isinstance(ticket, dict) or ticket.get("file_id", item["file_id"]) != item["file_id"]
                    or not isinstance(ticket.get("authorization_id"), str) or not ticket["authorization_id"]):
                raise FileArchiveError("FILE_AUTHORIZATION_INVALID")
            with employee.stream("GET", path + "/content", params={
                "brand_id": task["brand_id"], "authorization_id": ticket["authorization_id"],
            }) as response:
                response.raise_for_status()
                if response.status_code != 200:
                    raise FileArchiveError("FILE_DOWNLOAD_INTEGRITY_MISMATCH")
                return read_bytes(response, item["size"])


def archive_files(gateway, request, task, phase, entries):
    with _archive_errors():
        if hasattr(gateway, "bind"):
            gateway.bind(request, task)
        role = "frozen_plan_source" if phase == "inputs" else "audit_package"
        files = []
        for index, (name, media_type, data) in enumerate(entries):
            # Core checks the receipt before transferring bytes. Always reuse the
            # operation ID for this slot, including after a workspace write timeout.
            item = {
                "operation_id": digest([task["task_id"], phase, index]),
                "name": name, "media_type": media_type, "role": role,
                "size": len(data), "sha256": sha256(data).hexdigest(),
            }
            if hasattr(gateway, "upload_archived"):
                item["file_id"] = gateway.upload_archived(task, item, data)
            else:
                receipt = gateway.upload_file(task, filename=name, media_type=media_type, content=data,
                                              role=role, phase=phase, operation_id=item["operation_id"])
                if any(receipt[key] != item[key] for key in ("name", "size", "sha256")):
                    raise FileArchiveError("FILE_RECEIPT_MISMATCH")
                item["file_id"] = receipt["file_id"]
            file_path(item["file_id"])
            files.append(item)
        return {"state": "VERIFIED", "files": files}


def download_file(gateway, request, task, file_id):
    if task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
        raise HTTPException(410, FILE_RETENTION_EXPIRED_CODE)
    archive = task.get("file_archive") or task.get("_pilot_archive", {})
    item = next((entry for phase in ("inputs", "output") for entry in archive.get(phase, {}).get("files", [])
                 if entry.get("file_id") == file_id), None)
    if item is None:
        raise HTTPException(404, "FILE_NOT_FOUND")
    with _archive_errors():
        content = gateway.download_archived(request, task, item)
        if (type(item["size"]) is not int or len(content) != item["size"]
                or sha256(content).hexdigest() != item["sha256"]):
            raise FileArchiveError("FILE_DOWNLOAD_INTEGRITY_MISMATCH")
        return Response(
            content, media_type=item.get("media_type") or item.get("mime") or "application/octet-stream",
            headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
                     "Content-Disposition": "attachment; filename*=UTF-8''" + quote(item["name"], safe="")},
        )
