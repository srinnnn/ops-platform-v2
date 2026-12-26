"""AAPE browser review endpoints and Core-backed transitions."""

from datetime import datetime
from hashlib import sha256
from urllib.parse import quote

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
import httpx
from pydantic import ValidationError
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser

from ..core_files import FileArchiveError, canonical, digest
from ..core_service_files import FILE_RETENTION_EXPIRED_CODE
from ..runtime_base import ReviewRuntime
from ..workspace_store import RETENTION_STATE_DETAIL_PRUNED, default_summary_projection
from .domain import (
    AapeServiceSettings, CAPTURE_LIMIT, EXECUTION_CONTRACT,
    STANDARD_LIMIT, AapeReviewError, CaptureMetadata, ExportStateUpdate,
    InventorySnapshotInput, PriceMapping,
)
from .engine import check_capture, run_price_verification
from .workbooks import check_filename, inspect_workbook, validate_workbook_mapping


PREFIX = "/api/p4/v1/aape/price-verifications"
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
KEY_PATTERN = r"^[A-Za-z0-9_-]{1,128}$"
EXPORTING = ("EXPORT_SUBMITTING", "EXPORT_SUBMITTED")


def _multipart(limit):
    async def parse(request: Request):
        async def bounded():
            size = 0
            async for chunk in request.stream():
                size += len(chunk)
                if size > limit + 1024 ** 2:
                    raise HTTPException(413, "AAPE_UPLOAD_TOO_LARGE")
                yield chunk

        if request.headers.get("content-type", "").split(";")[0].lower() != "multipart/form-data":
            raise HTTPException(422, "AAPE_MULTIPART_REQUIRED")
        parser = MultiPartParser(request.headers, bounded(), max_files=1, max_fields=4)
        # The default spool threshold would write large inspection uploads to disk.
        parser.spool_max_size = limit + 1024 ** 2
        try:
            form = await parser.parse()
        except (MultiPartException, ValueError) as exc:
            raise HTTPException(422, "AAPE_INVALID_REQUEST") from exc
        try:
            file = form.get("file")
            if not isinstance(file, UploadFile) or len(form) != len(form.multi_items()):
                raise HTTPException(422, "AAPE_INVALID_REQUEST")
            if file.size > limit:
                raise HTTPException(413, "AAPE_UPLOAD_TOO_LARGE")
            yield form
        finally:
            await form.close()
    return Depends(parse)


class _ReviewRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def handle(request):
            try:
                response = await handler(request)
            except HTTPException as exc:
                response = JSONResponse({"detail": exc.detail}, status_code=exc.status_code, headers=exc.headers)
            except AapeReviewError as exc:
                response = JSONResponse({"detail": exc.code}, status_code=exc.status_code)
            except (RequestValidationError, ValidationError):
                response = JSONResponse({"detail": "AAPE_INVALID_REQUEST"}, status_code=422)
            except (FileArchiveError, FileNotFoundError, httpx.HTTPError) as exc:
                expired = str(exc) == FILE_RETENTION_EXPIRED_CODE
                if isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code == 410:
                    expired = True
                response = JSONResponse(
                    {"detail": FILE_RETENTION_EXPIRED_CODE if expired else "AAPE_ARCHIVE_UNCONFIRMED"},
                    status_code=410 if expired else 503,
                )
            response.headers["Cache-Control"] = "no-store"
            return response

        return handle


def _writable(task):
    if task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
        raise HTTPException(409, "TASK_WORKSPACE_RETENTION_PRUNED")
    if task.get("execution_contract") != EXECUTION_CONTRACT:
        raise HTTPException(409, "AAPE_TASK_READ_ONLY")


def _summary(task):
    summary = default_summary_projection(task)
    for key in ("store_name", "execution_contract", "standard_sha256", "capture_sha256", "result", "request_fingerprint"):
        if key in task:
            summary[key] = task[key]
    return summary


def _file(task, key):
    if task.get(key):
        return task[key]
    archive = task.get("file_archive") or task.get("_pilot_archive") or {}
    phases = ("inputs",) if key == "original_file" else ("outputs", "output")
    for phase in phases:
        entries = (archive.get(phase) or {}).get("files", [])
        if isinstance(entries, dict):
            entries = list(entries.values())
        if entries:
            return entries[0]
    return None


def _public(task):
    fields = (
        "task_id", "brand_id", "application_id", "shop_id", "employee_id", "store_name",
        "state", "execution_contract", "revision", "created_at", "updated_at", "parameters",
        "inventory", "export_task_id", "export_file_name", "export_created_at", "reason",
        "standard_sha256", "capture_sha256", "summary", "result", "review_result",
        "retention_state", "retention_days", "detail_pruned_at",
    )
    view = {k: task[k] for k in fields if k in task}
    if not view.get("result") and task.get("review_result"):
        view["result"] = task["review_result"]
    if task.get("retention_state") != RETENTION_STATE_DETAIL_PRUNED:
        for key in ("original_file", "result_file"):
            item = _file(task, key)
            if item and item.get("file_id"):
                view[key] = {k: item[k] for k in ("file_id", "name", "size", "sha256", "mime") if k in item}
        for key in ("differences_preview", "exceptions_preview"):
            if key in task:
                view[key] = task[key][:500]
    return view


def _original_item(task):
    return {**task["original_file"], "operation_id": task["task_id"] + "-original"}


def _inventory(task, snapshot, files):
    if task.get("inventory") == snapshot:
        return
    if task["state"] != "PREPARED":
        raise HTTPException(409, "AAPE_INVENTORY_CONFLICT")
    if not task["original_file"].get("file_id"):
        # A lost upload reply can leave a committed original without a workspace receipt.
        item = _original_item(task)
        receipt = files.recover_receipt(task, item)
        if not receipt:
            raise HTTPException(409, "AAPE_ORIGINAL_UNCONFIRMED")
        task["original_file"] = {**item, "file_id": receipt}
    task.update(inventory=snapshot, state="INVENTORY_READY")


def _export(task, update):
    state, phase = task["state"], update.phase
    if phase == "CANCELLED" and state in (*EXPORTING, "COMPLETED", "EXPORT_FAILED"):
        raise HTTPException(409, "EXPORT_ALREADY_SUBMITTED")
    if task["_pilot_archive"].get("pending_capture"):
        raise HTTPException(409, "AAPE_CAPTURE_PENDING")
    if phase == "EXPORT_SUBMITTING" and state in EXPORTING:
        raise HTTPException(409, "EXPORT_ALREADY_SUBMITTED")
    allowed = {
        "CANCELLED": ("PREPARED", "INVENTORY_READY"),
        "EXPORT_SUBMITTING": ("INVENTORY_READY",),
        "EXPORT_SUBMITTED": ("EXPORT_SUBMITTING",),
        "EXPORT_FAILED": EXPORTING,
    }
    fields = update.model_dump(exclude={"phase"}, exclude_none=True)
    if phase == state and all(task.get(k) == v for k, v in fields.items()):
        return
    if state not in allowed[phase]:
        raise HTTPException(409, "AAPE_EXPORT_STATE_CONFLICT")
    if phase == "EXPORT_SUBMITTED":
        inventory = task["inventory"]
        if (update.export_task_id in inventory["baseline_ids"]
                or datetime.fromisoformat(update.export_created_at)
                < datetime.fromisoformat(inventory["submitted_after"])):
            raise HTTPException(409, "AAPE_EXPORT_IDENTITY_CONFLICT")
    task.update(fields, state=phase, retention_lifecycle="COMMITTED" if phase in EXPORTING else "TERMINAL")


def _read(files, task, key, request):
    if task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
        raise HTTPException(410, FILE_RETENTION_EXPIRED_CODE)
    item = _file(task, key)
    if not item or not item.get("file_id"):
        raise HTTPException(404, "AAPE_FILE_NOT_FOUND")
    if request.method == "GET" and hasattr(files, "download_archived"):
        data = files.download_archived(request, task, item)
    else:
        data = files.download_original(task, operation_id=item["operation_id"],
                                       expected_size=item["size"], expected_sha256=item["sha256"])
    if len(data) != item["size"] or sha256(data).hexdigest() != item["sha256"]:
        raise FileArchiveError("FILE_DOWNLOAD_INTEGRITY_MISMATCH")
    return data


def _preview(records):
    # Bound even pathological cell lengths well below the Core workspace payload limit.
    size = 0
    for record in records[:500]:
        size += len(canonical(record))
        if size > 2 * 1024 ** 2:
            break
        yield record


class AapeReviewModule:
    name = "aape-price-review"

    def __init__(self, settings: AapeServiceSettings, *, bind_original=None):
        self.settings = settings
        self.bind_original = bind_original

    def build_router(self, runtime: ReviewRuntime):
        router = APIRouter(prefix=PREFIX, route_class=_ReviewRoute)
        store, files = runtime.store, runtime.files

        settings = self.settings
        scope = settings.scope
        identity = {"brand_id": settings.brand_id, "application_id": settings.application_id,
                    "shop_id": settings.shop_id}

        def check_scope(values):
            for key, expected in identity.items():
                if any(v != expected for v in values.getlist(key)):
                    raise HTTPException(404, "REVIEW_SCOPE_NOT_FOUND")

        def query_owner(*actions):
            def owner(request: Request):
                employee = runtime.authorize(request, brand_id=settings.brand_id,
                                             application_id=settings.application_id, actions=actions)
                check_scope(request.query_params)
                return employee
            return Depends(owner)

        def owned(task, owner):
            if any(task.get(k) != v for k, v in identity.items()):
                raise HTTPException(404, "REVIEW_SCOPE_NOT_FOUND")
            if task.get("employee_id") != owner:
                raise HTTPException(403, "PERMISSION_DENIED")
            return task

        def get(task_id, owner):
            return owned(store.get(task_id, scope=scope), owner)

        def mutate(task_id, owner, change):
            def transition(task):
                _writable(owned(task, owner))
                change(task)
            task = store.mutate(task_id, scope=scope, transition=transition, projector=_summary)
            return owned(task, owner)

        @router.get("/config")
        def config(owner=query_owner("view")):
            return {**settings.model_dump(), "execution_contract": EXECUTION_CONTRACT, "read_only": True}

        @router.post("/inspection")
        def inspect(owner=query_owner("view"), form=_multipart(STANDARD_LIMIT)):
            check_scope(form)
            file = form["file"]
            return inspect_workbook(file.file.read(), file.filename)

        @router.post("/preparations")
        def prepare(request: Request, owner=query_owner("execute", "file.upload"),
                    form=_multipart(STANDARD_LIMIT), key: str = Header(alias="Idempotency-Key", pattern=KEY_PATTERN)):
            check_scope(form)
            file = form["file"]
            check_filename(file.filename)
            content = file.file.read()
            try:
                confirmed = PriceMapping.model_validate_json(form.get("mapping", ""))
            except ValidationError as exc:
                raise HTTPException(422, "AAPE_INVALID_FIELD_MAPPING") from exc
            validate_workbook_mapping(content, confirmed)
            standard_sha256 = sha256(content).hexdigest()
            fields = {
                "execution_contract": EXECUTION_CONTRACT, "shop_id": settings.shop_id, "store_name": settings.store_name,
                "idempotency_key": key,
                "tool": "aape", "operation": "price_review", "state": "PREPARED", "retention_lifecycle": "DRAFT",
                "parameters": {"mapping": confirmed.model_dump(exclude_none=True)},
                "standard_sha256": standard_sha256,
                "original_file": {"name": file.filename, "mime": XLSX, "size": len(content),
                                  "sha256": standard_sha256, "role": "frozen_plan_source"},
            }
            fields["request_fingerprint"] = digest(fields)
            task = store.create(scope=scope, owner=owner, idempotency_key=key, fields=fields, projector=_summary)
            owned(task, owner)
            if task.get("request_fingerprint") != fields["request_fingerprint"]:
                raise HTTPException(409, "IDEMPOTENCY_CONFLICT")
            if task["state"] != "PREPARED" or task.get("original_file", {}).get("file_id"):
                return _public(task)
            _writable(task)
            if self.bind_original is not None:
                self.bind_original(request, task)
            item = _original_item(task)
            item = {**item, "file_id": files.upload_archived(task, item, content)}

            def attach(current):
                if current["state"] == "PREPARED" and not current["original_file"].get("file_id"):
                    current["original_file"] = item
            return _public(mutate(task["task_id"], owner, attach))

        def history(owner, cursor="0", key=None):
            page = store.list(scope=scope, owner=owner, cursor=cursor, idempotency_key=key)
            items = []
            for row in page["items"]:
                # Core lists projections. Older projections can omit identity and file fields.
                if key or not identity.keys() <= row.keys() or "employee_id" not in row:
                    row = store.get(row["task_id"], scope=scope)
                if row.get("employee_id") == owner and all(row.get(k) == v for k, v in identity.items()):
                    items.append(_public(row))
            return {"items": items, "next_cursor": page.get("next_cursor")}

        @router.get("/preparations")
        def lookup(idempotency_key: str = Query(pattern=KEY_PATTERN), owner=query_owner("view")):
            items = history(owner, key=idempotency_key)["items"]
            return {"status": "FOUND", "task": items[0]} if items else {"status": "NOT_FOUND"}

        @router.get("/tasks")
        def tasks(cursor: str = "0", owner=query_owner("view")):
            return history(owner, cursor)

        @router.get("/tasks/{task_id}")
        def detail(task_id: str, owner=query_owner("view")):
            return _public(get(task_id, owner))

        @router.post("/tasks/{task_id}/inventory")
        def inventory(task_id: str, snapshot: InventorySnapshotInput, owner=query_owner("execute")):
            return _public(mutate(task_id, owner, lambda t: _inventory(t, snapshot.model_dump(), files)))

        @router.post("/tasks/{task_id}/export-state")
        def export_state(task_id: str, update: ExportStateUpdate, owner=query_owner("execute")):
            return _public(mutate(task_id, owner, lambda t: _export(t, update)))

        @router.post("/tasks/{task_id}/capture")
        def capture(request: Request, task_id: str, owner=query_owner("execute", "file.upload"),
                    form=_multipart(CAPTURE_LIMIT)):
            task = get(task_id, owner)
            _writable(task)
            check_scope(form)
            data = form["file"].file.read()
            try:
                meta = CaptureMetadata.model_validate_json(form.get("metadata", ""))
            except ValidationError as exc:
                raise HTTPException(422, "AAPE_CAPTURE_INVALID") from exc
            if task["state"] not in (*EXPORTING, "COMPLETED"):
                raise HTTPException(409, "AAPE_EXPORT_STATE_CONFLICT")
            check_capture(task, data, meta)
            if task["state"] == "COMPLETED":
                if task["capture_sha256"] != meta.sha256:
                    raise HTTPException(409, "AAPE_CAPTURE_CONFLICT")
                return _public(task)
            pending = task["_pilot_archive"].get("pending_capture")
            if pending:
                if any(pending[k] != v for k, v in meta.model_dump(exclude={"downloaded_at"}).items()):
                    raise HTTPException(409, "AAPE_CAPTURE_CONFLICT")
                meta = CaptureMetadata(**pending)
            out = run_price_verification(
                task=task, standard_bytes=_read(files, task, "original_file", request),
                capture_bytes=data, metadata=meta,
            )

            def reserve(current):
                if current["revision"] != task["revision"]:
                    raise HTTPException(409, "REVISION_CONFLICT")
                current["_pilot_archive"] = {**current["_pilot_archive"], "pending_capture": meta.model_dump()}

            reserved = mutate(task_id, owner, reserve)
            item = {"operation_id": task_id + "-result", "role": "audit_package", "name": "aape-verification.zip",
                    "size": out["result"]["output_size"], "sha256": out["result"]["output_sha256"],
                    "mime": "application/zip"}
            item = {**item, "file_id": files.upload_archived(reserved, item, out["package_bytes"])}

            def complete(current):
                if current["state"] == "COMPLETED" and current["capture_sha256"] == meta.sha256:
                    return
                if current["_pilot_archive"].get("pending_capture") != meta.model_dump():
                    raise HTTPException(409, "AAPE_CAPTURE_CONFLICT")
                del current["_pilot_archive"]["pending_capture"]
                current.update(
                    result=out["result"], result_file=item, capture_sha256=meta.sha256,
                    differences_preview=list(_preview(out["differences_preview"])),
                    exceptions_preview=list(_preview(out["exceptions_preview"])),
                    export_task_id=meta.export_task_id, export_file_name=meta.file_name,
                    export_created_at=meta.created_at, state="COMPLETED", retention_lifecycle="TERMINAL",
                )
            return _public(mutate(task_id, owner, complete))

        def download(request, task_id, owner, key):
            task = get(task_id, owner)
            data = _read(files, task, key, request)
            name = quote(_file(task, key)["name"], safe="")
            return Response(data, media_type=XLSX if key == "original_file" else "application/zip",
                            headers={"Content-Disposition": f"attachment; filename*=UTF-8''{name}"})

        @router.get("/tasks/{task_id}/original")
        def original(request: Request, task_id: str, owner=query_owner("view", "file.download")):
            return download(request, task_id, owner, "original_file")

        @router.get("/tasks/{task_id}/report")
        def report(request: Request, task_id: str, owner=query_owner("view", "file.download")):
            return download(request, task_id, owner, "result_file")

        return router
