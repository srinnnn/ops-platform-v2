"""接收原始导出，由 Functions 计算并保存唯一结果及原始证据。"""
from hashlib import sha256
import json
from datetime import datetime, timezone
from time import perf_counter

from fastapi import Form, HTTPException, Request, UploadFile

from .bape_engine import review_bape
from .core_files import file_scope
from .file_archive import ArchiveFile, MAX_FILE_BYTES
from .platform import digest


def install_bape_capture_routes(app):
    _install_capture(app, "bape")


def install_aape_capture_routes(app):
    _install_capture(app, "aape")


def _install_capture(app, tool):
    workspace = app.state.pilot
    binding_key = tool + "_capture_binding"

    @app.put("/api/p4/v1/tasks/{tid}/" + tool + "-capture")
    def capture(request: Request, tid: str, file: UploadFile, metadata: str = Form()):
        started = perf_counter()
        task = workspace.leased(request, tid)
        if task.get("tool") != tool:
            raise HTTPException(404, "TASK_NOT_FOUND")
        if workspace.service is None:
            raise HTTPException(503, "CORE_FILE_SERVICE_UNAVAILABLE")
        content = file.file.read(MAX_FILE_BYTES + 1)
        if not 0 < len(content) <= MAX_FILE_BYTES or len(metadata) > 65536:
            raise HTTPException(413, tool.upper() + "_CAPTURE_FILE_SIZE_LIMIT")
        try:
            facts = json.loads(metadata)
            binding = digest({"metadata": facts, "sha256": sha256(content).hexdigest()})
        except (ValueError, TypeError, RecursionError):
            raise HTTPException(422, tool.upper() + "_CAPTURE_METADATA_INVALID") from None
        if task.get(binding_key) and task[binding_key] != binding:
            raise HTTPException(409, tool.upper() + "_CAPTURE_IMMUTABLE")
        original = workspace.state.snapshot(task)["inputs"]
        if original["state"] != "VERIFIED" or len(original["files"]) != 1:
            raise HTTPException(409, "ORIGINAL_RECEIPT_REQUIRED")
        item = original["files"][0]
        standard = workspace.service.read_original(file_scope(task), item["operation_id"],
            expected_size=item["size"], expected_sha256=task["standard_sha256"])
        try:
            if tool == "aape":
                from .aape_engine import review_aape
                scope = workspace.scopes[(task["brand_id"], task["application_id"], task["shop_id"])]
                computed = review_aape(task, standard, content, facts, scope=scope)
            else:
                computed = review_bape(task, standard, content, facts)
        except (ValueError, TypeError, KeyError, AttributeError, OSError):
            raise HTTPException(422, tool.upper() + "_CAPTURE_INVALID") from None
        receipt = {"result_id": tid, "result_sha256": digest(computed["details"]),
            "task_id": tid, "execution_id": task["execution_id"]}
        # Re-read both brands' lease after ZIP parsing and calculation, before
        # persisting any business result or starting the archive operation.
        current = workspace.leased(request, tid)
        identity = ("tool", "task_id", "brand_id", "application_id", "shop_id", "employee_id",
                    "execution_id", "standard_sha256", "parameters")
        if any(task.get(k) != current.get(k) for k in identity):
            raise HTTPException(409, tool.upper() + "_TASK_CHANGED")
        if tool == "aape":
            receipt = computed["result_receipt"]
        result = computed["result"]
        task = workspace.changes(tid, {binding_key: binding, "execution_id": task["execution_id"],
            "capture_sha256": computed["capture_sha256"], "state": "ARCHIVE_PENDING",
            "result": result, "review_outcome": result["outcome"], "result_receipt": receipt,
            "collection": {"complete": True, "state": "COMPLETE", "recordCount": computed["summary"]["catalog_skus"], "fileCount": 1},
            "review_result": {"producer": "FUNCTIONS", "complete": result["complete"], "outcome": result["outcome"],
                "result_sha256": digest(result), "standard_sha256": task["standard_sha256"],
                "capture_sha256": computed["capture_sha256"]},
            **({"executionFinishedAt": datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z'),
                "timing": {"executionMs": round((perf_counter() - started) * 1000), "deliveryMs": None}}
               if not task.get("executionFinishedAt") else {})}, immutable=[binding_key, "result_receipt", "execution_id"])
        delivery_started = perf_counter()
        archive = workspace.stage(task, "output", tid, ArchiveFile("result", "audit_package", tool + "-verification.zip", "application/zip", computed["content"]))
        if archive["output"]["state"] != "VERIFIED":
            raise HTTPException(503, "OUTPUT_RECEIPT_PENDING")
        if not task.get('deliveryFinishedAt'):
            workspace.changes(tid, {'deliveryFinishedAt': datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z'),
                'timing': {**task.get('timing', {}), 'deliveryMs': round((perf_counter() - delivery_started) * 1000)}})
        return {**receipt, "capture_sha256": computed["capture_sha256"],
                "output_sha256": result["output_sha256"], "file_archive": archive}
