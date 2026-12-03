"""Single-brand daily-report worker with Core-owned state and file receipts."""

from base64 import urlsafe_b64decode, urlsafe_b64encode
from contextlib import asynccontextmanager
from datetime import datetime
from hashlib import sha256
import io
import json
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from uuid import uuid4
from zipfile import BadZipFile, ZipFile

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import ValidationError
from starlette.datastructures import UploadFile

from p1_platform.boundary import CORE_PREFIX, CoreBoundary, origin
from p1_platform.workspace import DailyWorkspaces, begin_compute, report_timing, timed_compute
from platform_task_workspace import TaskWorkspaceClient

from .calculate import calculate_report
from .contract import APP_ID, MAX_FILES, ReportInput
from .engine.domain import ReviewError, SHANGHAI, store_for_brand


IDEMPOTENCY = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}\Z")
MAX_FORM_BYTES = 32 << 20
MAX_EXPANDED_BYTES = 128 << 20
RESULT_KIND = "report-text"
RESULT_NAME = "daily-report.txt"


def _now():
    return datetime.now(SHANGHAI).isoformat(timespec="microseconds")


def _xlsx(content: bytes):
    try:
        with ZipFile(io.BytesIO(content)) as archive:
            entries = archive.infolist()
            if (len(entries) > 8192 or sum(entry.file_size for entry in entries) > MAX_EXPANDED_BYTES
                    or any(entry.flag_bits & 1 for entry in entries)
                    or "xl/workbook.xml" not in archive.namelist()):
                raise HTTPException(422, "INVALID_DAILY_XLSX")
    except BadZipFile as exc:
        raise HTTPException(422, "INVALID_DAILY_XLSX") from exc


async def _submission(request, brand, max_file_size):
    length = request.headers.get("content-length", "")
    if not re.fullmatch(r"[0-9]{1,10}", length):
        raise HTTPException(411, "DAILY_UPLOAD_LENGTH_REQUIRED")
    if int(length) > MAX_FORM_BYTES:
        raise HTTPException(413, "DAILY_INPUTS_TOO_LARGE")
    if request.headers.get("content-type", "").split(";", 1)[0].lower() != "multipart/form-data":
        raise HTTPException(415, "DAILY_MULTIPART_REQUIRED")
    async with request.form(max_files=MAX_FILES, max_fields=1, max_part_size=64 << 10) as form:
        manifest = form.get("manifest")
        if not isinstance(manifest, str):
            raise HTTPException(422, "DAILY_MANIFEST_REQUIRED")
        try:
            inputs = ReportInput.model_validate_json(manifest)
        except ValidationError as exc:
            raise HTTPException(422, "INVALID_DAILY_MANIFEST") from exc
        if inputs.confirmed_store != store_for_brand(brand):
            raise HTTPException(422, "DAILY_STORE_MISMATCH")
        slots = inputs.file_slots()
        if set(form) != {"manifest", *slots} or len(form.multi_items()) != len(slots) + 1:
            raise HTTPException(422, "DAILY_FILE_SLOTS_MISMATCH")
        metadata, contents = {}, {}
        for slot in slots:
            upload = form[slot]
            if not isinstance(upload, UploadFile):
                raise HTTPException(422, "DAILY_FILE_REQUIRED")
            name = upload.filename or ""
            if (not name.lower().endswith(".xlsx") or len(name.encode("utf-8")) > 180
                    or len(name) <= 5 or any(char in name for char in "/\\:")
                    or any(ord(char) < 32 for char in name)):
                raise HTTPException(422, "DAILY_XLSX_NAME_REQUIRED")
            content = await upload.read(max_file_size + 1)
            if len(content) > max_file_size:
                raise HTTPException(413, "P1_FILE_TOO_LARGE_FOR_CORE")
            await run_in_threadpool(_xlsx, content)
            metadata[slot] = {"name": name, "size": len(content), "sha256": sha256(content).hexdigest()}
            contents[slot] = content
        return inputs.model_dump(mode="json"), metadata, contents


def _path(root, slot, name, content):
    folder = root / slot
    folder.mkdir()
    path = folder / name
    path.write_bytes(content)
    return path


def _public(row):
    payload = row["payload"]
    run = payload["run"]
    archive_status = "ARCHIVED" if RESULT_KIND in payload["files"] else "PENDING"
    if run["state"] == "FAILED":
        archive_status = "NOT_APPLICABLE"
    return {name: run.get(name) for name in (
        "report_date", "comparison_date", "state", "results", "report_text", "prior_error", "error",
        "brand", "created_at", "finished_at",
    )} | {
        "task_id": row["task_id"],
        "source": "OPERATOR_CONFIRMED_FILES",
        "archive_status": archive_status,
        "timing": report_timing(run, run.get("finished_at") if run["state"] == "FAILED" else run.get("delivered_at")),
    }


def _create_app(boundary: CoreBoundary, brand: str, refund_store_code: str, *, close_http=None) -> FastAPI:
    if boundary.application_id != APP_ID or boundary.workspace is None or boundary.files is None:
        raise ValueError("ANF/HCO daily requires its own Core workspace")
    store_for_brand(brand)
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", refund_store_code):
        raise ValueError("P1_DAILY_REFUND_STORE_CODE_MISSING_OR_INVALID")
    store_code_sha256 = sha256(refund_store_code.encode("ascii")).hexdigest()
    workspace, files = boundary.workspace, boundary.files

    @asynccontextmanager
    async def lifespan(_app):
        try:
            yield
        finally:
            if close_http:
                await run_in_threadpool(close_http)

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)

    @app.middleware("http")
    async def private_responses(request, call_next):
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        return response

    def get(task_id, actor):
        row = workspace.get(task_id, actor.employee_id)
        if row["payload"]["run"].get("brand") != brand:
            raise HTTPException(404, "RESOURCE_NOT_FOUND")
        return row

    async def advance(request, actor, row, supplied=None):
        task_id = row["task_id"]
        run = row["payload"]["run"]
        if run["state"] == "FAILED" or RESULT_KIND in row["payload"]["files"]:
            return _public(row)
        boundary.state_dir.mkdir(parents=True, exist_ok=True)
        with TemporaryDirectory(prefix="anf-daily-", dir=boundary.state_dir) as scratch:
            root = Path(scratch)
            if run["state"] == "PENDING":
                if run["store_code_sha256"] != store_code_sha256:
                    raise HTTPException(409, "DAILY_STORE_CONFIGURATION_CHANGED")
                paths = {}
                for slot, expected in run["inputs"].items():
                    kind = "input-" + slot
                    if supplied is not None:
                        path = _path(root, slot, expected["name"], supplied[slot])
                        await files.publish(request, actor, task_id, kind, path)
                        paths[slot] = path
                    else:
                        content = await files.read_archive_original(actor, task_id, kind, expected)
                        paths[slot] = _path(root, slot, expected["name"], content)
                await run_in_threadpool(workspace.change, task_id, actor.employee_id, begin_compute)
                def calculate():
                    try:
                        return calculate_report(brand, ReportInput.model_validate(run["manifest"]), paths, refund_store_code)
                    except ReviewError as exc:
                        return {"state": "FAILED", "error": str(exc)}

                outcome, compute_ms, compute_finished_at = await run_in_threadpool(timed_compute, calculate)

                def finish(payload):
                    current = payload["run"]
                    if current["state"] == "PENDING":
                        current.update(outcome, finished_at=_now(), compute_ms=compute_ms, compute_finished_at=compute_finished_at)

                row = await run_in_threadpool(workspace.change, task_id, actor.employee_id, finish)
                run = row["payload"]["run"]
            if run["state"] in {"COMPLETED", "PARTIAL"} and RESULT_KIND not in row["payload"]["files"]:
                path = _path(root, "result", RESULT_NAME, run["report_text"].encode("utf-8"))
                await files.publish(request, actor, task_id, RESULT_KIND, path)
                row = await run_in_threadpool(get, task_id, actor)
        return _public(row)

    @app.get("/api/health")
    def health():
        return {"status": "ok", "mode": "anf_hco_daily_workspace"}

    @app.post("/api/daily-reports")
    async def submit(request: Request):
        actor = await boundary.authorize(request, "execute")
        await boundary.authorize(request, "file.upload")
        key = request.headers.get("idempotency-key", "")
        if not IDEMPOTENCY.fullmatch(key):
            raise HTTPException(422, "DAILY_IDEMPOTENCY_KEY_REQUIRED")
        manifest, inputs, contents = await _submission(request, brand, files.max_bytes)
        fingerprint = sha256(json.dumps([manifest, inputs], sort_keys=True).encode()).hexdigest()
        run = {
            "job_id": uuid4().hex, "owner_id": actor.employee_id, "brand": brand,
            "report_date": manifest["report_date"], "manifest": manifest, "inputs": inputs,
            "state": "PENDING", "created_at": _now(), "store_code_sha256": store_code_sha256,
        }
        row = await run_in_threadpool(workspace.create, actor.employee_id, key, fingerprint, run)
        return await advance(request, actor, row, contents)

    @app.get("/api/daily-reports")
    async def history(request: Request):
        actor = await boundary.authorize(request, "view")
        rows = await run_in_threadpool(workspace.list, actor.employee_id)
        return {"items": [_public(row) for row in rows if row["payload"]["run"].get("brand") == brand]}

    @app.get("/api/daily-reports/{task_id}")
    async def detail(task_id: str, request: Request):
        actor = await boundary.authorize(request, "view")
        return _public(await run_in_threadpool(get, task_id, actor))

    @app.post("/api/daily-reports/{task_id}/resume")
    async def resume(task_id: str, request: Request):
        actor = await boundary.authorize(request, "execute")
        await boundary.authorize(request, "file.upload")
        return await advance(request, actor, await run_in_threadpool(get, task_id, actor))

    @app.post("/api/daily-reports/{task_id}/result/access-authorizations")
    async def authorize_result(task_id: str, request: Request):
        actor = await boundary.authorize(request, "file.download")
        await run_in_threadpool(get, task_id, actor)
        return await files.authorize_download(request, actor, task_id, RESULT_KIND)

    @app.get("/api/daily-reports/{task_id}/result")
    async def download_result(task_id: str, authorization_id: str, request: Request):
        actor = await boundary.authorize(request, "file.download")
        await run_in_threadpool(get, task_id, actor)
        return await files.download(request, actor, task_id, RESULT_KIND, authorization_id)

    return app


def create_app() -> FastAPI:
    brand_code = os.environ["P1_DAILY_BRAND_CODE"]
    store_for_brand(brand_code)
    brand_id = os.environ["P1_BRAND_ID"]
    core = origin(os.environ["P1_CORE_ORIGIN"], internal=True)
    public = origin(os.environ["P1_PUBLIC_ORIGIN"])
    secret = os.getenv(f"OPS_P1_{brand_code}_DAILY_WORKSPACE_SECRET", "")
    if (not re.fullmatch(r"[A-Za-z0-9_-]{43}", secret)
            or urlsafe_b64encode(urlsafe_b64decode(secret + "=")).decode().rstrip("=") != secret):
        raise ValueError("P1_ANF_HCO_WORKSPACE_SECRET_MISSING_OR_INVALID")
    client = httpx.Client(base_url=core + CORE_PREFIX + "/", timeout=15,
                          trust_env=False, follow_redirects=False)
    try:
        workspace = DailyWorkspaces(TaskWorkspaceClient(client, "P1", APP_ID, brand_id, lambda: secret))
        boundary = CoreBoundary(core, public, brand_id, APP_ID, Path(os.environ["P1_STATE_DIR"]), workspace=workspace)
        return _create_app(boundary, brand_code, os.environ["P1_DAILY_REFUND_STORE_CODE"], close_http=client.close)
    except BaseException:
        client.close()
        raise
