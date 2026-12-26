"""Tory Burch single-week workspaces and immutable Core archives."""
from datetime import datetime
from hashlib import sha256
import re
from urllib.parse import quote

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.routing import APIRoute
import httpx

from ..core_files import FileArchiveError
from ..core_service_files import FILE_RETENTION_EXPIRED_CODE
from ..runtime_base import ReviewRuntime
from ..workspace_store import RETENTION_STATE_DETAIL_PRUNED, default_summary_projection
from .engine import HEADERS, DEFAULT_RULES, build_workbook
from .inputs import LIMIT, SHANGHAI, json_body, read_details, sources, week

APPLICATION_ID = "p1-tb-channel-weekly"
CONTRACT = "tory-burch-weekly-v2"
PREFIX = "/api/p1/v1/tory-burch/weekly"
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
WRITE = ("execute", "file.upload")


class WeeklyRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def checked(request):
            try:
                response = await handler(request)
            except (FileArchiveError, httpx.HTTPError) as exc:
                if str(exc) == FILE_RETENTION_EXPIRED_CODE:
                    raise HTTPException(410, FILE_RETENTION_EXPIRED_CODE) from exc
                raise HTTPException(503, "WEEKLY_ARCHIVE_UNCONFIRMED") from exc
            response.headers["Cache-Control"] = "no-store"
            return response

        return checked


def summary(task):
    result = default_summary_projection(task)
    for key in ("execution_contract", "week_start", "week_end", "counts", "retention_state", "detail_pruned_at"):
        if key in task:
            result[key] = task[key]
    return result


def public(task):
    result = summary(task)
    if task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
        return result
    items = task.get("items", {})
    if task["state"] == "COMPLETED":
        result["files"] = {kind: {k: items[kind][k] for k in ("name", "size", "sha256")}
                           for kind in HEADERS if kind in items}
    elif items:
        result["in_progress"] = True
        result["can_resume"] = all(items["input-" + kind].get("attempted") for kind in HEADERS)
    return result


def artifact(task, slot, ext, raw):
    if not 0 < len(raw) <= LIMIT:
        raise HTTPException(413, "WEEKLY_FILE_TOO_LARGE")
    return {"operation_id": task["task_id"] + "-" + slot,
            "name": f"TB-{task['week_start']}-{slot}.{ext}",
            "role": "original" if slot.startswith("input-") else "result",
            "size": len(raw), "sha256": sha256(raw).hexdigest()}


def prepare(task, inputs):
    stamp = datetime.fromisoformat(task["created_at"]).astimezone(SHANGHAI)
    counts, data, items = {}, {}, {}
    for kind, (ext, raw) in inputs.items():
        rows = read_details(task, kind, ext, raw)
        counts[kind] = len(rows)
        slot = "input-" + kind
        items[slot] = artifact(task, slot, ext, raw)
        data[slot] = raw
        data[kind] = build_workbook(kind, rows, DEFAULT_RULES, stamp)
    for kind in HEADERS:
        items[kind] = artifact(task, kind, "xlsx", data[kind])
    return counts, data, items


def restore_inputs(files, task):
    result = {}
    for kind in HEADERS:
        item = task.get("items", {}).get("input-" + kind)
        if not item or not item.get("attempted") or not files.recover_receipt(task, item):
            raise HTTPException(409, "WEEKLY_ARCHIVE_UNCONFIRMED")
        raw = files.download_original(task, operation_id=item["operation_id"],
                                      expected_size=item["size"], expected_sha256=item["sha256"])
        result[kind] = (item["name"].rsplit(".", 1)[1], raw)
    return result


def publish(store, files, scope, owner, task, prepared):
    counts, data, items = prepared

    def mutate(change):
        def transition(current):
            if current["employee_id"] != owner:
                raise HTTPException(404, "TASK_NOT_FOUND")
            change(current)
        return store.mutate(task["task_id"], scope=scope, transition=transition, projector=summary)

    def reserve(current):
        existing = current.setdefault("items", items)
        if any(any(existing[slot].get(k) != value for k, value in item.items())
               for slot, item in items.items()):
            raise HTTPException(409, "WEEKLY_INPUT_CHANGED")
        current["counts"] = counts
        if current["state"] == "PREPARED":
            current["retention_lifecycle"] = "COMMITTED"

    current = mutate(reserve)
    # Claim each operation before I/O. A lost response only allows receipt lookup,
    # never a second PUT. The workspace revision also fences competing workers.
    for slot in items:
        item = current["items"][slot]
        if item.get("file_id"):
            continue
        if item.get("attempted"):
            file_id = files.recover_receipt(current, item)
        else:
            def claim(row):
                target = row["items"][slot]
                if target.get("attempted"):
                    raise HTTPException(409, "WEEKLY_ARCHIVE_UNCONFIRMED")
                target["attempted"] = True

            current = mutate(claim)
            file_id = files.upload_archived(current, item, data[slot])
        if not file_id:
            raise HTTPException(409, "WEEKLY_ARCHIVE_UNCONFIRMED")

        def confirm(row):
            target = row["items"][slot]
            if target.setdefault("file_id", file_id) != file_id:
                raise HTTPException(409, "WEEKLY_ARCHIVE_UNCONFIRMED")
            if all(entry.get("file_id") for entry in row["items"].values()):
                row["state"] = "COMPLETED"
                row["retention_lifecycle"] = "TERMINAL"

        current = mutate(confirm)
    return public(current)


class ToryBurchWeeklyModule:
    name = "tory-burch-weekly"

    def __init__(self, brand_id):
        self.brand_id = brand_id

    def build_router(self, runtime: ReviewRuntime):
        router = APIRouter(prefix=PREFIX, route_class=WeeklyRoute)
        scope = self.brand_id, APPLICATION_ID
        store, files = runtime.store, runtime.files

        def authorize(request, actions=("view",)):
            return runtime.authorize(request, brand_id=self.brand_id, application_id=APPLICATION_ID,
                                     actions=actions, module_id="P1")

        def owned(row, owner):
            if (row.get("employee_id") != owner or (row.get("brand_id"), row.get("application_id")) != scope
                    or row.get("execution_contract") != CONTRACT):
                raise HTTPException(404, "TASK_NOT_FOUND")
            return row

        def read(task_id, owner):
            return owned(store.get(task_id, scope=scope), owner)

        @router.get("/config")
        def config(request: Request):
            authorize(request)
            return {"brand_id": self.brand_id, "application_id": APPLICATION_ID, "execution_contract": CONTRACT}

        @router.post("/tasks")
        async def create(request: Request):
            owner = await run_in_threadpool(authorize, request, WRITE)
            keys = request.headers.getlist("idempotency-key")
            if len(keys) != 1 or not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", keys[0]):
                raise HTTPException(422, "IDEMPOTENCY_KEY_REQUIRED")
            try:
                dates = week(await json_body(request))
            except (ValueError, TypeError):
                raise HTTPException(422, "INVALID_WEEK") from None
            task = await run_in_threadpool(store.create, scope=scope, owner=owner, idempotency_key=keys[0],
                                            fields={**dates, "state": "PREPARED", "execution_contract": CONTRACT},
                                            projector=summary)
            return public(owned(task, owner))

        @router.get("/tasks")
        def history(request: Request, cursor: str = "0", idempotency_key: str | None = None):
            owner = authorize(request)
            page = store.list(scope=scope, owner=owner, cursor=cursor, idempotency_key=idempotency_key)
            return {"items": [summary(owned(row, owner)) for row in page["items"]],
                    "next_cursor": page.get("next_cursor")}

        @router.get("/tasks/{task_id}")
        def detail(request: Request, task_id: str):
            return public(read(task_id, authorize(request)))

        @router.post("/tasks/{task_id}/submit")
        async def submit(request: Request, task_id: str):
            owner = await run_in_threadpool(authorize, request, WRITE)
            task = await run_in_threadpool(read, task_id, owner)
            if task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
                raise HTTPException(410, FILE_RETENTION_EXPIRED_CODE)
            if task["state"] != "PREPARED":
                raise HTTPException(409, "WEEKLY_ALREADY_SUBMITTED")
            try:
                inputs = await sources(request)
                if inputs is None:
                    inputs = await run_in_threadpool(restore_inputs, files, task)
                prepared = await run_in_threadpool(prepare, task, inputs)
            except (ValueError, ArithmeticError, TypeError, RecursionError):
                raise HTTPException(422, "INVALID_WEEKLY_DETAILS") from None
            return await run_in_threadpool(publish, store, files, scope, owner, task, prepared)

        @router.get("/tasks/{task_id}/files/{slot}")
        def download(request: Request, task_id: str, slot: str):
            task = read(task_id, authorize(request, ("view", "file.download")))
            if task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
                raise HTTPException(410, FILE_RETENTION_EXPIRED_CODE)
            if slot not in HEADERS or task["state"] != "COMPLETED":
                raise HTTPException(404, "FILE_NOT_FOUND")
            item = task["items"][slot]
            data = files.download_archived(request, task, item)
            if len(data) != item["size"] or sha256(data).hexdigest() != item["sha256"]:
                raise FileArchiveError("FILE_DOWNLOAD_INTEGRITY_MISMATCH")
            return Response(data, media_type=XLSX, headers={
                "Content-Disposition": "attachment; filename*=UTF-8''" + quote(item["name"], safe=""),
                "X-File-SHA256": item["sha256"],
            })

        return router
