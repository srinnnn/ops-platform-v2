from __future__ import annotations

import os
import secrets
from datetime import date
from pathlib import Path
from typing import Annotated, Any, Protocol
from zipfile import BadZipFile

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, Response

from ..application.range_report import inspect_range_template
from .batches import BatchService


class UploadSaver(Protocol):
    async def __call__(
        self,
        upload: UploadFile,
        target: Path,
        allowed: set[str],
        *,
        max_bytes: int = 100 * 1024 * 1024,
    ) -> None: ...


def install_batch_routes(
    app: FastAPI, batches: BatchService, save: UploadSaver, *, boundary: Any = None
) -> None:
    def default_template() -> Path:
        if boundary is None:
            return Path(os.getenv("BIORE_TEMPLATE", "__not_configured__"))
        path = (batches.manager.data_root / "templates" / "default.xlsx").resolve()
        if not path.is_relative_to(batches.manager.data_root):
            raise HTTPException(503, "日报默认模板超出 Core 应用范围")
        return path

    @app.post("/api/templates/calendar")
    async def template_calendar(
        template: Annotated[UploadFile | None, File()] = None,
    ) -> dict[str, Any]:
        temporary: Path | None = None
        try:
            if template is not None:
                temporary = (
                    batches.manager.data_root / "staging" / (secrets.token_hex(16) + ".xlsx")
                )
                await save(template, temporary, {".xlsx"})
                source = temporary
            else:
                source = default_template()
            if not source.is_file():
                return {"configured": False}
            calendar = await run_in_threadpool(inspect_range_template, source)
            return {"configured": True, **calendar}
        except (ValueError, KeyError, OSError, BadZipFile) as exc:
            raise HTTPException(422, f"无法读取模板日期：{exc}") from None
        finally:
            if temporary:
                temporary.unlink(missing_ok=True)

    @app.post("/api/batches", status_code=201)
    async def create(
        request: Request,
        start_date: Annotated[date, Form()],
        end_date: Annotated[date, Form()],
        mode: Annotated[str, Form()],
        template: Annotated[UploadFile | None, File()] = None,
    ) -> dict[str, Any]:
        temporary: Path | None = None
        try:
            if batches.file_only:
                batches.check_mode(mode)
            if template:
                temporary = (
                    batches.manager.data_root / "staging" / (secrets.token_hex(16) + ".xlsx")
                )
                await save(template, temporary, {".xlsx"})
                source = temporary
            else:
                source = default_template()
            if not source.is_file():
                raise HTTPException(503, "请选择日报模板或配置服务器默认模板")
            record = await run_in_threadpool(
                batches.create, start_date, end_date, request.state.principal.subject, source, mode
            )
            return batches.payload(record)
        except (ValueError, KeyError, OSError, BadZipFile) as exc:
            raise HTTPException(422, str(exc)) from None
        finally:
            if temporary:
                temporary.unlink(missing_ok=True)

    @app.get("/api/batches")
    def listing(request: Request) -> list[dict[str, Any]]:
        owner = request.state.principal.subject
        with batches.lock:
            records = sorted(
                batches.records.values(), key=lambda item: item["created_at"], reverse=True
            )
            return [
                batches.payload(item)
                for item in records
                if item["owner_id"] == owner and not item.get("shared_ref")
            ][:20]

    @app.get("/api/batches/{batch_id}")
    def get(batch_id: str, request: Request) -> dict[str, Any]:
        return batches.payload(batches.get(batch_id, request.state.principal.subject))

    @app.post("/api/batches/{batch_id}/days/{day}/inputs", status_code=201)
    async def inputs(
        batch_id: str,
        day: date,
        request: Request,
        inputs: Annotated[list[UploadFile], File()],
        page_input: Annotated[UploadFile, File()],
    ) -> dict[str, Any]:
        record = batches.get(batch_id, request.state.principal.subject)
        if len(inputs) != 4:
            raise HTTPException(400, "每一天必须提供四份后台导出文件")
        # Admission before writing; server-generated names avoid client path traversal.
        with batches.lock:
            item = batches._day(record, day)
            if record["mode"] != "files" or record["state"] not in {"awaiting_inputs", "paused"}:
                raise HTTPException(409, "请先暂停文件批次再补充输入")
            if item["state"] == "succeeded":
                raise HTTPException(409, "该日期已完成，不允许覆盖")
        directory = batches.directory(batch_id) / "inputs" / day.isoformat() / secrets.token_hex(16)
        try:
            for index, upload in enumerate(inputs, start=1):
                suffix = Path(upload.filename or "").suffix.lower()
                await save(
                    upload, directory / "reports" / f"input_{index}{suffix}", {".xlsx", ".xls"}
                )
            page = directory / ("pages" + Path(page_input.filename or "").suffix.lower())
            await save(page_input, page, {".json", ".xlsx"})
            await run_in_threadpool(batches.set_inputs, record, day, directory / "reports", page)
        except (ValueError, KeyError, OSError, BadZipFile) as exc:
            raise HTTPException(422, str(exc)) from None
        return batches.payload(record)

    @app.post("/api/batches/{batch_id}/resume", status_code=202)
    def resume(
        batch_id: str, request: Request, recollect: Annotated[bool, Form()] = False
    ) -> dict[str, Any]:
        record = batches.get(batch_id, request.state.principal.subject)
        try:
            token = batches.resume(record, recollect=recollect)
        except (ValueError, KeyError, OSError) as exc:
            batches.pause(record, str(exc))
            raise HTTPException(422, str(exc)) from None
        payload = batches.payload(record)
        if token:
            payload["batch_collector_token"] = token
        return payload

    @app.post("/api/batches/{batch_id}/pause")
    def pause(batch_id: str, request: Request) -> dict[str, Any]:
        record = batches.get(batch_id, request.state.principal.subject)
        batches.pause(record)
        return batches.payload(record)

    def _result_path(batch_id: str, kind: str, request: Request) -> Path:
        record = batches.get(batch_id, request.state.principal.subject)
        if record["state"] != "succeeded" or kind not in record["files"]:
            raise HTTPException(404, "批次尚未完成或文件不存在")
        path = Path(record["files"][kind]).resolve()
        if not path.is_relative_to(batches.directory(batch_id).resolve()) or not path.is_file():
            raise HTTPException(404, "文件不存在")
        return path

    @app.get("/api/batches/{batch_id}/files/{kind}")
    async def download(
        batch_id: str, kind: str, request: Request, authorization_id: str | None = None
    ) -> Response:
        path = _result_path(batch_id, kind, request)
        if boundary is not None:
            if not authorization_id:
                raise HTTPException(403, "请先申请 Core 下载授权")
            return await boundary.files.download(
                request, request.state.p1_actor, batch_id, kind, authorization_id
            )
        return FileResponse(path, filename=path.name)

    if boundary is not None:

        @app.post("/api/batches/{batch_id}/files/{kind}/publish")
        async def publish(batch_id: str, kind: str, request: Request) -> Any:
            path = _result_path(batch_id, kind, request)
            return await boundary.files.publish(request, request.state.p1_actor, batch_id, kind, path)

        @app.post("/api/batches/{batch_id}/files/{kind}/access-authorizations")
        async def authorize_download(batch_id: str, kind: str, request: Request) -> Any:
            _result_path(batch_id, kind, request)
            return await boundary.files.authorize_download(
                request, request.state.p1_actor, batch_id, kind
            )

    @app.post("/api/batch-collector/{batch_id}/next")
    def next_day(batch_id: str, request: Request) -> dict[str, Any]:
        record = batches.authorize(batch_id, request.headers.get("authorization", ""))
        try:
            return batches.next_collection(record)
        except (ValueError, KeyError, OSError) as exc:
            batches.pause(record, str(exc))
            raise HTTPException(422, str(exc)) from None

    @app.post("/api/batch-collector/{batch_id}/pause")
    def collector_pause(batch_id: str, request: Request) -> dict[str, str]:
        record = batches.authorize(batch_id, request.headers.get("authorization", ""))
        pending = next((d for d in record["days"] if d["state"] != "succeeded"), None)
        job = batches.manager.get(pending["job_id"]) if pending and pending.get("job_id") else None
        reason = job.error if job and job.error else record.get("error")
        batches.pause(record, reason or "浏览器采集中断，已保留已接收数据，请在网站继续")
        return {"state": "paused"}

    @app.post("/api/batch-collector/{batch_id}/heartbeat")
    def heartbeat(batch_id: str, request: Request) -> dict[str, str]:
        record = batches.authorize(batch_id, request.headers.get("authorization", ""))
        batches.heartbeat(record)
        return {"state": record["state"]}
