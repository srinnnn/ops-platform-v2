"""Core-backed single-day report worker and same-origin API."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
from contextlib import AsyncExitStack, asynccontextmanager
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Annotated
from uuid import uuid4

import yaml
from fastapi import BackgroundTasks, FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.concurrency import run_in_threadpool

from p1_platform.workspace import begin_compute, report_timing, timed_compute
from p1_platform.dictionary import DictionaryPending, read_dictionary

from ..application.pipeline import CONFIG_ROOT, run_pipeline
from ..application.task_dictionary import current_aliases, local_bindings, select_aliases
from ..core.models import RunStatus
from .jobs import JobRecord

logger = logging.getLogger(__name__)
lease_time = timedelta(minutes=2)
result_kinds = {"report", "exceptions", "manifest"}


def clock():
    return datetime.now(UTC)


def fingerprint(path):
    with path.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    return {"name": path.name, "size": path.stat().st_size, "sha256": digest}


class LostClaim(Exception):
    pass


class DailyRunner:
    def __init__(self, boundary, runner=None):
        self.boundary = boundary
        self.workspace = boundary.workspace
        self.files = boundary.files
        self.runner = runner or run_pipeline
        self.compute_slot = asyncio.Semaphore(1)
        self.dictionary_enabled = os.getenv("BIORE_CORE_DICTIONARY_ENABLED", "0")
        if self.dictionary_enabled not in {"0", "1"}:
            raise ValueError("BIORE_CORE_DICTIONARY_ENABLED must be 0 or 1")

    async def get(self, task_id, actor):
        return await run_in_threadpool(self.workspace.get, task_id, actor.employee_id)

    async def change(self, task_id, actor, transition):
        return await run_in_threadpool(self.workspace.change, task_id, actor.employee_id, transition)

    async def stage(self, request, actor, day, key, local, page_name):
        manifest = {kind: fingerprint(path) for kind, path in local.items()}
        if any(item["size"] > self.files.max_bytes for item in manifest.values()):
            raise HTTPException(413, "P1_FILE_TOO_LARGE_FOR_CORE")
        request_hash = hashlib.sha256(json.dumps(
            [day.isoformat(), manifest], sort_keys=True, ensure_ascii=False
        ).encode()).hexdigest()
        initial = JobRecord(uuid4().hex, day, "awaiting_inputs", clock(), owner_id=actor.employee_id).to_json()
        initial["input_manifest"] = manifest
        initial["page_name"] = page_name
        doc = await run_in_threadpool(self.workspace.create, actor.employee_id, key, request_hash, initial)
        task_id = doc["task_id"]
        if doc["payload"]["run"]["state"] != "awaiting_inputs":
            return doc
        for kind, path in local.items():
            receipt = await self.files.recover_initial_file(actor, task_id, kind, manifest[kind])
            if receipt is None:
                await self.files.publish(request, actor, task_id, kind, path)

        return await self.inputs_ready(task_id, actor)

    async def inputs_ready(self, task_id, actor):
        def staged(payload):
            if payload["run"]["state"] == "awaiting_inputs":
                payload["run"].update(state="queued", error=None)

        return await self.change(task_id, actor, staged)

    async def recover_inputs(self, actor, task_id, manifest):
        for kind, expected in manifest.items():
            if await self.files.recover_initial_file(actor, task_id, kind, expected) is None:
                raise HTTPException(409, "请用原提交标识补传输入文件")
        await self.inputs_ready(task_id, actor)

    async def claim(self, task_id, actor):
        token = uuid4().hex

        def take(payload):
            run = payload["run"]
            if run["state"] in {"awaiting_inputs", "succeeded", "failed", "cancelled"}:
                return
            active = payload.get("lease")
            if active and datetime.fromisoformat(active["expires"]) > clock():
                return
            payload["lease"] = {"token": token, "expires": (clock() + lease_time).isoformat()}
            run.update(state="running", error=None, started_at=clock().isoformat())

        document = await self.change(task_id, actor, take)
        held = (document["payload"].get("lease") or {}).get("token") == token
        return document, token if held else None

    async def guarded(self, task_id, actor, token, change):
        def apply(payload):
            lease = payload.get("lease")
            if not lease or lease["token"] != token or datetime.fromisoformat(lease["expires"]) <= clock():
                raise LostClaim()
            change(payload)

        return await self.change(task_id, actor, apply)

    async def heartbeat(self, task_id, actor, token):
        def renew(payload):
            payload["lease"]["expires"] = (clock() + lease_time).isoformat()

        while True:
            await asyncio.sleep(25)
            await self.guarded(task_id, actor, token, renew)

    async def dictionary(self, request, actor, task_id, token, run):
        saved = run.get("dictionary", {})
        if self.dictionary_enabled == "0" or saved.get("catalog_version"):
            return saved.get("aliases", {})
        report = os.getenv("BIORE_CORE_DICTIONARY_REPORT", "").strip()
        if not report:
            raise DictionaryPending("等待已登记的精确 report 名称")
        bindings = local_bindings()
        catalog = await read_dictionary(self.boundary, request, task_id, report)
        contract = yaml.safe_load((CONFIG_ROOT / "input_contracts.yaml").read_text(encoding="utf-8"))["i1_core_daily"]
        aliases = select_aliases(catalog, report, bindings,
                                 set(contract["field_types"]) | set(contract["required_headers"]))
        snapshot = {
            "report": report, "bindings": bindings, "aliases": aliases,
            "catalog_version": catalog["catalog_version"], "catalog_sha256": catalog["catalog_sha256"],
        }
        await self.guarded(task_id, actor, token, lambda payload: payload["run"].update(dictionary=snapshot))
        return aliases

    async def materialize(self, actor, task_id, manifest, scratch):
        for kind, expected in manifest.items():
            relative = Path(expected["name"])
            if relative.name != expected["name"] or kind not in {"template", "page", *(f"input-{n}" for n in range(1, 5))}:
                raise HTTPException(503, "P1_INPUT_MANIFEST_INVALID")
            content = await self.files.read_archive_original(actor, task_id, kind, expected)
            target = (scratch / "inputs" if kind.startswith("input-") else scratch) / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)

    async def publish_result(self, request, actor, task_id, token, draft, output_paths=None):
        files = {}
        for kind, expected in draft["artifacts"].items():
            await self.guarded(task_id, actor, token, lambda _: None)
            receipt = await self.files.recover_initial_file(actor, task_id, kind, expected)
            if receipt is None:
                if output_paths is None:
                    return False
                path = output_paths.get(kind)
                if path is None or path.name != expected["name"]:
                    raise HTTPException(409, "P1_REPORT_ARTIFACT_REPLAY_MISMATCH")
                receipt = await self.files.publish(request, actor, task_id, kind, path)
            files[kind] = receipt["file_id"]

        def finish(payload):
            payload["run"].update(**draft["result"], files=files, error=None, delivered_at=clock().isoformat())
            payload.pop("lease", None)
            if draft["result"]["state"] == "succeeded":
                payload["work"].setdefault("audit.report-completed", {
                    "state": "WAITING_FOR_DELEGATION", "occurred_at": draft["result"]["finished_at"],
                })

        await self.guarded(task_id, actor, token, finish)
        return True

    async def execute(self, request, actor, task_id, claimed, token):
        pulse = asyncio.create_task(self.heartbeat(task_id, actor, token))
        try:
            run = claimed["payload"]["run"]
            draft = claimed["payload"].get("output")
            if draft and await self.publish_result(request, actor, task_id, token, draft):
                return
            aliases = await self.dictionary(request, actor, task_id, token, run)
            with TemporaryDirectory(prefix="run-", dir=self.boundary.state_dir) as folder:
                scratch = Path(folder)
                await self.materialize(actor, task_id, run["input_manifest"], scratch)
                context = current_aliases.set(aliases)
                try:
                    async with self.compute_slot:
                        await self.guarded(task_id, actor, token, begin_compute)
                        result, compute_ms, compute_finished_at = await run_in_threadpool(
                            timed_compute, self.runner, date.fromisoformat(run["report_date"]),
                            scratch / "template.xlsx", scratch / "inputs", scratch / "output",
                            scratch / run["page_name"],
                        )
                finally:
                    current_aliases.reset(context)
                output_paths = {"exceptions": result.exception_path, "manifest": result.manifest_path}
                if result.report_path is not None:
                    output_paths["report"] = result.report_path
                if any(not p.resolve().is_relative_to(scratch) for p in output_paths.values()):
                    raise HTTPException(503, "P1_REPORT_OUTPUT_PATH_INVALID")
                outcome = {
                    "state": "failed" if result.status == RunStatus.FAILED else "succeeded",
                    "run_status": result.status.value,
                    "issues": [issue.model_dump(mode="json") for issue in result.issues],
                }
                artifacts = {kind: {"name": path.name} for kind, path in output_paths.items()}
                if draft is None:
                    draft = {"result": {**outcome, "finished_at": clock().isoformat(), "compute_ms": compute_ms, "compute_finished_at": compute_finished_at}, "artifacts": artifacts}
                    await self.guarded(task_id, actor, token, lambda payload: payload.update(output=draft))
                elif draft["artifacts"] != artifacts or any(draft["result"][k] != v for k, v in outcome.items()):
                    raise HTTPException(409, "P1_REPORT_ARTIFACT_REPLAY_MISMATCH")
                await self.publish_result(request, actor, task_id, token, draft, output_paths)
        except LostClaim:
            return
        except Exception as exc:
            if isinstance(exc, DictionaryPending):
                state, reason = "awaiting_dictionary", str(exc)
            elif isinstance(exc, HTTPException):
                state, reason = "awaiting_resume", str(exc.detail)
            else:
                state, reason = "awaiting_resume", "日报制作中断，请继续原任务"
                logger.warning("P1 report run %s interrupted (%s)", task_id, type(exc).__name__)

            def pause(payload):
                payload["run"].update(state=state, error=reason)
                payload.pop("lease", None)

            try:
                await self.guarded(task_id, actor, token, pause)
            except (LostClaim, HTTPException):
                logger.warning("P1 report run %s pause state could not be recorded", task_id)
        finally:
            pulse.cancel()
            await asyncio.gather(pulse, return_exceptions=True)


def create_core_daily_app(boundary, runner, save_upload, record_payload):
    root = boundary.state_dir
    root.mkdir(parents=True, exist_ok=True)
    service = DailyRunner(boundary, runner)
    public_path = f"/p1/{boundary.brand_id}/{boundary.application_id}"

    @asynccontextmanager
    async def lifespan(_):
        yield
        await run_in_threadpool(boundary.workspace.client.http.close)

    app = FastAPI(title="碧柔日报文件制作", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)

    def public(document):
        payload = document["payload"]
        record = JobRecord.from_json(payload["run"])
        if record.state in {"queued", "running"}:
            lease = payload.get("lease")
            if lease is None or datetime.fromisoformat(lease["expires"]) <= clock():
                record.state = "awaiting_resume"
        return record_payload(record, public_path) | {"timing": report_timing(payload["run"], payload["run"].get("delivered_at"))}

    async def start(request, background, actor, task_id):
        doc, token = await service.claim(task_id, actor)
        if token:
            background.add_task(service.execute, request, actor, task_id, doc, token)
        return public(doc)

    @app.get("/api/health")
    def health():
        return {"status": "ok", "mode": "core_daily_workspace"}

    @app.get("/api/session")
    async def session(request: Request):
        actor = await boundary.authorize(request, "view")
        return {"username": actor.employee_id}

    @app.get("/api/runs")
    async def listing(request: Request):
        actor = await boundary.authorize(request, "view")
        return [public(doc) for doc in await run_in_threadpool(service.workspace.list, actor.employee_id)]

    @app.post("/api/runs", status_code=202)
    async def submit(
        request: Request, background: BackgroundTasks, report_date: Annotated[date, Form()],
        template: Annotated[UploadFile, File()], page_input: Annotated[UploadFile, File()],
        inputs: Annotated[list[UploadFile], File()],
    ):
        actor = await boundary.authorize(request, "execute")
        keys = request.headers.getlist("Idempotency-Key")
        if len(keys) != 1 or not 0 < len(keys[0]) <= 128 or keys[0].strip() != keys[0]:
            raise HTTPException(400, "请输入单个有效的日报提交标识")
        if len(inputs) != 4:
            raise HTTPException(400, "必须上传且只能上传4份后台导出文件")
        async with AsyncExitStack() as uploads:
            for upload in (template, page_input, *inputs):
                uploads.push_async_callback(upload.close)
            scratch = Path(uploads.enter_context(TemporaryDirectory(prefix="staging-", dir=root)))
            page_name = "page_input" + Path(page_input.filename or "").suffix.lower()
            files = {"template": scratch / "template.xlsx", "page": scratch / page_name}
            await save_upload(template, files["template"], {".xlsx"}, max_bytes=service.files.max_bytes)
            await save_upload(page_input, files["page"], {".xlsx", ".json"}, max_bytes=service.files.max_bytes)
            for i, upload in enumerate(inputs, start=1):
                suffix = Path(upload.filename or "").suffix.lower()
                files[f"input-{i}"] = scratch / f"input_{i}{suffix}"
                await save_upload(upload, files[f"input-{i}"], {".xlsx", ".xls"}, max_bytes=service.files.max_bytes)
            doc = await service.stage(request, actor, report_date, keys[0], files, page_name)
        return await start(request, background, actor, doc["task_id"])

    @app.get("/api/runs/{job_id}")
    async def detail(job_id: str, request: Request):
        actor = await boundary.authorize(request, "view")
        return public(await service.get(job_id, actor))

    @app.post("/api/runs/{job_id}/resume", status_code=202)
    @app.post("/api/runs/{job_id}/dictionary/resume", status_code=202)
    async def resume(job_id: str, request: Request, background: BackgroundTasks):
        actor = await boundary.authorize(request, "execute")
        document = await service.get(job_id, actor)
        run = document["payload"]["run"]
        if run["state"] == "awaiting_inputs":
            await service.recover_inputs(actor, job_id, run["input_manifest"])
        return await start(request, background, actor, job_id)

    async def result(request, job_id, kind):
        actor = await boundary.authorize(request, "view")
        run = (await service.get(job_id, actor))["payload"]["run"]
        if kind not in result_kinds or kind not in run["files"]:
            raise HTTPException(404, "文件不存在")
        return actor

    @app.post("/api/runs/{job_id}/files/{kind}/access-authorizations")
    async def authorize_result(job_id: str, kind: str, request: Request):
        return await service.files.authorize_download(request, await result(request, job_id, kind), job_id, kind)

    @app.get("/api/runs/{job_id}/files/{kind}")
    async def download_result(job_id: str, kind: str, authorization_id: str, request: Request):
        return await service.files.download(
            request, await result(request, job_id, kind), job_id, kind, authorization_id,
        )

    @app.middleware("http")
    async def secure_response(request: Request, call_next):
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        return response

    return app
