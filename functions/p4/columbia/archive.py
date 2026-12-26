"""Checkpoint each Core operation before sending bytes. Recover by receipt only."""

from hashlib import sha256
from uuid import uuid4

from fastapi import HTTPException

from ..core_files import FileArchiveError, canonical
from ..core_service_files import FILE_RETENTION_EXPIRED_CODE
from ..workspace_store import RETENTION_STATE_DETAIL_PRUNED, default_summary_projection
from . import engine
from .domain import EXECUTION_CONTRACT, SCOPE, SHOP_ID


def projection(task):
    view = default_summary_projection(task)
    for key in ("execution_contract", "summary", "retention_state", "detail_pruned_at", "retention_days"):
        if key in task:
            view[key] = task[key]
    return view


def public(task):
    view = projection(task)
    if task.get("retention_state") != RETENTION_STATE_DETAIL_PRUNED:
        for key in ("revision", "parameters", "originals", "result"):
            if key in task:
                view[key] = task[key]
    return view


def owned(task, owner):
    if (task.get("brand_id"), task.get("application_id"), task.get("shop_id")) != (*SCOPE, SHOP_ID):
        raise HTTPException(404, "TASK_NOT_FOUND")
    if task.get("employee_id") != owner:
        raise HTTPException(403, "PERMISSION_DENIED")
    return task


def descriptor(name, content):
    return {"name": name, "size": len(content), "sha256": sha256(content).hexdigest()}


class TaskArchive:
    def __init__(self, runtime, owner):
        self.owner = owner
        self.store = runtime.store
        self.files = runtime.files

    def get(self, task_id):
        return owned(self.store.get(task_id, scope=SCOPE), self.owner)

    def change(self, task, transition):
        def checked(current):
            owned(current, self.owner)
            if (current.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED
                    or current.get("execution_contract") != EXECUTION_CONTRACT):
                raise HTTPException(409, "TASK_READ_ONLY")
            if current["revision"] != task["revision"]:
                raise HTTPException(409, "REVISION_CONFLICT")
            transition(current)

        return self.store.mutate(task["task_id"], scope=SCOPE, transition=checked, projector=projection)

    def upload(self, task, key, content=None, *, result=None, capture_hash=None):
        item = task["_pilot_archive"].get(key)
        if item is not None and item.get("file_id"):
            return task
        if item is None:
            output = key == "report"
            meta = descriptor("columbia-review.zip", content) if output else task["originals"][key]
            item = {**meta, "operation_id": uuid4().hex,
                    "role": "audit_package" if output else "frozen_plan_source"}

            def claim(current):
                current["_pilot_archive"][key] = item
                if output:
                    current["state"] = "ARCHIVING_REPORT"
                    current["capture_sha256"] = capture_hash
                    current["pending_summary"] = engine.summary(result)
                    # Core limits the workspace payload to 12 MiB. The package
                    # always includes every row, including for larger reviews.
                    if len(canonical(current)) + len(canonical(result)) < 11 * 1024**2:
                        current["pending_result"] = result

            task = self.change(task, claim)
            file_id = self.files.upload_archived(task, item, content)
        else:
            file_id = self.files.recover_receipt(task, item)
        if not file_id:
            raise FileArchiveError("FILE_RECEIPT_UNCOMMITTED")

        def verified(current):
            current["_pilot_archive"][key] = {**item, "file_id": file_id}
            if key == "report":
                current["state"] = "COMPLETED"
                current["summary"] = current.pop("pending_summary")
                if "pending_result" in current:
                    current["result"] = current.pop("pending_result")

        return self.change(task, verified)

    def finish(self, task, result, capture_hash=None):
        content = engine.report(task, result)
        return self.upload(task, "report", content, result=result, capture_hash=capture_hash)

    def read(self, request, task, key):
        if task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
            raise HTTPException(410, FILE_RETENTION_EXPIRED_CODE)
        item = task["_pilot_archive"].get(key)
        if not item or not item.get("file_id"):
            raise HTTPException(404, "FILE_NOT_FOUND")
        if hasattr(self.files, "download_archived"):
            data = self.files.download_archived(request, task, item, original=key != "report")
        else:
            data = self.files.download_original(
                task, operation_id=item["operation_id"], expected_size=item["size"], expected_sha256=item["sha256"],
            )
        if len(data) != item["size"] or sha256(data).hexdigest() != item["sha256"]:
            raise FileArchiveError("FILE_DOWNLOAD_INTEGRITY_MISMATCH")
        return item["name"], data
