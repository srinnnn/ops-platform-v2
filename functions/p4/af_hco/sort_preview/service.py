"""Employee-scoped read-only preview and confirmed result archival."""
import json
import re

from fastapi import APIRouter, Depends, HTTPException, Request
from starlette.concurrency import run_in_threadpool

from ...core_files import digest
from ...runtime_base import ReviewRuntime
from ...workspace_store import RETENTION_STATE_DETAIL_PRUNED, default_summary_projection
from ..domain import BRAND_IDS, BRAND_SHOPS
from ..preparation import limited_stream
from ..service import ReviewRoute
from . import APPLICATION_ID
from .archive import publish
from .engine import PreviewError, sort_preview


async def read_input(request):
    raw = bytearray()
    async for chunk in limited_stream(request, 2 << 20):
        raw.extend(chunk)
    try:
        data = json.loads(raw)
    except (ValueError, RecursionError) as exc:
        raise HTTPException(422, "INVALID_FIELDS") from exc
    if not isinstance(data, dict):
        raise HTTPException(422, "INVALID_FIELDS")
    return data


def summary(task):
    keys = ("brand", "listing_date", "summary", "retention_state", "detail_pruned_at", "retention_days")
    return {**default_summary_projection(task), **{k: task[k] for k in keys if k in task}, "read_only": True}


def public(task):
    result = summary(task)
    if task.get("retention_state") != RETENTION_STATE_DETAIL_PRUNED:
        result.update({k: task[k] for k in ("preview_sha256", "groups", "issues", "result_file") if k in task})
    return result


class SortWorkspace:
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

    def preview(self, data):
        try:
            plan = sort_preview(data, self.scope[0])
        except PreviewError as exc:
            raise HTTPException(422, str(exc)) from exc
        plan.update(brand=self.brand, shop_id=BRAND_SHOPS[self.brand],
                    brand_id=self.scope[0], application_id=APPLICATION_ID)
        plan["preview_sha256"] = digest([self.owner, plan])
        return plan

    def archive(self, data, key):
        confirmed = data.pop("preview_sha256", None)
        plan = self.preview(data)
        if plan["status"] != "PREVIEW_READY":
            raise HTTPException(422, "RULE_NOT_PUBLISHED")
        if confirmed != plan["preview_sha256"]:
            raise HTTPException(409, "PREVIEW_MISMATCH")
        if (self.client.brand_id, self.client.application_id) != self.scope:
            raise HTTPException(503, "WORKSPACE_SCOPE_MISMATCH")
        plan.update(state="ARCHIVE_PENDING", retention_lifecycle="COMMITTED")
        task = self.checked(self.store.create(scope=self.scope, owner=self.owner, idempotency_key=key,
                                              fields=plan, projector=summary))
        if task["state"] != "ARCHIVE_PENDING" or task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
            return public(task)
        result = publish(self.client, task)

        def finish(row):
            if self.checked(row)["state"] == "ARCHIVE_PENDING":
                row.update(state="COMPLETED", retention_lifecycle="TERMINAL", result_file=result)

        try:
            saved = self.store.mutate(task["task_id"], scope=self.scope, transition=finish, projector=summary)
        except HTTPException as exc:
            if exc.detail != "REVISION_CONFLICT":
                raise
            saved = self.get(task["task_id"])
            if saved["state"] != "COMPLETED":
                raise
        return public(self.checked(saved))


class AfHcoSortModule:
    name = "af-hco-sort"

    def __init__(self, clients):
        self.clients = clients

    def build_router(self, runtime: ReviewRuntime):
        router = APIRouter(prefix="/api/p3/v1/af-hco/sort/{brand_id}", route_class=ReviewRoute)

        def access(*actions):
            def authorize(request: Request, brand_id: str):
                brand = next((key for key, value in BRAND_IDS.items() if value == brand_id), None)
                client = self.clients.get((brand_id, APPLICATION_ID))
                if not brand or not client:
                    raise HTTPException(404, "SORT_SCOPE_NOT_FOUND")
                owner = runtime.authorize(request, brand_id=brand_id, application_id=APPLICATION_ID,
                                          module_id="P3", actions=actions)
                return SortWorkspace(runtime.store, client, owner, brand)
            return Depends(authorize)

        read = access("view")

        @router.post("/preview")
        async def preview(request: Request, ws=read):
            return await run_in_threadpool(ws.preview, await read_input(request))

        @router.post("/tasks")
        async def create(request: Request, ws=access("execute", "file.upload")):
            keys = request.headers.getlist("idempotency-key")
            if len(keys) != 1 or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", keys[0]):
                raise HTTPException(422, "IDEMPOTENCY_KEY_REQUIRED")
            return await run_in_threadpool(ws.archive, await read_input(request), keys[0])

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

        return router
