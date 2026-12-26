"""AF/HCO daily report routes and immutable Core task projections."""

import re

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from starlette.concurrency import run_in_threadpool

from ...core_service_files import FILE_RETENTION_EXPIRED_CODE
from ...runtime_base import ReviewRuntime
from ...workspace_store import RETENTION_STATE_DETAIL_PRUNED, default_summary_projection
from ..domain import BRAND_IDS, BRAND_SHOPS, ReviewError
from ..service import ReviewRoute
from .archive import metadata, publish
from .domain import APPLICATION_ID
from .engine import calculate_report
from .workbooks import read_upload


def summary(task):
    fields = ("brand", "report_date", "comparison_date", "confirmed_store", "summary",
              "error", "prior_error", "retention_state", "detail_pruned_at", "retention_days")
    return {**default_summary_projection(task), **{key: task[key] for key in fields if key in task}}


def public(task):
    if task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
        return summary(task)
    keys = ("report_text", "results", "original_files", "result_file")
    return {**summary(task), **{key: task[key] for key in keys if key in task}}


def evaluate(brand, inputs, files):
    try:
        result = calculate_report(brand, inputs, files, BRAND_SHOPS[brand])
    except ReviewError as exc:
        return {"state": "FAILED", "error": str(exc)}
    current = result["results"]["current"]
    result["summary"] = {"gross_sales": current["gross_metrics"]["sales"],
                         "net_sales": current["sales"], "buyers": current["buyers"], "units": current["units"]}
    return result


class DailyWorkspace:
    def __init__(self, runtime, owner, brand):
        self.store = runtime.store
        self.owner = owner
        self.brand = brand
        self.scope = BRAND_IDS[brand], APPLICATION_ID

    def checked(self, task):
        if (task.get("employee_id") != self.owner or task.get("brand_id") != self.scope[0]
                or task.get("application_id") != APPLICATION_ID or task.get("brand") != self.brand
                or task.get("shop_id") != BRAND_SHOPS[self.brand]):
            raise HTTPException(404, "TASK_NOT_FOUND")
        return task

    def get(self, task_id):
        return self.checked(self.store.get(task_id, scope=self.scope))

    def submit(self, inputs, files, key, client):
        if (client.brand_id, client.application_id) != self.scope:
            raise HTTPException(503, "WORKSPACE_SCOPE_MISMATCH")
        fields = dict(brand=self.brand, shop_id=BRAND_SHOPS[self.brand], report_date=inputs.report_date.isoformat(),
                      confirmed_store=inputs.confirmed_store, manifest=inputs.model_dump(mode="json"),
                      inputs={slot: metadata(file.name, file.data) for slot, file in files.items()},
                      state="ARCHIVE_PENDING", retention_lifecycle="COMMITTED")
        task = self.checked(self.store.create(scope=self.scope, owner=self.owner, idempotency_key=key,
                                              fields=fields, projector=summary))
        if task["state"] != "ARCHIVE_PENDING" or task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
            return public(task)
        task_id = task["task_id"]
        originals = [publish(client, task_id, slot, file.name, file.data, "original")
                     for slot, file in files.items()]
        result = evaluate(self.brand, inputs, files)
        if result.get("report_text"):
            result["result_file"] = publish(client, task_id, "report", "daily-report.txt",
                                            result["report_text"].encode("utf-8"), "result")

        def finish(row):
            if self.checked(row)["state"] == "ARCHIVE_PENDING":
                row.update(result, original_files=originals, retention_lifecycle="TERMINAL")

        saved = self.store.mutate(task_id, scope=self.scope, transition=finish, projector=summary)
        return public(self.checked(saved))


class AfHcoDailyModule:
    name = "af-hco-daily"

    def __init__(self, clients):
        self.clients = clients

    def build_router(self, runtime: ReviewRuntime):
        router = APIRouter(prefix="/api/p1/v1/af-hco/daily/{brand_id}", route_class=ReviewRoute)

        def access(*actions):
            def authorize(request: Request, brand_id: str):
                brand = next((key for key, value in BRAND_IDS.items() if value == brand_id), None)
                if not brand:
                    raise HTTPException(404, "REPORT_SCOPE_NOT_FOUND")
                owner = runtime.authorize(request, brand_id=brand_id, application_id=APPLICATION_ID,
                                          module_id="P1", actions=actions)
                return DailyWorkspace(runtime, owner, brand)
            return Depends(authorize)

        read = access("view")

        @router.post("/preview")
        async def preview(request: Request, ws=read):
            inputs, files = await read_upload(request, ws.brand)
            result = await run_in_threadpool(evaluate, ws.brand, inputs, files)
            return dict(brand_id=ws.scope[0], application_id=APPLICATION_ID, brand=ws.brand,
                        report_date=inputs.report_date.isoformat(), **result)

        @router.post("/reports")
        async def create(request: Request, ws=access("execute", "file.upload")):
            keys = request.headers.getlist("idempotency-key")
            if len(keys) != 1 or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", keys[0]):
                raise HTTPException(422, "IDEMPOTENCY_KEY_REQUIRED")
            inputs, files = await read_upload(request, ws.brand)
            return await run_in_threadpool(ws.submit, inputs, files, keys[0], self.clients[ws.scope])

        @router.get("/reports")
        def listing(cursor: int = 0, ws=read):
            if not 0 <= cursor < 2**63:
                raise HTTPException(422, "INVALID_CURSOR")
            page = ws.store.list(scope=ws.scope, owner=ws.owner, cursor=str(cursor))
            return dict(items=[summary(ws.checked(row)) for row in page["items"]], next_cursor=page.get("next_cursor"))

        @router.get("/reports/{task_id}")
        def detail(task_id: str, ws=read):
            return public(ws.get(task_id))

        @router.get("/reports/{task_id}/result")
        def result(task_id: str, ws=access("view", "file.download")):
            task = ws.get(task_id)
            if task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
                raise HTTPException(410, FILE_RETENTION_EXPIRED_CODE)
            if not task.get("report_text") or not task.get("result_file"):
                raise HTTPException(404, "REPORT_NOT_AVAILABLE")
            data = task["report_text"].encode("utf-8")
            expected = metadata("daily-report.txt", data)
            if any(task["result_file"].get(key) != value for key, value in expected.items()):
                raise HTTPException(503, "FILE_INTEGRITY_MISMATCH")
            return Response(data, media_type="text/plain; charset=utf-8",
                            headers={"Content-Disposition": 'attachment; filename="daily-report.txt"'})

        return router
