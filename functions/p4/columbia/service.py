"""Columbia review HTTP boundary, scoped to the authenticated employee."""

import json
import re
from urllib.parse import quote, urlsplit

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
import httpx
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser

from ..core_files import FileArchiveError, digest
from ..core_service_files import FILE_RETENTION_EXPIRED_CODE
from ..runtime_base import ReviewRuntime
from ..workspace_store import RETENTION_STATE_DETAIL_PRUNED
from . import engine
from .archive import TaskArchive, descriptor, owned, projection, public
from .domain import (
    APPLICATION_ID, COLLECTION, COLUMBIA_BRAND_ID, EXECUTION_CONTRACT, ROLES, SCOPE, SHOP_ID, STANDARD_LIMIT,
)
from .workbooks import workbook


class ReviewRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def handle(request):
            try:
                response = await handler(request)
            except HTTPException as exc:
                response = JSONResponse({"detail": exc.detail}, status_code=exc.status_code)
            except (FileArchiveError, httpx.HTTPError, FileNotFoundError) as exc:
                expired = str(exc) == FILE_RETENTION_EXPIRED_CODE or (
                    isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code == 410
                )
                if expired:
                    response = JSONResponse({"detail": FILE_RETENTION_EXPIRED_CODE}, status_code=410)
                else:
                    response = JSONResponse({"detail": "归档结果尚未确认，请保留原单并查询任务进度。"}, status_code=503)
            response.headers["Cache-Control"] = "no-store"
            return response

        return handle


def _key(value):
    if not value or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value):
        raise HTTPException(422, "IDEMPOTENCY_KEY_REQUIRED")
    return value


def _input(fn, *args):
    try:
        return fn(*args)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except (KeyError, TypeError, AttributeError, IndexError, OverflowError) as exc:
        raise HTTPException(422, "请检查所选工作表、列和采集记录格式") from exc


async def _form(request: Request):
    limit = 4 * STANDARD_LIMIT + 1024**2

    async def bounded():
        size = 0
        async for chunk in request.stream():
            size += len(chunk)
            if size > limit:
                raise HTTPException(413, "文件过大，请将每张原表控制在 10 MiB 以内")
            yield chunk

    if request.headers.get("content-type", "").split(";")[0].lower() != "multipart/form-data":
        raise HTTPException(422, "请上传原表")
    parser = MultiPartParser(request.headers, bounded(), max_files=4, max_fields=2)
    parser.spool_max_size = limit
    try:
        form = await parser.parse()
    except (MultiPartException, ValueError) as exc:
        raise HTTPException(422, "请检查文件和提交参数") from exc
    try:
        if len(form) != len(form.multi_items()):
            raise HTTPException(422, "请勿重复提交同一文件角色或参数")
        yield form
    finally:
        await form.close()


def _inputs(form, *, create):
    op = form.get("operation")
    if not isinstance(op, str) or op not in ROLES:
        raise HTTPException(422, "请选择支持的复核类型")
    try:
        params = json.loads(form.get("parameters", "{}"))
        if not isinstance(params, dict):
            raise ValueError
        digest(params)
    except (ValueError, TypeError, RecursionError) as exc:
        raise HTTPException(422, "请检查复核参数") from exc
    if create and params.get("confirmed") is not True:
        raise HTTPException(422, "请先人工确认原表及选择范围")
    roles = set(form) - {"operation", "parameters"}
    if "brand" not in roles or roles - ROLES[op] or (create and roles != ROLES[op]):
        raise HTTPException(422, "请核对原表角色，所需文件为 " + "、".join(sorted(ROLES[op])))
    books = {}
    for role in sorted(roles):
        f = form[role]
        if not isinstance(f, UploadFile):
            raise HTTPException(422, "请上传所选角色对应的工作簿")
        if f.size > STANDARD_LIMIT:
            raise HTTPException(413, "请将每张原表控制在 10 MiB 以内")
        books[role] = _input(workbook, f.filename, f.file.read())
    return op, books, params


def _transition(task, phase):
    state = task["state"]
    if phase == "CANCELLED" and (task.get("collection_started") or state in (
        "COLLECTING", "ARCHIVING_REPORT", "COMPLETED",
    )):
        raise HTTPException(409, "COLLECTION_ALREADY_STARTED")
    if task["operation"] not in COLLECTION or (state != phase and state not in ("PREPARED", "COLLECTING")):
        raise HTTPException(409, "INVALID_COLLECTION_STATE")
    if phase == "COLLECTING":
        task["collection_started"] = True
    task["state"] = phase


def _capture(data, task):
    records = data.get("records")
    if (data.get("collection_complete") is not True or not isinstance(records, list)
            or not records or not all(isinstance(row, dict) and row for row in records)):
        raise HTTPException(422, "请确认采集已完成且记录非空，再回传至原单")
    for row in records:
        if "url" in row:
            url = row["url"]
            if not isinstance(url, str):
                raise HTTPException(422, "请从微盟后台采集任务")
            source = _input(urlsplit, url)
            if source.scheme != "https" or source.netloc.lower() not in ("master.weimob.com", "master.weimob.com:443"):
                raise HTTPException(422, "请从微盟后台采集任务")
            # Query parameters and fragments are unnecessary for comparison.
            row["url"] = source._replace(query="", fragment="").geturl()
    params = task["parameters"]
    if task["operation"] == "coupon" and "selection" not in params:
        # A sheet-only submission may be completed on the same task after
        # explicit column confirmation. Never replace a frozen selection.
        if data.get("confirmed") is not True or not isinstance(data.get("selection"), dict):
            raise HTTPException(422, "请先预览并确认原表款号列，再将采集结果回传至原单")
        params = {**params, "selection": data["selection"]}
    return records, params, _input(digest, [params, records])


class ColumbiaReviewModule:
    name = "columbia"

    def __init__(self, *, bind_original=None):
        self.bind_original = bind_original

    def build_router(self, runtime: ReviewRuntime):
        router = APIRouter(prefix="/api/p4/v1/columbia/reviews", route_class=ReviewRoute)

        def access(*actions):
            def authorized(request: Request):
                owner = runtime.authorize(
                    request, brand_id=COLUMBIA_BRAND_ID, application_id=APPLICATION_ID, actions=actions,
                )
                return TaskArchive(runtime, owner)
            return Depends(authorized)

        @router.post("/preview")
        def preview(archive=access("view"), form=Depends(_form)):
            return _input(engine.preview, *_inputs(form, create=False))

        @router.post("/tasks")
        def create(request: Request, archive=access("execute", "file.upload"), form=Depends(_form)):
            keys = request.headers.getlist("idempotency-key")
            key = _key(keys[0] if len(keys) == 1 else None)
            op, books, params = _inputs(form, create=True)
            originals = {k: descriptor(v.name, v.getbuffer()) for k, v in books.items()}
            if len({i["sha256"] for i in originals.values()}) != len(books):
                raise HTTPException(422, "不同角色不能选择相同内容的文件")
            fields = {
                "operation": op, "parameters": params, "shop_id": SHOP_ID, "tool": "columbia",
                "state": "AWAITING_ORIGINAL", "execution_contract": EXECUTION_CONTRACT,
                "idempotency_key": key, "originals": originals,
            }
            if op in COLLECTION:
                _input(engine.prepare_collection, op, books["brand"], params)
            else:
                result = _input(engine.review, op, books, params)
            task = owned(archive.store.create(
                scope=SCOPE, owner=archive.owner, idempotency_key=key, fields=fields, projector=projection,
            ), archive.owner)
            if task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
                return public(task)
            if any(task.get(k) != v for k, v in fields.items() if k != "state"):
                raise HTTPException(409, "IDEMPOTENCY_CONFLICT")
            if task["state"] == "ARCHIVING_REPORT":
                return public(archive.upload(task, "report"))
            if task["state"] != "AWAITING_ORIGINAL":
                return public(task)
            if self.bind_original:
                self.bind_original(request, task)
            for role, book in books.items():
                task = archive.upload(task, role, book.getvalue())
            if op in COLLECTION:
                return public(archive.change(task, lambda current: current.update(state="PREPARED")))
            return public(archive.finish(task, result))

        @router.get("/tasks")
        def history(cursor: str = "0", idempotency_key: str | None = None, archive=access("view")):
            key = _key(idempotency_key) if idempotency_key is not None else None
            page = archive.store.list(scope=SCOPE, owner=archive.owner, cursor=cursor, idempotency_key=key)
            return {"items": [projection(owned(row, archive.owner)) for row in page["items"]],
                    "next_cursor": page.get("next_cursor")}

        @router.get("/tasks/{task_id}")
        def detail(task_id: str, archive=access("view")):
            return public(archive.get(task_id))

        @router.post("/tasks/{task_id}/collection-state")
        def collection_state(task_id: str, data: dict, archive=access("execute")):
            task = archive.get(task_id)
            phase = data.get("phase")
            if phase not in ("COLLECTING", "CANCELLED", "FAILED"):
                raise HTTPException(422, "请提供明确的采集状态")
            return public(archive.change(task, lambda current: _transition(current, phase)))

        @router.post("/tasks/{task_id}/capture")
        def capture(request: Request, task_id: str, data: dict, archive=access("execute", "file.upload")):
            task = archive.get(task_id)
            op = task["operation"]
            if op not in COLLECTION or task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
                raise HTTPException(409, "TASK_READ_ONLY")
            records, params, fingerprint = _capture(data, task)
            if task["state"] in ("ARCHIVING_REPORT", "COMPLETED"):
                if task.get("capture_sha256") != fingerprint:
                    raise HTTPException(409, "CAPTURE_CONFLICT")
                if task["state"] == "ARCHIVING_REPORT":
                    task = archive.upload(task, "report")
                return public(task)
            if task["state"] not in ("PREPARED", "COLLECTING"):
                raise HTTPException(409, "INVALID_COLLECTION_STATE")
            if task["state"] == "PREPARED":
                task = archive.change(task, lambda current: _transition(current, "COLLECTING"))
            brand = _input(workbook, *archive.read(request, task, "brand"))
            result = _input(engine.review, op, {"brand": brand}, params, records)
            return public(archive.finish(task, result, fingerprint))

        def download(request, archive, task_id, role):
            task = archive.get(task_id)
            name, content = archive.read(request, task, role)
            mime = "application/zip" if role == "report" else (
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            )
            return Response(content, media_type=mime, headers={
                "Content-Disposition": "attachment; filename*=UTF-8''" + quote(name, safe=""),
            })

        @router.get("/tasks/{task_id}/original")
        def original(request: Request, task_id: str, role: str = "brand", archive=access("view", "file.download")):
            if role not in ("brand", "second", "platform", "master"):
                raise HTTPException(404, "FILE_NOT_FOUND")
            return download(request, archive, task_id, role)

        @router.get("/tasks/{task_id}/report")
        def report(request: Request, task_id: str, archive=access("view", "file.download")):
            return download(request, archive, task_id, "report")

        return router
