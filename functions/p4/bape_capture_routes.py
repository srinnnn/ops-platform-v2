"""接收原始导出，由 Functions 计算并保存唯一结果及原始证据。"""
from hashlib import sha256
import json
from datetime import datetime, timezone
from time import perf_counter

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import UploadFile as ParsedFile
from starlette.formparsers import MultiPartException, MultiPartParser

from . import chrome_bape
from .bape_engine import review_bape
from .core_files import ServiceFileArchive, file_scope
from .file_archive import ArchiveFile, MAX_FILE_BYTES
from .platform import digest
from .stop_proof import strict_json, utc_datetime


def install_bape_capture_routes(app):
    workspace = app.state.pilot

    @app.get("/api/p4/v1/tasks/{tid}/bape-result")
    def result(request: Request, tid: str):
        task = workspace.leased(request, tid)
        if chrome_bape.BINDING not in task:
            raise HTTPException(404, "TASK_NOT_FOUND")
        chrome_bape.available(task)
        if not task.get("result_receipt"):
            if not task.get("bape_export_started") or chrome_bape.STOP in task:
                raise HTTPException(409, "BAPE_CAPTURE_CONFLICT")
            raise HTTPException(409, "BAPE_CAPTURE_NOT_RECEIVED")
        if workspace.state.snapshot(task)["output"]["state"] == "PENDING":
            # Only query the original operation. Never replay an upload on GET.
            snapshot = workspace.state.retry(task, ServiceFileArchive(workspace.service))
            if snapshot["output"]["error"] == "FILE_RESUBMISSION_REQUIRED":
                raise HTTPException(409, "BAPE_ARCHIVE_RESUBMISSION_REQUIRED")
            task = workspace.leased(request, tid)
        return _receipt(workspace, request, task)

    @app.put("/api/p4/v1/tasks/{tid}/bape-capture")
    async def bape_capture(request: Request, tid: str):
        # Validate the lease before spooling. Bound both fixed-length and streamed multipart bodies.
        task = await run_in_threadpool(workspace.leased, request, tid)
        if task.get("tool") != "bape":
            raise HTTPException(404, "TASK_NOT_FOUND")
        chrome_bape.available(task)
        limit = chrome_bape.CAPTURE_LIMIT if chrome_bape.BINDING in task else MAX_FILE_BYTES

        async def bounded():
            remaining = limit + (128 << 10)
            async for chunk in request.stream():
                remaining -= len(chunk)
                if remaining < 0:
                    raise MultiPartException("BAPE_CAPTURE_FILE_SIZE_LIMIT")
                yield chunk

        if request.headers.get("content-type", "").split(";")[0].strip().lower() != "multipart/form-data":
            raise HTTPException(422, "BAPE_CAPTURE_INVALID")
        if chrome_bape.BINDING in task:
            ref = request.state.bape_archive_ref
            task = await run_in_threadpool(chrome_bape.begin_upload, workspace, task, archive_ref=ref)
        try:
            form = await MultiPartParser(request.headers, bounded(), max_files=1, max_fields=1).parse()
        except (MultiPartException, ValueError) as exc:
            if str(exc) == "BAPE_CAPTURE_FILE_SIZE_LIMIT":
                raise HTTPException(413, "BAPE_CAPTURE_FILE_SIZE_LIMIT") from None
            raise HTTPException(422, "BAPE_CAPTURE_INVALID") from None
        try:
            file, metadata = form.get("file"), form.get("metadata")
            if not isinstance(file, ParsedFile) or not isinstance(metadata, str):
                raise HTTPException(422, "BAPE_CAPTURE_INVALID")
            return await run_in_threadpool(capture, request, tid, task, file, metadata)
        finally:
            await form.close()

    def capture(request, tid, task, file, metadata):
        started = perf_counter()
        if workspace.service is None:
            raise HTTPException(503, "CORE_FILE_SERVICE_UNAVAILABLE")
        chrome = chrome_bape.BINDING in task
        limit = chrome_bape.CAPTURE_LIMIT if chrome else MAX_FILE_BYTES
        content = file.file.read(limit + 1)
        if not 0 < len(content) <= limit or len(metadata) > 65536:
            raise HTTPException(413, "BAPE_CAPTURE_FILE_SIZE_LIMIT")
        try:
            facts = strict_json(metadata) if chrome else json.loads(metadata)
            capture_sha = sha256(content).hexdigest()
            binding = digest({"metadata": facts, "sha256": capture_sha})
        except (ValueError, TypeError, RecursionError):
            raise HTTPException(422, "BAPE_CAPTURE_METADATA_INVALID") from None
        if task.get("bape_capture_binding") and task["bape_capture_binding"] != binding:
            raise HTTPException(409, "BAPE_CAPTURE_IMMUTABLE")
        if chrome:
            if chrome_bape.STOP in task or task.get("bape_export_started") is not True:
                raise HTTPException(409, "BAPE_CAPTURE_CONFLICT")
            if task.get("bape_capture_binding") and workspace.state.snapshot(task)["state"] == "VERIFIED":
                return _receipt(workspace, request, task)
            chrome_bape.original(workspace, task)
        original = workspace.state.snapshot(task)["inputs"]
        if original["state"] != "VERIFIED" or len(original["files"]) != 1:
            raise HTTPException(409, "ORIGINAL_RECEIPT_REQUIRED")
        item = original["files"][0]
        standard = workspace.service.read_original(file_scope(task), item["operation_id"],
            expected_size=item["size"], expected_sha256=task["standard_sha256"])
        claimed = False
        try:
            if chrome:
                task = chrome_bape.claim(workspace, request, task, binding, facts, capture_sha, len(content))
                claimed = True
            computed = review_bape(task, standard, content, facts,
                                   export_snapshot=chrome and getattr(request.state, chrome_bape.SNAPSHOT_FLAG, False))
        except (ValueError, TypeError, KeyError, AttributeError, OSError, OverflowError):
            if claimed:
                chrome_bape.reject(workspace, request, task, facts["file"])
            raise HTTPException(422, "BAPE_CAPTURE_INVALID") from None
        receipt = {"result_id": tid, "result_sha256": digest(computed["details"]),
            "task_id": tid, "execution_id": task["execution_id"]}
        result = computed["result"]
        if chrome:
            receipt["result_sha256"] = digest(result)
        finished = datetime.now(timezone.utc)
        elapsed = perf_counter() - started
        if chrome:
            due = task["_execution_submission"].get("due_at")
            elapsed = (finished - utc_datetime(due or task["dispatch_issued_at"])).total_seconds()
        fields = {"bape_capture_binding": binding,
            "capture_sha256": computed["capture_sha256"], "state": "ARCHIVE_PENDING",
            "result": result, "review_outcome": result["outcome"], "result_receipt": receipt,
            "collection": {"complete": True, "state": "COMPLETE", "recordCount": computed["summary"]["catalog_skus"], "fileCount": 1},
            "review_result": {"producer": "FUNCTIONS", "complete": result["complete"], "outcome": result["outcome"],
                "result_sha256": digest(result), "standard_sha256": task["standard_sha256"],
                "capture_sha256": computed["capture_sha256"]},
            **({"executionFinishedAt": finished.isoformat().replace('+00:00', 'Z'),
                "timing": {"executionMs": round(elapsed * 1000), "deliveryMs": None}}
               if not task.get("executionFinishedAt") else {})}
        output = ArchiveFile("result", "audit_package", "bape-verification.zip", "application/zip", computed["content"])
        if chrome:
            current = workspace.leased(request, tid)
            if digest(current) != digest(task):
                raise HTTPException(409, "BAPE_TASK_CHANGED")

            def reserve(saved):
                if (digest(saved) != digest(task) or chrome_bape.STOP in saved or saved.get("no_export_proof")
                        or saved.get("result_receipt", receipt) != receipt):
                    raise HTTPException(409, "BAPE_CAPTURE_CONFLICT")
                saved.update(fields)

            archive = workspace.state.stage(current, "output", tid, output,
                ServiceFileArchive(workspace.service), reserve=reserve)
            if archive["output"]["state"] != "VERIFIED":
                raise HTTPException(503, "OUTPUT_RECEIPT_PENDING")
            return _receipt(workspace, request, workspace.leased(request, tid))
        task = workspace.changes(tid, fields, immutable=["bape_capture_binding", "result_receipt"])
        delivery_started = perf_counter()
        archive = workspace.stage(task, "output", tid, output)
        if archive["output"]["state"] != "VERIFIED":
            raise HTTPException(503, "OUTPUT_RECEIPT_PENDING")
        if not task.get('deliveryFinishedAt'):
            workspace.changes(tid, {'deliveryFinishedAt': datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z'),
                'timing': {**task.get('timing', {}), 'deliveryMs': round((perf_counter() - delivery_started) * 1000)}})
        return {**receipt, "output_sha256": result["output_sha256"], "file_archive": archive}


def _receipt(workspace, request, task):
    return JSONResponse(chrome_bape.result_receipt(workspace, request, task), headers={"Cache-Control": "no-store"})
