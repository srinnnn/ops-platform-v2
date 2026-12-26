"""AAPE P3 preview and confirmed workspace archives."""

from hashlib import sha256
from typing import Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response

from ...core_files import FileArchiveError, canonical, digest
from ...core_service_files import FILE_RETENTION_EXPIRED_CODE
from ...runtime_base import ReviewRuntime
from ...workspace_store import RETENTION_STATE_DETAIL_PRUNED, default_summary_projection
from ..domain import AapeServiceSettings
from ..service import KEY_PATTERN, XLSX, _multipart, _ReviewRoute
from ..workbooks import check_filename
from .engine import InvalidSheet, preview
from .templates import bundle

PREFIX = "/api/p3/v1/aape/promo"
APPLICATION_ID = "p3-aape-promo"
UPLOAD_LIMIT = 10 * 1024**2


class AapePromoSettings(AapeServiceSettings):
    application_id: Literal["p3-aape-promo"] = APPLICATION_ID


def _summary(task):
    return {**default_summary_projection(task), "read_only": True,
            **{k: task[k] for k in ("store_name", "preview_sha256", "result", "retention_state",
                                     "detail_pruned_at", "retention_days") if k in task}}


def _detail(task):
    result = _summary(task)
    if task.get("retention_state") != RETENTION_STATE_DETAIL_PRUNED:
        result["preview"] = task["preview"]
        if task["state"] == "COMPLETED":
            item = task["bundle"]
            result["bundle"] = {key: item[key] for key in ("name", "size", "sha256", "file_id")}
    return result


def _metadata(name, content, role, mime):
    return dict(name=name, size=len(content), sha256=sha256(content).hexdigest(), role=role, mime=mime)


class AapePromoModule:
    name = "aape-promo"

    def __init__(self, settings: AapePromoSettings):
        self.settings = settings

    def build_router(self, runtime: ReviewRuntime):
        settings = self.settings
        scope = settings.scope
        identity = settings.model_dump()
        router = APIRouter(prefix=PREFIX, route_class=_ReviewRoute)
        store, files = runtime.store, runtime.files

        def check_scope(params):
            for field, expected in identity.items():
                if any(value != expected for value in params.getlist(field)):
                    raise HTTPException(404, "PROMO_SCOPE_NOT_FOUND")

        def authorize(*actions):
            def employee(request: Request):
                owner = runtime.authorize(request, module_id="P3", brand_id=settings.brand_id,
                                          application_id=APPLICATION_ID, actions=actions)
                check_scope(request.query_params)
                return owner
            return Depends(employee)

        def owned(task, owner):
            if any(task.get(key) != identity[key] for key in ("brand_id", "application_id", "shop_id")):
                raise HTTPException(404, "TASK_NOT_FOUND")
            if task.get("employee_id") != owner:
                raise HTTPException(403, "PERMISSION_DENIED")
            return task

        def inspect(form, owner):
            check_scope(form)
            upload = form["file"]
            check_filename(upload.filename)
            if len(upload.filename) > 255:
                raise HTTPException(422, {"issues": ["文件名过长，请缩短后重新选择。"]})
            raw = upload.file.read()
            try:
                plan = dict(**identity, read_only=True, **preview(raw, settings))
            except InvalidSheet as exc:
                raise HTTPException(422, {"code": exc.code, "issues": exc.issues}) from exc
            plan["preview_sha256"] = digest([owner, plan])
            # Leave room for the task envelope and both file receipts in Core's 12 MiB payload.
            if len(canonical(plan)) > 12 * 1024**2 - 16 * 1024:
                raise HTTPException(413, "PROMO_PREVIEW_TOO_LARGE")
            return raw, plan

        @router.post("/preview")
        def inspect_sheet(owner=authorize("view"), form=_multipart(UPLOAD_LIMIT)):
            return inspect(form, owner)[1]

        @router.post("/tasks")
        def create(owner=authorize("execute", "file.upload"), form=_multipart(UPLOAD_LIMIT),
                   key: str = Header(alias="Idempotency-Key", pattern=KEY_PATTERN)):
            raw, plan = inspect(form, owner)
            if form.get("preview_sha256") != plan["preview_sha256"]:
                raise HTTPException(409, "PREVIEW_CHANGED")
            package = bundle(plan)
            fields = dict(
                shop_id=settings.shop_id, store_name=settings.store_name, read_only=True,
                state="ARCHIVING", retention_lifecycle="COMMITTED",
                preview=plan, preview_sha256=plan["preview_sha256"],
                result=dict(kind=plan["kind"], name=plan["name"], count=len(plan["rows"]),
                            changed=sum(row["state"] != "UNCHANGED" for row in plan["rows"]),
                            removed=len(plan.get("removed", []))),
                original=_metadata(form["file"].filename, raw, "frozen_plan_source", XLSX),
                bundle=_metadata("AAPE-promo.zip", package, "audit_package", "application/zip"),
            )
            task = owned(store.create(scope=scope, owner=owner, idempotency_key=key, fields=fields,
                                      projector=_summary), owner)
            if task.get("preview_sha256") != plan["preview_sha256"]:
                raise HTTPException(409, "IDEMPOTENCY_CONFLICT")
            if task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED or task["state"] == "COMPLETED":
                return _detail(task)

            # The two operation IDs survive lost responses. Core verifies each receipt before reuse.
            archived = {}
            for field, data in (("original", raw), ("bundle", package)):
                item = {**task[field], "operation_id": task["task_id"] + "-" + field}
                archived[field] = {**item, "file_id": files.upload_archived(task, item, data)}

            def complete(current):
                owned(current, owner)
                if current["preview_sha256"] != plan["preview_sha256"]:
                    raise HTTPException(409, "IDEMPOTENCY_CONFLICT")
                if current["state"] == "ARCHIVING":
                    current.update(**archived, state="COMPLETED", retention_lifecycle="TERMINAL")

            done = store.mutate(task["task_id"], scope=scope, transition=complete, projector=_summary)
            return _detail(owned(done, owner))

        @router.get("/tasks")
        def history(cursor: str = Query("0", pattern=r"^[0-9]+$"), owner=authorize("view"),
                    idempotency_key: str | None = Query(None, pattern=KEY_PATTERN)):
            page = store.list(scope=scope, owner=owner, cursor=cursor, idempotency_key=idempotency_key)
            items = [_summary(owned(row, owner)) for row in page["items"] if row.get("shop_id") == settings.shop_id]
            return {"items": items, "next_cursor": page.get("next_cursor"), "read_only": True}

        @router.get("/tasks/{task_id}")
        def detail(task_id: str, owner=authorize("view")):
            return _detail(owned(store.get(task_id, scope=scope), owner))

        @router.get("/tasks/{task_id}/bundle")
        def download(request: Request, task_id: str, owner=authorize("view", "file.download")):
            task = owned(store.get(task_id, scope=scope), owner)
            if task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
                raise HTTPException(410, FILE_RETENTION_EXPIRED_CODE)
            if task["state"] != "COMPLETED":
                raise HTTPException(409, "ARCHIVE_NOT_READY")
            item = task["bundle"]
            content = files.download_archived(request, task, item)
            if len(content) != item["size"] or sha256(content).hexdigest() != item["sha256"]:
                raise FileArchiveError("FILE_DOWNLOAD_INTEGRITY_MISMATCH")
            return Response(content, media_type="application/zip",
                            headers={"Content-Disposition": 'attachment; filename="AAPE-promo.zip"'})

        return router
