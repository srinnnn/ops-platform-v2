"""Authenticated preview and immutable Core archives for BAPE shop 22."""

from hashlib import sha256
import re

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
import httpx

from ...core_files import FileArchiveError, canonical, digest, file_path
from ...core_service_files import FILE_RETENTION_EXPIRED_CODE
from ...runtime_base import ReviewRuntime
from ...workspace_store import RETENTION_STATE_DETAIL_PRUNED, default_summary_projection
from ..domain import BAPE_BRAND_ID, SHOP_ID
from ..service import _multipart
from .bundle import bundle
from .engine import APPLICATION_ID, SCOPE, preview
from .xlsx import MAX_FILE_BYTES, WorkbookError

PREFIX = "/api/p3/v1/bape/promo"
_ID = r"^[A-Za-z0-9_-]{1,128}$"


def _summary(task):
    return {**default_summary_projection(task), **{
        key: task[key] for key in ("read_only", "kind", "name", "summary", "preview_sha256")
    }}


def _owned(task, employee):
    if ((task.get("brand_id"), task.get("application_id")) != SCOPE
            or task.get("shop_id") != SHOP_ID or task.get("employee_id") != employee):
        raise HTTPException(404, "TASK_NOT_FOUND")
    return task


def _pruned(task):
    return task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED


def _public(task):
    return {k: v for k, v in task.items() if k != "_pilot_archive"}


def _parse(form, employee, *, confirming=False):
    expected = {"kind", "file"}
    if confirming:
        expected.add("preview_sha256")
    if set(form) != expected or not (form["file"].filename or "").lower().endswith(".xlsx"):
        raise HTTPException(422, "请选择对应类型的 .xlsx 原表。")
    raw = form["file"].file.read()
    try:
        result = preview(raw, form["kind"], employee)
    except WorkbookError as exc:
        raise HTTPException(422, str(exc)) from exc
    return raw, result


def _item(task, name, data, role):
    return {"name": name, "size": len(data), "sha256": sha256(data).hexdigest(),
            "role": role, "operation_id": digest([APPLICATION_ID, task["task_id"], role])[:32]}


def _archive_error(exc):
    if (str(exc) == FILE_RETENTION_EXPIRED_CODE
            or isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code == 410):
        raise HTTPException(410, FILE_RETENTION_EXPIRED_CODE) from exc
    raise HTTPException(503, "PROMO_ARCHIVE_UNCONFIRMED") from exc


class BapePromoModule:
    name = APPLICATION_ID

    def build_router(self, runtime: ReviewRuntime):
        router = APIRouter(prefix=PREFIX)
        store, files = runtime.store, runtime.files

        def require(*actions):
            def authenticated(request: Request, response: Response):
                response.headers["Cache-Control"] = "no-store"
                return runtime.authorize(request, brand_id=BAPE_BRAND_ID, application_id=APPLICATION_ID,
                                         actions=actions, module_id="P3")
            return Depends(authenticated)

        def load(task_id, owner):
            if not re.fullmatch(_ID, task_id):
                raise HTTPException(404, "TASK_NOT_FOUND")
            return _owned(store.get(task_id, scope=SCOPE), owner)

        @router.post("/preview")
        def inspect(owner=require("view"), form=_multipart(MAX_FILE_BYTES)):
            return _parse(form, owner)[1]

        @router.post("/tasks")
        def create(owner=require("execute", "file.upload"),
                   key: str = Header(alias="Idempotency-Key", pattern=_ID), form=_multipart(MAX_FILE_BYTES)):
            raw, result = _parse(form, owner, confirming=True)
            if result["preview_sha256"] != form["preview_sha256"]:
                raise HTTPException(409, "请重新预览当前原表，确认内容与文件一致。")
            if result["issues"]:
                raise HTTPException(422, "仍有阻断项，请修正后重新预览。")
            fields = dict(shop_id=SHOP_ID, read_only=True, kind=result["kind"], name=result["name"],
                          state="ARCHIVING", retention_lifecycle="COMMITTED", summary=result["summary"],
                          preview_sha256=result["preview_sha256"], preview=result)
            if len(canonical(fields)) > 12 * 1024**2 - 8192:
                raise HTTPException(413, "预览明细过大，请精简原表的重复内容。")
            task = _owned(store.create(scope=SCOPE, owner=owner, idempotency_key=key, fields=fields,
                                       projector=_summary), owner)
            if task["state"] == "COMPLETED" or _pruned(task):
                return _public(task)
            if task["state"] != "ARCHIVING" or task["preview_sha256"] != result["preview_sha256"]:
                raise HTTPException(409, "IDEMPOTENCY_CONFLICT")
            output = bundle(task["preview"])
            original = _item(task, "bape-promo.xlsx", raw, "original")
            package = _item(task, "bape-promo.zip", output, "result")
            try:
                original["file_id"] = files.upload_archived(task, original, raw)
                file_path(original["file_id"])
                package["file_id"] = files.upload_archived(task, package, output)
                file_path(package["file_id"])
                if original["file_id"] == package["file_id"]:
                    raise FileArchiveError("FILE_RECEIPT_MISMATCH")
            except (FileArchiveError, httpx.HTTPError) as exc:
                _archive_error(exc)

            def complete(current):
                _owned(current, owner)
                if current["state"] == "COMPLETED":
                    return
                if current["state"] != "ARCHIVING" or current["preview_sha256"] != result["preview_sha256"]:
                    raise HTTPException(409, "REVISION_CONFLICT")
                current.update(original_file=original, bundle_file=package,
                               state="COMPLETED", retention_lifecycle="TERMINAL")

            saved = store.mutate(task["task_id"], scope=SCOPE, transition=complete, projector=_summary)
            return _public(_owned(saved, owner))

        @router.get("/tasks")
        def tasks(cursor: str = "0", idempotency_key: str | None = None, owner=require("view")):
            if not re.fullmatch(r"[0-9]{1,20}", cursor) or (
                    idempotency_key is not None and not re.fullmatch(_ID, idempotency_key)):
                raise HTTPException(422, "INVALID_TASK_QUERY")
            page = store.list(scope=SCOPE, owner=owner, cursor=cursor, idempotency_key=idempotency_key)
            for item in page["items"]:
                _owned(item, owner)
            return {**page, "read_only": True}

        @router.get("/tasks/{task_id}")
        def detail(task_id: str, owner=require("view")):
            return _public(load(task_id, owner))

        @router.get("/tasks/{task_id}/bundle")
        def download(request: Request, task_id: str, owner=require("view", "file.download")):
            task = load(task_id, owner)
            if _pruned(task):
                raise HTTPException(410, FILE_RETENTION_EXPIRED_CODE)
            if task["state"] != "COMPLETED" or not task.get("bundle_file"):
                raise HTTPException(409, "PROMO_ARCHIVE_UNCONFIRMED")
            item = task["bundle_file"]
            try:
                data = files.download_archived(request, task, item, original=False)
                if len(data) != item["size"] or sha256(data).hexdigest() != item["sha256"]:
                    raise FileArchiveError("FILE_DOWNLOAD_INTEGRITY_MISMATCH")
            except (FileArchiveError, httpx.HTTPError) as exc:
                _archive_error(exc)
            return Response(data, media_type="application/zip", headers={
                "Content-Disposition": 'attachment; filename="bape-promo.zip"', "Cache-Control": "no-store",
            })

        return router
