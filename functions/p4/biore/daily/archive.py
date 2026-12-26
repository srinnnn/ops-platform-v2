"""P1 uses Core workspace receipts, independent of P4 service credentials."""
from hashlib import sha256
from urllib.parse import quote

from ...core_files import FileArchiveError, file_path
from ...core_service_files import CoreServiceFileTransport
from .service import SCOPE


class DailyArchive:
    def __init__(self, client):
        self.client = client

    def recover_receipt(self, task, item):
        return self._request(task, item)

    def upload_archived(self, task, item, content):
        if len(content) != item["size"] or sha256(content).hexdigest() != item["sha256"]:
            raise FileArchiveError("STAGED_FILE_CHANGED")
        return self._request(task, item, content)

    def _request(self, task, item, content=None):
        scope = {"brand_id": SCOPE[0], "application_id": SCOPE[1], "task_id": task["task_id"], "module_id": "P1"}
        if (task["brand_id"], task["application_id"]) != SCOPE:
            raise FileArchiveError("FILE_SCOPE_MISMATCH")
        file_path(task["task_id"])
        file_path(item["operation_id"])
        path = f"{self.client.path}/{task['task_id']}/files/{item['operation_id']}"
        headers = {"Authorization": "Bearer " + self.client.bearer()}
        role = "original" if item["kind"] == "original" else "result"
        if content is None:
            response = self.client.http.get(path, headers=headers)
            if response.status_code == 404 and CoreServiceFileTransport._error_code(response) == "ARCHIVE_RECEIPT_NOT_FOUND":
                return None
        else:
            response = self.client.http.put(path, headers={
                **headers, "Content-Type": "application/octet-stream", "X-File-Role": role,
                "Content-Disposition": "attachment; filename*=UTF-8''" + quote(item["name"], safe=""),
                "X-File-Size": str(item["size"]), "X-File-SHA256": item["sha256"],
            }, content=content)
        response.raise_for_status()
        try:
            receipt = response.json()
            if (response.status_code not in ((200,) if content is None else (200, 201))
                    or any(receipt["scope"][key] != value for key, value in scope.items())
                    or receipt["file_role"] != role or receipt["original_name"] != item["name"]
                    or type(receipt["size"]) is not int or receipt["size"] != item["size"]
                    or receipt["sha256"] != item["sha256"]):
                raise FileArchiveError("FILE_RECEIPT_MISMATCH")
            file_path(receipt["file_id"])
            return receipt["file_id"]
        except (KeyError, ValueError, TypeError) as exc:
            raise FileArchiveError("FILE_RECEIPT_INVALID") from exc
