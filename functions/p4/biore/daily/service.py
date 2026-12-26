"""Employee-owned P1 daily reports. No task or file writes during preview."""
from hashlib import sha256
import re

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser

from ...core_files import canonical, digest
from ...runtime_base import ReviewRuntime
from ...workspace_store import RETENTION_STATE_DETAIL_PRUNED, default_summary_projection
from ..domain import BIORE_BRAND_ID, STANDARD_LIMIT
from ..service import KEY, XLSX, _ReviewRoute, _archive, _download
from .engine import calculate, workbook
from .inputs import read_inputs

BIORE_DAILY_APPLICATION_ID = "p1-biore-daily"
SCOPE = (BIORE_BRAND_ID, BIORE_DAILY_APPLICATION_ID)
PREFIX = "/api/p1/v1/biore/daily"
MAX_FILES = 5  # Store, product, child orders, parent orders and SKU template.


async def _uploads(request: Request):
    limit = STANDARD_LIMIT * MAX_FILES + 1024**2

    async def bounded():
        total = 0
        async for chunk in request.stream():
            total += len(chunk)
            if total > limit:
                raise HTTPException(413, "请精简原表，每份文件不得超过 20 MiB")
            yield chunk

    if request.headers.get("content-type", "").split(";")[0].lower() != "multipart/form-data":
        raise HTTPException(422, "请以表单上传日报原表")
    parser = MultiPartParser(request.headers, bounded(), max_files=MAX_FILES, max_fields=1)
    parser.spool_max_size = limit
    try:
        form = await parser.parse()
    except (MultiPartException, ValueError) as exc:
        raise HTTPException(422, "请核对报告日期，最多上传五份 .xlsx 原表") from exc
    try:
        report_date = form.get("report_date")
        if not isinstance(report_date, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", report_date):
            raise HTTPException(422, "请选择报告日期")
        uploads = []
        for key, file in form.multi_items():
            if key == "report_date" and isinstance(file, str):
                continue
            if (key not in ("file", "files") or not isinstance(file, UploadFile) or not file.size
                    or not re.fullmatch(r'[^/\\:*?"<>|\x00-\x1f]{1,250}\.xlsx', file.filename or "", re.I)):
                raise HTTPException(422, "请上传文件名有效的非空 .xlsx 日表")
            if file.size > STANDARD_LIMIT:
                raise HTTPException(413, "每份日表不得超过 20 MiB")
            uploads.append((file.filename, file.file.read()))
        if not uploads or len({name.casefold() for name, _ in uploads}) != len(uploads):
            raise HTTPException(422, "请选择日表，文件名不能重复")
    finally:
        await form.close()
    uploads.sort()
    originals = [_item(name, content, "original") for name, content in uploads]
    if len({item["sha256"] for item in originals}) != len(originals):
        raise HTTPException(422, "所选文件内容重复，请移除重复日表")
    return report_date, uploads, originals, digest([report_date, originals])


def _summary(task):
    fields = ("report_date", "summary", "fingerprint", "retention_state", "detail_pruned_at", "retention_days")
    return {**default_summary_projection(task), **{k: task[k] for k in fields if k in task}}


def _public(task, *, detail=True):
    result = _summary(task)
    result.pop("fingerprint", None)
    if detail and task.get("retention_state") != RETENTION_STATE_DETAIL_PRUNED:
        if task["state"] == "COMPLETED":
            result["files"] = task["files"]
        else:
            result["idempotency_key"] = task["idempotency_key"]
            result["fingerprint"] = task["fingerprint"]
            result["originals"] = task["originals"]
    return result


def _owned(task, owner):
    if task.get("employee_id") != owner or (task.get("brand_id"), task.get("application_id")) != SCOPE:
        raise HTTPException(404, "TASK_NOT_FOUND")
    return task


def _item(name, data, kind):
    return {"name": name, "size": len(data), "sha256": sha256(data).hexdigest(), "kind": kind,
            "mime": XLSX if name.endswith(".xlsx") or kind == "original" else "application/json",
            "role": "original" if kind == "original" else "result"}


class BioreDailyModule:
    name = "biore-daily"

    def __init__(self, archive=None):
        self.archive = archive

    def build_router(self, runtime: ReviewRuntime):
        router = APIRouter(prefix=PREFIX, route_class=_ReviewRoute)
        store, files = runtime.store, runtime.files

        def authorize(*actions):
            def employee(request: Request):
                return runtime.authorize(request, module_id="P1", brand_id=BIORE_BRAND_ID,
                                         application_id=BIORE_DAILY_APPLICATION_ID, actions=actions)
            return Depends(employee)

        def get(task_id, owner):
            if not re.fullmatch(KEY, task_id):
                raise HTTPException(404, "TASK_NOT_FOUND")
            try:
                return _owned(store.get(task_id, scope=SCOPE), owner)
            except KeyError as exc:
                raise HTTPException(404, "TASK_NOT_FOUND") from exc

        def list_owned(owner, cursor="0", key=None):
            page = store.list(scope=SCOPE, owner=owner, cursor=cursor, idempotency_key=key)
            rows = [_owned(row, owner) for row in page["items"]
                    if key is None or row.get("idempotency_key", key) == key]
            return rows, page.get("next_cursor")

        @router.post("/preview")
        def preview(owner=authorize("view"), submission=Depends(_uploads)):
            report_date, uploads, _, fingerprint = submission
            data = read_inputs(report_date, uploads)
            summary, _, _, issues = calculate(data)
            return {"report_date": data.report_date.isoformat(), "sources": data.sources,
                    "fingerprint": fingerprint,
                    "summary": summary, "exceptions": issues[:10]}

        @router.post("/runs")
        def run(key: str = Header(alias="Idempotency-Key", pattern=KEY),
                owner=authorize("execute", "file.upload"), submission=Depends(_uploads)):
            report_date, uploads, originals, fingerprint = submission
            # Check the durable key before interpreting the workbook again. Core's
            # atomic create still arbitrates concurrent first submissions.
            rows, _ = list_owned(owner, key=key)
            if len(rows) > 1:
                raise HTTPException(409, "IDEMPOTENCY_CONFLICT")
            if rows:
                task = get(rows[0]["task_id"], owner)
            else:
                data = read_inputs(report_date, uploads)
                fields = {"tool": "biore", "operation": "daily", "state": "PROCESSING", "report_date": report_date,
                          "retention_lifecycle": "COMMITTED", "originals": originals,
                          "idempotency_key": key, "fingerprint": fingerprint}
                task = _owned(store.create(scope=SCOPE, owner=owner, idempotency_key=key,
                                           fields=fields, projector=_summary), owner)
            if task.get("fingerprint") != fingerprint:
                raise HTTPException(409, "IDEMPOTENCY_CONFLICT")
            if task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED or task["state"] == "COMPLETED":
                return _public(task)
            if task["state"] != "PROCESSING":
                raise HTTPException(409, "请联系管理员核对原单状态")
            if rows:
                data = read_inputs(report_date, uploads)
            task_id = task["task_id"]

            def archive(item, content, suffix):
                return _archive(self.archive or files, task, {**item, "operation_id": f"{task_id}-{suffix}"}, content)

            archived = [archive(item, content, f"input-{i}") for i, (item, (_, content))
                        in enumerate(zip(originals, uploads, strict=True))]
            summary, totals, skus, issues = calculate(data)
            report = workbook(data, totals, skus)
            for kind, name, content in (
                ("report", f"碧柔日报-{report_date}.xlsx", report),
                ("exceptions", f"异常清单-{report_date}.json", canonical(issues)),
            ):
                archived.append(archive(_item(name, content, kind), content, kind))
            record = canonical({"task_id": task_id, "employee_id": owner, "report_date": report_date,
                                "created_at": task.get("created_at"), "sources": data.sources,
                                "summary": summary, "files": archived})
            archived.append(archive(_item(f"制作记录-{report_date}.json", record, "record"), record, "record"))

            def complete(current):
                _owned(current, owner)
                if current.get("fingerprint") != fingerprint:
                    raise HTTPException(409, "IDEMPOTENCY_CONFLICT")
                if current["state"] == "COMPLETED":
                    return
                if current["state"] != "PROCESSING" or current.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
                    raise HTTPException(409, "请核对原单状态")
                current.update(state="COMPLETED", retention_lifecycle="TERMINAL", files=archived, summary=summary)

            updated = store.mutate(task_id, scope=SCOPE, transition=complete, projector=_summary)
            return _public(_owned(updated, owner))

        @router.get("/runs")
        def runs(cursor: str = Query("0", pattern=r"^[0-9]{1,20}$"),
                 idempotency_key: str | None = Query(None, pattern=KEY), owner=authorize("view")):
            rows, next_cursor = list_owned(owner, cursor, idempotency_key)
            return {"items": [_public(row, detail=False) for row in rows], "next_cursor": next_cursor}

        @router.get("/runs/{task_id}")
        def detail(task_id: str, owner=authorize("view")):
            return _public(get(task_id, owner))

        @router.get("/runs/{task_id}/result")
        def result(request: Request, task_id: str, owner=authorize("view", "file.download")):
            task = get(task_id, owner)
            report = next((f for f in task.get("files", []) if f["kind"] == "report"), None)
            return _download(files, request, {**task, "report": report}, "report")

        return router
