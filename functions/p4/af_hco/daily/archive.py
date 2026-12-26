"""P1 files use the owner's workspace bearer, separate from P4 service credentials."""

from hashlib import sha256
import re
from urllib.parse import quote
from uuid import NAMESPACE_URL, uuid5

from fastapi import HTTPException
import httpx

from platform_task_workspace import TaskWorkspaceClient, WorkspaceError
from ...core_files import FileArchiveError
from .domain import APPLICATION_ID


def metadata(name, data):
    return {"name": name, "size": len(data), "sha256": sha256(data).hexdigest()}


def publish(client: TaskWorkspaceClient, task_id: str, slot: str, name: str, data: bytes, role: str):
    scope = dict(module_id="P1", application_id=APPLICATION_ID, brand_id=client.brand_id, task_id=task_id)
    operation = uuid5(NAMESPACE_URL, f"{client.path}/{task_id}/{role}/{slot}")
    suffix = f"/{task_id}/files/{operation}"
    expected = metadata(name, data)

    def receipt():
        try:
            return client._request("GET", suffix, (200,))
        except WorkspaceError as exc:
            if exc.status_code == 404 and exc.code == "ARCHIVE_RECEIPT_NOT_FOUND":
                return None
            raise

    try:
        saved = receipt()
        if saved is None:
            try:
                response = client.http.put(client.path + suffix, content=data, headers={
                    "Authorization": "Bearer " + client.bearer(),
                    "Content-Type": "application/octet-stream",
                    "Content-Disposition": "attachment; filename*=UTF-8''" + quote(name, safe=""),
                    "X-File-Role": role, "X-File-Size": str(len(data)), "X-File-SHA256": expected["sha256"],
                })
                if response.status_code in (200, 201):
                    saved = response.json()
                elif response.status_code == 409 or response.status_code >= 500:
                    saved = receipt()
                else:
                    response.raise_for_status()
            except httpx.TransportError:
                saved = receipt()
    except (WorkspaceError, ValueError) as exc:
        raise HTTPException(503, "ARCHIVE_UNCONFIRMED") from exc
    if (not isinstance(saved, dict) or saved.get("scope") != scope
            or saved.get("file_role") != role or saved.get("original_name") != name
            or type(saved.get("size")) is not int or saved["size"] != len(data)
            or saved.get("sha256") != expected["sha256"]
            or not isinstance(saved.get("file_id"), str)
            or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", saved["file_id"])):
        raise FileArchiveError("FILE_RECEIPT_MISMATCH")
    return dict(expected, file_id=saved["file_id"], slot=slot)
