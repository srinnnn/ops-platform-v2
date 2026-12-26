"""Read-only clearance preview and employee-owned Core archives."""
import re

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from starlette.concurrency import run_in_threadpool

from ...core_files import digest
from ...core_service_files import FILE_RETENTION_EXPIRED_CODE
from ...runtime_base import ReviewRuntime
from ...workspace_store import RETENTION_STATE_DETAIL_PRUNED, default_summary_projection
from ..domain import BRAND_IDS, BRAND_SHOPS
from ..service import ReviewRoute
from . import APPLICATION_ID
from .archive import metadata, publish
from .engine import calculate
from .workbooks import EXPORT_NAME, export_workbook, read_upload


def summary(task):
    keys = ("brand", "mode", "gender", "category_date", "target_category", "member_count",
            "excluded_count", "retention_state", "detail_pruned_at", "retention_days")
    return {**default_summary_projection(task), **{k: task[k] for k in keys if k in task}, "read_only": True}


def public(task):
    if task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
        return summary(task)
    keys = ("preview_sha256", "channel", "rule_version", "members_sha256", "batches", "excluded_rows",
            "categories", "original_file", "result_file")
    return {**summary(task), **{k: task[k] for k in keys if k in task}}


class ClearanceWorkspace:
    def __init__(self, store, client, owner, brand):
        self.store, self.client, self.owner, self.brand = store, client, owner, brand
        self.scope = BRAND_IDS[brand], APPLICATION_ID

    def checked(self, task):
        if (task.get("employee_id") != self.owner or task.get("brand_id") != self.scope[0]
                or task.get("application_id") != APPLICATION_ID or task.get("brand") != self.brand
                or task.get("shop_id") != BRAND_SHOPS[self.brand]):
            raise HTTPException(404, "TASK_NOT_FOUND")
        return task

    def get(self, task_id):
        return self.checked(self.store.get(task_id, scope=self.scope))

    def plan(self, name, data, fields):
        plan = calculate(data, self.brand, **fields)
        plan.update(brand=self.brand, shop_id=BRAND_SHOPS[self.brand], original_file=metadata(name, data))
        plan["preview_sha256"] = digest([self.scope, self.owner, plan])
        return plan

    def preview(self, name, data, fields):
        return dict(self.plan(name, data, fields), brand_id=self.scope[0], application_id=APPLICATION_ID,
                    read_only=True)

    def archive(self, name, data, fields, key):
        confirmed = fields.pop("preview_sha256")
        plan = self.plan(name, data, fields)
        if confirmed != plan["preview_sha256"]:
            raise HTTPException(409, "PREVIEW_MISMATCH")
        if (self.client.brand_id, self.client.application_id) != self.scope:
            raise HTTPException(503, "WORKSPACE_SCOPE_MISMATCH")
        plan.update(state="ARCHIVE_PENDING", retention_lifecycle="COMMITTED", read_only=True)
        task = self.checked(self.store.create(scope=self.scope, owner=self.owner, idempotency_key=key,
                                              fields=plan, projector=summary))
        if task["state"] != "ARCHIVE_PENDING" or task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
            return public(task)
        task_id = task["task_id"]
        original = publish(self.client, task_id, "original", name, data)
        result = publish(self.client, task_id, "result", EXPORT_NAME, export_workbook(task))

        def finish(row):
            if self.checked(row)["state"] == "ARCHIVE_PENDING":
                row.update(state="COMPLETED", retention_lifecycle="TERMINAL", original_file=original,
                           result_file=result)
        try:
            saved = self.store.mutate(task_id, scope=self.scope, transition=finish, projector=summary)
        except HTTPException as exc:
            if exc.detail != "REVISION_CONFLICT":
                raise
            saved = self.get(task_id)
            if saved["state"] != "COMPLETED":
                raise
        return public(self.checked(saved))


class AfHcoClearanceModule:
    name = "af-hco-clearance"

    def __init__(self, clients):
        self.clients = clients

    def build_router(self, runtime: ReviewRuntime):
        router = APIRouter(prefix="/api/p3/v1/af-hco/clearance/{brand_id}", route_class=ReviewRoute)

        def access(*actions):
            def authorize(request: Request, brand_id: str):
                brand = next((key for key, value in BRAND_IDS.items() if value == brand_id), None)
                client = self.clients.get((brand_id, APPLICATION_ID))
                if not brand or not client:
                    raise HTTPException(404, "CLEARANCE_SCOPE_NOT_FOUND")
                owner = runtime.authorize(request, brand_id=brand_id, application_id=APPLICATION_ID,
                                          module_id="P3", actions=actions)
                return ClearanceWorkspace(runtime.store, client, owner, brand)
            return Depends(authorize)

        read = access("view")

        @router.post("/preview")
        async def preview(request: Request, ws=read):
            return await run_in_threadpool(ws.preview, *await read_upload(request))

        @router.post("/tasks")
        async def create(request: Request, ws=access("execute", "file.upload")):
            keys = request.headers.getlist("idempotency-key")
            if len(keys) != 1 or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", keys[0]):
                raise HTTPException(422, "IDEMPOTENCY_KEY_REQUIRED")
            upload = await read_upload(request, confirm=True)
            return await run_in_threadpool(ws.archive, *upload, keys[0])

        @router.get("/tasks")
        def listing(cursor: int = 0, ws=read):
            if not 0 <= cursor < 2**63:
                raise HTTPException(422, "INVALID_CURSOR")
            page = ws.store.list(scope=ws.scope, owner=ws.owner, cursor=str(cursor))
            return dict(items=[summary(ws.checked(row)) for row in page["items"]],
                        next_cursor=page.get("next_cursor"), read_only=True)

        @router.get("/tasks/{task_id}")
        def detail(task_id: str, ws=read):
            return public(ws.get(task_id))

        @router.get("/tasks/{task_id}/export")
        def export(task_id: str, ws=access("view", "file.download")):
            task = ws.get(task_id)
            if task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
                raise HTTPException(410, FILE_RETENTION_EXPIRED_CODE)
            if task["state"] != "COMPLETED" or not task.get("result_file"):
                raise HTTPException(404, "EXPORT_NOT_AVAILABLE")
            data = export_workbook(task)
            if any(task["result_file"].get(k) != v for k, v in metadata(EXPORT_NAME, data).items()):
                raise HTTPException(503, "FILE_INTEGRITY_MISMATCH")
            return Response(data, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                            headers={"Content-Disposition": f'attachment; filename="{EXPORT_NAME}"'})

        return router
