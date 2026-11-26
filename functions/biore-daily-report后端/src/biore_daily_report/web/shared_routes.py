from __future__ import annotations

import json
import secrets
from datetime import date
from typing import Annotated, Any
from zipfile import BadZipFile

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse

from .batch_routes import UploadSaver
from .shared_reports import SharedReportService


def install_shared_routes(app: FastAPI, service: SharedReportService, save: UploadSaver) -> None:
    @app.get("/api/shared/jobs/{job_id}/exceptions")
    def exceptions(job_id: str) -> FileResponse:
        path = service.exception_file(job_id)
        return FileResponse(path, filename=path.name)

    @app.get("/api/shared/days/{day}/exceptions")
    def day_exceptions(day: date) -> FileResponse:
        path = service.day_exception_file(day)
        return FileResponse(path, filename=f"异常清单_{day.isoformat()}.xlsx")

    @app.post("/api/shared/issues/recheck", status_code=202)
    def recheck_issues(
        request: Request,
        revision: Annotated[int, Form()],
        day: Annotated[date, Form()],
        basis: Annotated[str, Form(max_length=2000)],
    ) -> dict[str, Any]:
        try:
            return service.recheck_issues(revision, day, request.state.principal.subject, basis)
        except (ValueError, KeyError, OSError, RuntimeError, BadZipFile) as exc:
            raise HTTPException(422, str(exc)) from None

    @app.post("/api/shared/supplement", status_code=201)
    def supplement(
        request: Request,
        revision: Annotated[int, Form()],
        day: Annotated[date, Form()],
        values: Annotated[str, Form(max_length=16000)],
        basis: Annotated[str, Form(max_length=2000)],
    ) -> dict[str, Any]:
        try:
            parsed = json.loads(values)
            if not isinstance(parsed, dict) or any(not isinstance(v, str) for v in parsed.values()):
                raise ValueError("补录值必须为十进制字符串")
            return service.supplement(revision, day, request.state.principal.subject, parsed, basis)
        except (ValueError, KeyError, OSError, RuntimeError) as exc:
            raise HTTPException(422, str(exc)) from None

    @app.get("/api/shared/recovery")
    def recovery_info() -> dict[str, Any]:
        try:
            return service.recovery_info()
        except (ValueError, KeyError, OSError) as exc:
            raise HTTPException(422, str(exc)) from None

    @app.post("/api/shared/recovery", status_code=202)
    def recover(
        request: Request,
        revision: Annotated[int, Form()],
        day: Annotated[date, Form()],
        mode: Annotated[str, Form()],
        values: Annotated[str, Form(max_length=16000)] = "{}",
        basis: Annotated[str, Form(max_length=2000)] = "",
    ) -> dict[str, Any]:
        try:
            parsed = json.loads(values)
            if not isinstance(parsed, dict) or any(not isinstance(v, str) for v in parsed.values()):
                raise ValueError("补录数值必须为十进制字符串")
            return service.recover(
                revision, day, request.state.principal.subject, mode, parsed, basis
            )
        except (ValueError, KeyError, OSError) as exc:
            raise HTTPException(422, str(exc)) from None

    @app.get("/api/shared")
    def state() -> dict[str, Any]:
        return service.status()

    @app.post("/api/shared/import/preview")
    async def preview(
        request: Request,
        report: Annotated[UploadFile, File()],
        purpose: Annotated[str, Form()] = "history_report",
        month: Annotated[str, Form()] = "",
    ) -> dict[str, Any]:
        path = service.root / "staging" / (secrets.token_hex(16) + ".xlsx")
        try:
            # Portable cumulative workbooks contain archived daily reports and inputs.
            await save(report, path, {".xlsx"}, max_bytes=256 * 1024 * 1024)
            if purpose != "history_report":
                return await run_in_threadpool(
                    service.maintenance.preview,
                    path,
                    purpose,
                    request.state.principal.subject,
                    month,
                )
            return await run_in_threadpool(service.preview, path, request.state.principal.subject)
        except (ValueError, KeyError, OSError, RuntimeError, BadZipFile) as exc:
            raise HTTPException(422, str(exc)) from None
        finally:
            path.unlink(missing_ok=True)

    @app.post("/api/shared/import/confirm")
    def confirm(
        request: Request,
        preview_id: Annotated[str, Form()],
        revision: Annotated[int, Form()],
        recalculate: Annotated[bool, Form()] = False,
    ) -> dict[str, Any]:
        try:
            if service.batches.manager.store.load("previews", preview_id):
                return service.maintenance.confirm(
                    preview_id, revision, request.state.principal.subject, recalculate
                )
            return service.confirm(preview_id, revision, request.state.principal.subject)
        except (ValueError, KeyError, OSError, BadZipFile) as exc:
            raise HTTPException(422, str(exc)) from None

    @app.get("/api/shared/catalog/template")
    def catalog_template(issue_id: str = "", barcode: str = "") -> FileResponse:
        try:
            return FileResponse(
                service.maintenance.download(issue_id, barcode), filename="碧柔商品维护表.xlsx"
            )
        except (ValueError, OSError) as exc:
            raise HTTPException(422, str(exc)) from None

    @app.get("/api/shared/maintenance/details")
    def maintenance_details() -> dict[str, Any]:
        return {"items": list(service.batches.manager.store.all("maintenance_items").values())}

    @app.get("/api/shared/weekly/candidate")
    def weekly_candidate() -> FileResponse:
        try:
            return FileResponse(
                service.maintenance.weekly_candidate(), filename="碧柔周累计试用版.xlsx"
            )
        except (ValueError, OSError, RuntimeError) as exc:
            raise HTTPException(422, str(exc)) from None

    @app.post("/api/shared/recalculations/preview")
    def calculation_preview(request: Request, revision: Annotated[int, Form()]) -> dict[str, Any]:
        service._check(revision)
        return {"revision": revision, "impact": service.index.get("catalog_pending_impact")}

    @app.post("/api/shared/recalculations/confirm", status_code=202)
    def calculation_confirm(request: Request, revision: Annotated[int, Form()]) -> dict[str, Any]:
        with service.lock:
            service._check(revision)
            if service._busy():
                raise HTTPException(409, "请等待当前更新完成")
            impact = service.index.get("catalog_pending_impact") or {}
            if not impact.get("dates"):
                raise HTTPException(422, "没有需要重算的日期")
            try:
                return service.maintenance.recalculate(
                    impact["dates"][0], request.state.principal.subject
                )
            except (ValueError, OSError) as exc:
                raise HTTPException(422, str(exc)) from None

    @app.post("/api/shared/start", status_code=202)
    def start(
        request: Request,
        revision: Annotated[int, Form()],
        end_date: Annotated[date, Form()],
        mode: Annotated[str, Form()] = "chrome",
        rebuild: Annotated[bool, Form()] = False,
    ) -> dict[str, Any]:
        try:
            return service.start(revision, end_date, request.state.principal.subject, mode, rebuild)
        except (ValueError, KeyError, OSError, BadZipFile) as exc:
            raise HTTPException(422, str(exc)) from None

    @app.post("/api/shared/resume", status_code=202)
    def resume(request: Request, revision: Annotated[int, Form()]) -> dict[str, Any]:
        try:
            return service.resume(revision, request.state.principal.subject)
        except (ValueError, KeyError, OSError, BadZipFile) as exc:
            record = service.active()
            if record and record["state"] != "succeeded":
                service.batches.pause(record, str(exc))
            raise HTTPException(422, str(exc)) from None

    @app.post("/api/shared/pause")
    def pause(request: Request, revision: Annotated[int, Form()]) -> dict[str, Any]:
        try:
            return service.pause(revision, request.state.principal.subject)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from None

    @app.post("/api/shared/days/{day}/inputs", status_code=201)
    async def inputs(
        request: Request,
        day: date,
        revision: Annotated[int, Form()],
        inputs: Annotated[list[UploadFile], File()],
        page_input: Annotated[UploadFile, File()],
    ) -> dict[str, Any]:
        if len(inputs) != 4:
            raise HTTPException(400, "每一天必须提供四份后台导出文件")
        # Capture both identity and workflow before upload awaits; recheck at commit.
        with service.lock:
            service._check(revision)
            record = service.active()
            if not record:
                raise HTTPException(409, "请先开始文件模式流程")
            batch_id = record["batch_id"]
        directory = service.root / "inputs" / day.isoformat() / secrets.token_hex(16)
        try:
            for index, upload in enumerate(inputs):
                from pathlib import Path

                suffix = Path(upload.filename or "").suffix.lower()
                await save(
                    upload, directory / "reports" / f"input_{index}{suffix}", {".xlsx", ".xls"}
                )
            suffix = ".json" if (page_input.filename or "").endswith(".json") else ".xlsx"
            page = directory / ("pages" + suffix)
            await save(page_input, page, {".json", ".xlsx"})
            with service.lock:
                service._check(revision)
                if service.index["active_batch"] != batch_id:
                    raise HTTPException(409, "流程已变化，请刷新后重试")
                service.batches.set_inputs(record, day, directory / "reports", page)
                import copy

                service._save(
                    copy.deepcopy(service.index), "upload_inputs", request.state.principal.subject
                )
            return service.status()
        except (ValueError, KeyError, OSError, BadZipFile) as exc:
            raise HTTPException(422, str(exc)) from None

    @app.post("/api/shared/months/{month}/template")
    async def template(
        request: Request,
        month: str,
        revision: Annotated[int, Form()],
        template: Annotated[UploadFile, File()],
    ) -> dict[str, Any]:
        path = service.root / "staging" / (secrets.token_hex(16) + ".xlsx")
        try:
            await save(template, path, {".xlsx"})
            return await run_in_threadpool(
                service.manual_month, path, month, revision, request.state.principal.subject
            )
        except (ValueError, KeyError, OSError, BadZipFile) as exc:
            raise HTTPException(422, str(exc)) from None
        finally:
            path.unlink(missing_ok=True)

    @app.get("/api/shared/versions/{version}/{kind}")
    def download(version: str, kind: str) -> FileResponse:
        try:
            path = service.download(version, kind)
        except (ValueError, OSError) as exc:
            raise HTTPException(422, str(exc)) from None
        return FileResponse(path, filename=path.name)
