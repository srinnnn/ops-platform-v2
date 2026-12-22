"""Authenticated P1 endpoints. No source sessions or credentials cross the extension boundary."""
from base64 import urlsafe_b64decode, urlsafe_b64encode
import os
from pathlib import Path
import re

from fastapi import FastAPI, HTTPException, Request
from fastapi.concurrency import run_in_threadpool as thread
from fastapi.responses import JSONResponse
import httpx

from p1_platform.boundary import CORE_PREFIX, CoreBoundary, origin
from p1_platform.workspace import DailyWorkspaces
from platform_task_workspace import TaskWorkspaceClient, WorkspaceError

from .contract import APP, CAPTURE, LIMIT, WIDGET, body, latest, require
from .service import Weekly, public

KEY = re.compile("[A-Za-z0-9_-]{8,80}")


def create_app(boundary):
    if boundary.application_id != APP or not boundary.workspace:
        raise ValueError("Weekly reports require a dedicated P1 workspace")
    app = FastAPI(openapi_url=None, docs_url=None, redoc_url=None)
    api = f"/p1/{boundary.brand_id}/{APP}/api/weekly"
    service = Weekly(boundary)

    @app.middleware("http")
    async def scoped(request, call_next):
        if request.headers.get("host") != httpx.URL(boundary.public_origin).netloc.decode():
            return JSONResponse({"detail": "访问地址不匹配。"}, 400)
        if request.url.query and (request.method != "GET" or
                len(request.query_params.multi_items()) != 1 or
                set(request.query_params) != ({"key"} if request.url.path == api else {"authorization_id"})
                or request.url.path != api and "/files/" not in request.url.path):
            return JSONResponse({"detail": "请只选择一个完整周。"}, 422)
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.exception_handler(WorkspaceError)
    async def workspace_error(_, exc):
        status = exc.status_code if exc.status_code in (403, 404, 409, 422) else 503
        return JSONResponse({"detail": "周报状态待核实，请回到原任务查看。"}, status)

    async def authorize(request, *extra):
        actor = await boundary.authorize(request, "view")
        for action in ("dictionary.read", *extra):
            require(actor == await boundary.authorize(request, action), "当前员工身份已变化。", 403)
        return actor

    @app.get(api)
    async def history(request: Request, key: str | None = None):
        actor = await authorize(request)
        require(key is None or KEY.fullmatch(key))
        rows = await thread(service.history, actor.employee_id, key)
        return {"brand_id": actor.brand_id, "employee_id": actor.employee_id,
                "items": rows, "latest_start": latest().isoformat()}

    @app.post(api)
    async def create(request: Request):
        actor = await authorize(request, "execute", "file.upload")
        data = await body(request, {"start"})
        key = request.headers.get("idempotency-key", "")
        require(KEY.fullmatch(key))
        catalog = await service.dictionary(request)
        return await thread(service.create, actor.employee_id, key, data["start"], catalog)

    @app.get(api + "/rules")
    async def versions(request: Request):
        await authorize(request, "edit")
        return {"versions": await thread(service.versions)}

    @app.post(api + "/rules/preview")
    async def preview(request: Request):
        actor = await authorize(request, "edit", "execute", "file.upload")
        data = await body(request, {"task_id", "rules", "version"})
        current = (await thread(service.versions))[0]
        require(type(data["version"]) is int and current["version"] == data["version"],
                "当前规则已变化，请重新读取。", 409)
        row = await thread(service.get, data["task_id"], actor.employee_id)
        return await service.preview(actor, row, data)

    @app.post(api + "/rules/publish")
    async def publish(request: Request):
        actor = await authorize(request, "edit", "execute", "file.upload")
        data = await body(request, {"task_id", "rules", "version", "preview_id"})
        row = await thread(service.get, data["task_id"], actor.employee_id)
        return {"versions": await thread(service.publish, row, data)}

    @app.get(api + "/{task}")
    async def detail(task: str, request: Request):
        actor = await authorize(request)
        return public(await thread(service.get, task, actor.employee_id))

    @app.get(api + "/{task_id}/collect/{slot}")
    async def collect(task_id: str, slot: str, request: Request):
        actor = await authorize(request, "execute", "file.upload")
        row = await thread(service.get, task_id, actor.employee_id)
        return await service.collect(request, actor, row, slot)

    @app.post(api + "/{task}/sources/{kind}")
    async def receive(task: str, kind: str, request: Request):
        actor = await authorize(request, "execute", "file.upload")
        row = await thread(service.get, task, actor.employee_id)
        data = await body(request, CAPTURE, LIMIT)
        return await service.receive(request, actor, row, kind, data)

    @app.post(api + "/{task}/finish")
    async def finish(task: str, request: Request):
        actor = await authorize(request, "execute", "file.upload")
        await body(request, set())
        row = await thread(service.get, task, actor.employee_id)
        return await service.finish(request, actor, row)

    async def downloadable(request, task, kind):
        actor = await authorize(request, "file.download")
        row = await thread(service.get, task, actor.employee_id)
        require(kind in WIDGET and row["payload"]["run"]["state"] == "COMPLETED", "周报尚未生成。", 409)
        return actor

    @app.post(api + "/{task}/files/{kind}/access")
    async def access(task: str, kind: str, request: Request):
        actor = await downloadable(request, task, kind)
        await body(request, set())
        result = await service.files.authorize_download(request, actor, task, "result-" + kind)
        return {"authorization_id": result["authorization_id"]}

    @app.get(api + "/{task}/files/{kind}")
    async def download(task: str, kind: str, authorization_id: str, request: Request):
        actor = await downloadable(request, task, kind)
        return await service.files.download(request, actor, task, "result-" + kind, authorization_id)

    return app


def configured():
    brand = os.environ["OPS_P1_TB_BRAND_ID"]
    core = origin(os.environ["OPS_P1_TB_CORE_ORIGIN"], internal=True)
    public = origin(os.environ["OPS_P1_TB_PUBLIC_ORIGIN"])
    secret = os.environ.get("OPS_P1_TB_WORKSPACE_SECRET", "")
    if (not re.fullmatch("[A-Za-z0-9_-]{43}", secret)
            or urlsafe_b64encode(urlsafe_b64decode(secret + "=")).decode().rstrip("=") != secret):
        raise ValueError("Missing dedicated weekly report workspace configuration")
    client = httpx.Client(base_url=core + CORE_PREFIX + "/", timeout=12, trust_env=False, follow_redirects=False)
    ws = DailyWorkspaces(TaskWorkspaceClient(client, "P1", APP, brand, lambda: secret))
    boundary = CoreBoundary(core, public, brand, APP, Path(os.environ.get("P1_STATE_DIR", "/tmp")),
                            workspace=ws)
    boundary.state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    return create_app(boundary), client
