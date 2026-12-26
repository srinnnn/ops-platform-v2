"""Employee-scoped review API and recoverable archive transitions."""
from datetime import datetime, timezone
from hashlib import sha256
import re
from urllib.parse import quote

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
import httpx
from pydantic import ValidationError
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser

from ..core_files import FileArchiveError, digest
from ..core_service_files import FILE_RETENTION_EXPIRED_CODE
from ..runtime_base import ReviewRuntime
from ..workspace_store import RETENTION_STATE_DETAIL_PRUNED, default_summary_projection
from .audit_bundle import build_bundle
from .domain import (
    APPLICATION_ID, BIORE_BRAND_ID, EXECUTION_CONTRACT, SCOPE, STANDARD_LIMIT,
    Acknowledgement, Capture, CollectionState, Mapping,
)
from .engine import evaluate
from .workbooks import freeze_plan, inspect_workbook

PREFIX = "/api/p4/v1/biore/reviews"
KEY = r"^[A-Za-z0-9_-]{1,128}$"
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


class _ReviewRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def handle(request):
            try:
                response = await handler(request)
            except HTTPException as exc:
                response = JSONResponse({"detail": exc.detail}, status_code=exc.status_code, headers=exc.headers)
            except (ValidationError, RequestValidationError) as exc:
                error = exc.errors()[0]
                message = str(error.get("ctx", {}).get("error", "")) if error["type"] == "value_error" else ""
                if not message:
                    field = ".".join(map(str, error["loc"]))
                    message = f"请核对 {field} 字段及请求格式，结果不明请保留原单"
                response = JSONResponse({"detail": message}, status_code=422)
            except (FileArchiveError, httpx.HTTPError, FileNotFoundError) as exc:
                code = exc.response.status_code if isinstance(exc, httpx.HTTPStatusError) else None
                if str(exc) == FILE_RETENTION_EXPIRED_CODE or code == 410:
                    status, detail = 410, FILE_RETENTION_EXPIRED_CODE
                elif code == 413:
                    status, detail = 413, "归档文件超过 Core 上限，请保留原单并联系管理员核对文件限制"
                else:
                    status, detail = 503, "ARCHIVE_UNCONFIRMED：请保留原单并按原幂等键查询，不要另建任务"
                response = JSONResponse({"detail": detail}, status_code=status)
            response.headers["Cache-Control"] = "no-store"
            return response
        return handle


async def _upload(request: Request):
    async def bounded():
        total = 0
        async for chunk in request.stream():
            total += len(chunk)
            if total > STANDARD_LIMIT + 1024**2:
                raise HTTPException(413, "请上传不超过 20 MiB 的工作簿")
            yield chunk

    if request.headers.get("content-type", "").split(";")[0].lower() != "multipart/form-data":
        raise HTTPException(422, "请以表单上传机制表")
    parser = MultiPartParser(request.headers, bounded(), max_files=1, max_fields=1)
    parser.spool_max_size = STANDARD_LIMIT + 1024**2
    try:
        form = await parser.parse()
    except (MultiPartException, ValueError) as exc:
        raise HTTPException(422, "请上传一份机制表并核对表单") from exc
    try:
        file = form.get("file")
        if (not isinstance(file, UploadFile) or len(form) != len(form.multi_items()) or len(file.filename or "") > 255
                or not re.fullmatch(r'[^/\\:*?"<>|\x00-\x1f]+\.xlsx', file.filename or "", re.I)):
            raise HTTPException(422, "请上传文件名有效的 .xlsx 机制表")
        if file.size > STANDARD_LIMIT:
            raise HTTPException(413, "请上传不超过 20 MiB 的工作簿")
        yield form
    finally:
        await form.close()


def _pruned(task):
    return task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED


def _summary(task):
    fields = ("execution_contract", "fingerprint", "summary", "failure_reason", "acknowledged_count",
              "retention_state", "detail_pruned_at", "retention_days", "item_count")
    return {**default_summary_projection(task), **{k: task[k] for k in fields if k in task}}


def _public(task):
    public = _summary(task)
    public.pop("fingerprint", None)
    if not _pruned(task):
        fields = ("plan", "results", "acknowledgements", "received_at", "capture_sha256")
        public.update({k: task[k] for k in fields if k in task})
        public["original_ready"] = bool(task.get("original_file", {}).get("file_id"))
    return public


def _owned(task, owner):
    if task.get("employee_id") != owner or (task.get("brand_id"), task.get("application_id")) != SCOPE:
        raise HTTPException(404, "TASK_NOT_FOUND")
    return task


def _writable(task):
    if _pruned(task):
        raise HTTPException(409, "TASK_WORKSPACE_RETENTION_PRUNED")
    if task.get("execution_contract") != EXECUTION_CONTRACT:
        raise HTTPException(409, "任务版本不匹配，请查看原单")


def _advance(task, update):
    phase, state = update.phase, task["state"]
    if phase == "CANCELLED" and state != "PREPARED":
        raise HTTPException(409, "COLLECTION_ALREADY_STARTED")
    if task.get("capture_sha256") or state not in ("PREPARED", "COLLECTING"):
        raise HTTPException(409, "采集结果已提交或任务已结束，请查看原单")
    if not task["original_file"].get("file_id"):
        raise HTTPException(409, "原表归档尚未确认，请按原幂等键恢复")
    if phase == "FAILED":
        if state != "COLLECTING":
            raise HTTPException(409, "采集尚未开始，请核对任务")
        task["failure_reason"] = update.reason
    task.update(state=phase, retention_lifecycle="COMMITTED" if phase == "COLLECTING" else "TERMINAL")


def _acknowledge(task, update):
    if task["state"] != "COMPLETED":
        raise HTTPException(409, "请在核验完成后确认悉知")
    issues = {r["result_id"] for r in task["results"] if r["status"] in ("UNKNOWN", "FAIL")}
    if not update.confirm_all and update.result_id not in issues:
        raise HTTPException(422, "请选择本轮待悉知的核验项")
    targets = issues if update.confirm_all else {update.result_id}
    history = task["acknowledgements"]
    done = {key for event in history for key in event["result_ids"]}
    if targets - done:
        task["acknowledgements"] = [*history, {
            "result_ids": sorted(targets - done), "employee_id": task["employee_id"],
            "acknowledged_at": datetime.now(timezone.utc).isoformat(), "confirm_all": update.confirm_all,
        }]
        task["acknowledged_count"] = len(done | targets)


def _archive(files, task, item, content):
    # Only the same operation and identical bytes may resume an uncertain upload.
    receipt = files.recover_receipt(task, item)
    file_id = receipt or files.upload_archived(task, item, content)
    if not file_id:
        raise FileArchiveError("FILE_RECEIPT_UNCOMMITTED")
    return {**item, "file_id": file_id}


def _download(files, request, task, key):
    if _pruned(task):
        raise HTTPException(410, FILE_RETENTION_EXPIRED_CODE)
    item = task.get(key)
    if not item or not item.get("file_id"):
        raise HTTPException(404, "文件尚未归档，请查看原单进度")
    if hasattr(files, "download_archived"):
        data = files.download_archived(request, task, item, original=key == "original_file")
    else:
        data = files.download_original(task, operation_id=item["operation_id"],
                                       expected_size=item["size"], expected_sha256=item["sha256"])
    if len(data) != item["size"] or sha256(data).hexdigest() != item["sha256"]:
        raise FileArchiveError("FILE_DOWNLOAD_INTEGRITY_MISMATCH")
    name = quote(item["name"], safe="")
    return Response(data, media_type=item["mime"], headers={"Content-Disposition": f"attachment; filename*=UTF-8''{name}"})


class BioreReviewModule:
    name = "biore-review"

    def __init__(self, *, bind_original=None):
        self.bind_original = bind_original

    def build_router(self, runtime: ReviewRuntime):
        router = APIRouter(prefix=PREFIX, route_class=_ReviewRoute)
        store, files = runtime.store, runtime.files

        def authorize(*actions):
            def employee(request: Request):
                return runtime.authorize(request, brand_id=BIORE_BRAND_ID, application_id=APPLICATION_ID,
                                         actions=actions)
            return Depends(employee)

        def get(task_id, owner):
            if not re.fullmatch(KEY, task_id):
                raise HTTPException(404, "TASK_NOT_FOUND")
            return _owned(store.get(task_id, scope=SCOPE), owner)

        def mutate(task_id, owner, change):
            if not re.fullmatch(KEY, task_id):
                raise HTTPException(404, "TASK_NOT_FOUND")

            def transition(task):
                _writable(_owned(task, owner))
                change(task)
            return _owned(store.mutate(task_id, scope=SCOPE, transition=transition, projector=_summary), owner)

        @router.post("/inspection")
        def inspect(owner=authorize("view"), form=Depends(_upload)):
            return inspect_workbook(form["file"].file.read())

        @router.post("/preparations")
        def prepare(request: Request, key: str = Header(alias="Idempotency-Key", pattern=KEY),
                    owner=authorize("execute", "file.upload"), form=Depends(_upload)):
            mapping = Mapping.model_validate_json(form.get("mapping", ""))
            file = form["file"]
            data = file.file.read()
            plan = freeze_plan(data, mapping)
            original = {"name": file.filename, "size": len(data), "mime": XLSX,
                        "role": "frozen_plan_source", "sha256": sha256(data).hexdigest()}
            fingerprint = digest([original, plan["mapping"]])
            fields = {
                "execution_contract": EXECUTION_CONTRACT, "tool": "biore", "operation": "review",
                "state": "PREPARED", "retention_lifecycle": "DRAFT", "fingerprint": fingerprint,
                "idempotency_key": key, "original_file": original, "plan": plan,
                "item_count": len({e["item_id"] for e in plan["entries"]}),
            }
            task = _owned(store.create(scope=SCOPE, owner=owner, idempotency_key=key,
                                       fields=fields, projector=_summary), owner)
            if task.get("fingerprint") != fingerprint:
                raise HTTPException(409, "IDEMPOTENCY_CONFLICT")
            if _pruned(task) or task["state"] != "PREPARED" or task["original_file"].get("file_id"):
                return _public(task)
            _writable(task)
            if self.bind_original:
                self.bind_original(request, task)
            item = _archive(files, task, {**original, "operation_id": task["task_id"] + "-original"}, data)

            def attach(current):
                if current["fingerprint"] != fingerprint:
                    raise HTTPException(409, "IDEMPOTENCY_CONFLICT")
                if not current["original_file"].get("file_id"):
                    current["original_file"] = item

            return _public(mutate(task["task_id"], owner, attach))

        @router.get("/preparations")
        def lookup(idempotency_key: str = Query(pattern=KEY), owner=authorize("view")):
            page = store.list(scope=SCOPE, owner=owner, idempotency_key=idempotency_key)
            if not page["items"]:
                return {"status": "NOT_FOUND"}
            task = get(page["items"][0]["task_id"], owner)
            return {"status": "FOUND", "task": _public(task)}

        @router.get("/tasks")
        def tasks(cursor: str = "0", owner=authorize("view")):
            page = store.list(scope=SCOPE, owner=owner, cursor=cursor)
            items = []
            for row in page["items"]:
                summary = _summary(_owned(row, owner))
                summary.pop("fingerprint", None)
                items.append(summary)
            return {"items": items, "next_cursor": page.get("next_cursor")}

        @router.get("/tasks/{task_id}")
        def detail(task_id: str, owner=authorize("view")):
            return _public(get(task_id, owner))

        @router.post("/tasks/{task_id}/collection-state")
        def collection(task_id: str, update: CollectionState, owner=authorize("execute")):
            return _public(mutate(task_id, owner, lambda task: _advance(task, update)))

        @router.post("/tasks/{task_id}/capture")
        def capture(task_id: str, body: dict, owner=authorize("execute", "file.upload")):
            task = get(task_id, owner)
            _writable(task)
            packet = Capture.model_validate(body)
            fingerprint = digest(body)
            if task.get("capture_sha256") and task["capture_sha256"] != fingerprint:
                raise HTTPException(409, "CAPTURE_CONFLICT")
            if task["state"] == "COMPLETED":
                return _public(task)
            if task["state"] != "COLLECTING":
                raise HTTPException(409, "请先在原单开始采集")
            received = (datetime.fromisoformat(task["received_at"]) if task.get("received_at")
                        else datetime.now(timezone.utc))
            results, summary = evaluate(task["plan"], packet, received)

            def reserve(current):
                if current["state"] != "COLLECTING" or current["revision"] != task["revision"]:
                    raise HTTPException(409, "REVISION_CONFLICT")
                current.update(capture_sha256=fingerprint, received_at=received.isoformat())

            if not task.get("capture_sha256"):
                task = mutate(task_id, owner, reserve)
            bundle = build_bundle(task, body, results, summary)
            item = _archive(files, task, {
                "operation_id": task_id + "-result", "role": "audit_package", "name": "biore-audit.zip",
                "mime": "application/zip", "size": len(bundle), "sha256": sha256(bundle).hexdigest(),
            }, bundle)

            def complete(current):
                if current.get("capture_sha256") != fingerprint:
                    raise HTTPException(409, "CAPTURE_CONFLICT")
                if current["state"] == "COMPLETED":
                    return
                if current["state"] != "COLLECTING":
                    raise HTTPException(409, "REVISION_CONFLICT")
                current.update(state="COMPLETED", retention_lifecycle="TERMINAL", results=results,
                               summary=summary, audit_file=item, acknowledgements=[], acknowledged_count=0)

            return _public(mutate(task_id, owner, complete))

        @router.post("/tasks/{task_id}/acknowledgements")
        def acknowledge(task_id: str, update: Acknowledgement, owner=authorize("execute")):
            return _public(mutate(task_id, owner, lambda task: _acknowledge(task, update)))

        @router.get("/tasks/{task_id}/original")
        def original(request: Request, task_id: str, owner=authorize("view", "file.download")):
            return _download(files, request, get(task_id, owner), "original_file")

        @router.get("/tasks/{task_id}/audit-bundle")
        def audit(request: Request, task_id: str, owner=authorize("view", "file.download")):
            return _download(files, request, get(task_id, owner), "audit_file")

        return router
