"""员工工作区、不可变标准版本和同操作编号归档。"""

from datetime import datetime, timezone
from hashlib import sha256
from urllib.parse import quote

from fastapi import HTTPException, Response

from ..core_files import FileArchiveError, digest, file_path
from ..core_service_files import FILE_RETENTION_EXPIRED_CODE
from ..workspace_store import RETENTION_STATE_DETAIL_PRUNED, default_summary_projection
from .domain import EXECUTION_CONTRACT, SCOPE, SHOP_ID, STORE_NAME

_SUMMARY_KEYS = (
    "store_name", "execution_contract", "standard_sha256", "capture_sha256", "summary",
    "scope", "coverage", "rule_id", "version", "expected_standard_version", "expected_standard_sha256",
    "retention_state", "detail_pruned_at", "retention_days",
)


def timestamp():
    return datetime.now(timezone.utc).isoformat()


def projection(task):
    view = {**default_summary_projection(task), **{k: task[k] for k in _SUMMARY_KEYS if k in task}}
    if "summary" not in view and isinstance(task.get("review_result"), dict):
        legacy = task["review_result"]
        view["summary"] = {k: legacy[k] for k in ("outcome", "complete", "counts", "result_sha256") if k in legacy}
    return view


def _owned(task, owner):
    if (task.get("employee_id") != owner or (task.get("brand_id"), task.get("application_id")) != SCOPE
            or task.get("shop_id") != SHOP_ID):
        raise HTTPException(404, "TASK_NOT_FOUND")
    return task


def writable(task, *operations):
    if task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
        raise HTTPException(409, "TASK_WORKSPACE_RETENTION_PRUNED")
    if task.get("execution_contract") != EXECUTION_CONTRACT or task.get("operation") not in operations:
        raise HTTPException(409, "TASK_READ_ONLY")


def _files(task):
    if task.get("execution_contract") == EXECUTION_CONTRACT:
        return task.get("files", {})
    # Historical workspaces store receipts alongside the task, sometimes keyed by object ID.
    archive = task.get("file_archive") or task.get("_pilot_archive") or {}
    items = {}
    for phase, role in (("inputs", "original"), ("output", "result"), ("outputs", "result")):
        entries = (archive.get(phase) or {}).get("files", [])
        if phase == "output" and task.get("coupon_review_archives"):
            entries = task["coupon_review_archives"][-1].get("files", [])
        if isinstance(entries, dict):
            entries = entries.values()
        for item in entries:
            if isinstance(item, dict) and item.get("file_id"):
                items[item.get("object_id") or role] = item
        if task.get(role + "_file"):
            items[role] = task[role + "_file"]
    return items


def public(task):
    view = projection(task)
    if "revision" in task:
        view["revision"] = task["revision"]
    if task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
        return view
    for key in ("parameters", "coupon_ids", "reference_rules", "reviews", "issue_handling", "issue_history",
                "content", "result", "review_result", "captured_at"):
        if key in task:
            view[key] = task[key]
    if task.get("coupon_review_result"):
        view["result"] = task["coupon_review_result"]
    elif "result" not in view and view.get("review_result"):
        view["result"] = view["review_result"]
    files = _files(task)
    if files:
        view["files"] = {role: {k: item[k] for k in ("name", "mime", "file_id", "size", "sha256") if k in item}
                         for role, item in files.items()}
        for role in ("original", "result"):
            if role in view["files"]:
                view[role + "_file"] = view["files"][role]
    return view


def metadata(filename, mime, raw):
    return {"name": filename, "mime": mime, "size": len(raw), "sha256": sha256(raw).hexdigest()}


def attachment(raw, filename, mime):
    return Response(raw, media_type=mime, headers={
        "Content-Disposition": "attachment; filename*=UTF-8''" + quote(filename, safe=""),
        "X-Content-Type-Options": "nosniff",
    })


def request_key(owner, key):
    # Keep user keys out of the namespace reserved for (employee, rule, version).
    return "request-" + digest([owner, key])


class Workspace:
    def __init__(self, runtime, bind_original):
        self.store = runtime.store
        self.files = runtime.files
        self.bind_original = bind_original

    def get(self, owner, task_id):
        return _owned(self.store.get(task_id, scope=SCOPE), owner)

    def create(self, owner, key, operation, **details):
        fields = {"tool": "rapido", "shop_id": SHOP_ID, "store_name": STORE_NAME,
                  "execution_contract": EXECUTION_CONTRACT, "operation": operation,
                  "retention_lifecycle": "COMMITTED", "state": "PREPARED", **details}
        task = self.store.create(scope=SCOPE, owner=owner, idempotency_key=key, fields=fields, projector=projection)
        return _owned(task, owner)

    def change(self, owner, task_id, operations, transition):
        def checked(task):
            writable(_owned(task, owner), *operations)
            transition(task)
        return _owned(self.store.mutate(task_id, scope=SCOPE, transition=checked, projector=projection), owner)

    def page(self, owner, cursor="0", key=None):
        page = self.store.list(scope=SCOPE, owner=owner, cursor=cursor, idempotency_key=key)
        items = [projection(_owned(t, owner)) for t in page["items"] if t.get("shop_id") == SHOP_ID]
        return {"items": items, "next_cursor": page.get("next_cursor") or ""}

    def standards(self, owner, rule_id=None):
        cursor = "0"
        seen = set()
        rows = []
        while cursor:
            if cursor in seen:
                raise HTTPException(503, "TASK_WORKSPACE_RESPONSE_INVALID")
            seen.add(cursor)
            page = self.page(owner, cursor)
            for item in page["items"]:
                if (item.get("operation") == "promotion_standard" and item.get("execution_contract") == EXECUTION_CONTRACT
                        and (rule_id is None or item.get("rule_id") == rule_id)):
                    if (item.get("state") != "CONFIRMED" or type(item.get("version")) is not int
                            or not item.get("standard_sha256")):
                        raise HTTPException(503, "STANDARD_RECORD_INVALID")
                    rows.append(item)
            cursor = page["next_cursor"]
        return sorted(rows, key=lambda row: (row["version"], row["created_at"]), reverse=True)

    def latest(self, owner, rule_id):
        rows = self.standards(owner, rule_id)
        return rows[0] if rows else None

    def confirm(self, owner, scope, coverage, content, checksum, expected):
        rule_id = scope["rule_id"]
        rows = self.standards(owner, rule_id)
        for item in rows:
            if item["version"] == expected:
                if item["standard_sha256"] != checksum:
                    raise HTTPException(409, "STANDARD_VERSION_CONFLICT")
                return self.get(owner, item["task_id"])
        if expected != (rows[0]["version"] + 1 if rows else 1):
            raise HTTPException(409, "STANDARD_VERSION_CONFLICT")
        # Core atomically enforces uniqueness of this version across worker processes.
        key = "standard-" + digest([owner, rule_id, expected])
        standard = content["standard"]
        summary = {"name": standard["name"], "kind": standard["kind"], "tier_count": len(standard["tiers"]),
                   "code_count": len(standard["codes"]), "excluded_count": len(content["excluded_codes"]),
                   "starts_at": standard["starts_at"], "ends_at": standard["ends_at"], "exclusion": content["exclusion"]}
        try:
            return self.create(owner, key, "promotion_standard", scope=scope, rule_id=rule_id, state="CONFIRMED",
                               coverage=coverage, content=content, standard_sha256=checksum,
                               version=expected, summary=summary)
        except HTTPException as exc:
            if exc.status_code == 409:
                raise HTTPException(409, "STANDARD_VERSION_CONFLICT") from exc
            raise

    def current_standard(self, task):
        owner = task["employee_id"]
        latest = self.latest(owner, task["rule_id"])
        version = latest["version"] if latest else None
        checksum = latest["standard_sha256"] if latest else None
        if (version, checksum) != (task["expected_standard_version"], task["expected_standard_sha256"]):
            raise HTTPException(409, "STANDARD_VERSION_CHANGED")
        return latest

    def reserve_capture(self, task, checksum, captured_at):
        """An uncertain upload can only resume with the same packet and original timestamp."""
        owner = task["employee_id"]

        def reserve(current):
            if current["state"] != "PREPARED":
                raise HTTPException(409, "CAPTURE_ALREADY_SUBMITTED")
            pending = current["_pilot_archive"].setdefault("pending_capture", {
                "sha256": checksum, "captured_at": captured_at,
            })
            if pending["sha256"] != checksum or pending["captured_at"] != captured_at:
                raise HTTPException(409, "CAPTURE_PENDING")
        return self.change(owner, task["task_id"], (task["operation"],), reserve)

    def archive(self, request, task, inputs, *, original):
        if self.bind_original:
            self.bind_original(request, task)
        receipts = {}
        for role, (meta, raw) in inputs.items():
            item = {**meta, "role": "frozen_plan_source" if original else "audit_package",
                    "operation_id": task["task_id"] + "-" + role}
            if hasattr(self.files, "upload_archived"):
                file_id = self.files.upload_archived(task, item, raw)
            else:
                receipt = self.files.archive_bytes(task, role=role, filename=item["name"], content=raw,
                                                   content_type=item["mime"], operation_id=item["operation_id"])
                if any(receipt.get(k) != item[k] for k in ("size", "sha256", "operation_id")):
                    raise FileArchiveError("FILE_RECEIPT_MISMATCH")
                file_id = receipt.get("file_id")
            file_path(file_id)
            receipts[role] = {**item, "file_id": file_id}
        return receipts

    def download(self, request, task, role):
        if task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
            raise HTTPException(410, FILE_RETENTION_EXPIRED_CODE)
        item = _files(task).get(role)
        if not item or not item.get("file_id"):
            raise HTTPException(404, "FILE_NOT_FOUND")
        file_path(item["file_id"])
        original = item.get("role") == "frozen_plan_source"
        if hasattr(self.files, "download_archived"):
            raw = self.files.download_archived(request, task, item, original=original)
        elif original and item.get("operation_id"):
            raw = self.files.download_original(task, operation_id=item["operation_id"],
                                               expected_size=item["size"], expected_sha256=item["sha256"])
        else:
            raise FileArchiveError("FILE_READ_UNAVAILABLE")
        if len(raw) != item["size"] or sha256(raw).hexdigest() != item["sha256"]:
            raise FileArchiveError("FILE_DOWNLOAD_INTEGRITY_MISMATCH")
        return attachment(raw, item.get("name", role), item.get("mime", "application/octet-stream"))
