from __future__ import annotations

import asyncio
import hashlib
import json
import os
import secrets
from weakref import WeakValueDictionary
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, date
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Annotated, Any

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile, status
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, Response

from .. import __version__
from ..application.business_experience import failure_notice
from .auth import AuthSettings, PortalAuth, Principal
from .batch_routes import install_batch_routes
from .batches import BatchService
from .collection import ARTIFACTS, CollectionService, load_collection_config
from .extension_package import EXTENSION_VERSION, build_extension
from .jobs import JobManager, JobRecord, PipelineRunner, SubmissionConflict
from .shared_reports import SharedReportService
from .shared_routes import install_shared_routes
from .task_metrics import TASK_METRICS_PATH, install_task_metrics
from .tunnel_auth import CSRF_COOKIE, TunnelAuth, TunnelLogin

PACKAGE_ROOT = Path(__file__).resolve().parent
DEFAULT_DATA_ROOT = Path(os.environ.get("BIORE_DATA_ROOT", "web_data"))
MAX_FILE_BYTES = 100 * 1024 * 1024
CORE_LOGIN = "/api/core/v1/auth/login"
CORE_CSRF_COOKIE = "__Host-ops-core-csrf"


def _core_action(path: str, method: str) -> str:
    read = method in {"GET", "HEAD", "OPTIONS"}
    if path.startswith("/api/shared"):
        if not read or path.startswith((
            "/api/shared/maintenance/", "/api/shared/catalog/", "/api/shared/recovery"
        )):
            return "manage"
    return "view" if read or path.endswith("/access-authorizations") else "execute"


def _check_core_route(path: str) -> None:
    if path.startswith(("/api/collector", "/api/batch-collector", "/api/collections")):
        raise HTTPException(503, "等待 Core 员工执行端接入，请使用文件制作")
    if path.startswith(("/api/auth/", "/api/extensions/")):
        raise HTTPException(404, "当前部署使用 Core 登录及执行资源")
    if path.startswith("/api/shared/") and (
        "/exceptions" in path or path.startswith((
            "/api/shared/versions/", "/api/shared/weekly/candidate", "/api/shared/catalog/template"
        ))
    ):
        raise HTTPException(503, "共享文件等待 Core 发布与下载授权接入")


def _job_payload(
    manager: JobManager, job_id: str, owner: str, public_path: str = ""
) -> dict[str, Any]:
    record = manager.get(job_id)
    if record is None or record.owner_id != owner:
        raise HTTPException(status_code=404, detail="任务不存在")
    return _record_payload(record, public_path)


def _record_payload(record: JobRecord, public_path: str) -> dict[str, Any]:
    job_id = record.job_id
    payload = record.to_json()
    payload.pop("owner_id", None)
    payload.pop("files", None)
    if record.dictionary:
        payload["dictionary"] = {key: record.dictionary[key] for key in
                                 ("report", "catalog_version", "catalog_sha256")
                                 if record.dictionary.get(key)}
    else:
        payload.pop("dictionary", None)
    payload["collection"] = (
        {
            "received": sorted(record.collection.get("artifacts", {})),
            "expires_at": record.collection.get("expires_at"),
        }
        if record.collection
        else None
    )
    payload["downloads"] = {
        key: f"{public_path}/api/runs/{job_id}/files/{key}"
        for key in record.files
        if not (record.batch_id and (public_path or key == "report"))
    }
    return payload


async def _save_upload(
    upload: UploadFile, target: Path, allowed: set[str], *, max_bytes: int = MAX_FILE_BYTES,
    checksums: list[tuple[str, str]] | None = None,
) -> None:
    suffix = Path(upload.filename or "").suffix.lower()
    if suffix not in allowed:
        raise HTTPException(
            status_code=400,
            detail=f"{upload.filename or '未命名文件'} 类型不支持",
        )
    target.parent.mkdir(parents=True, exist_ok=True)
    total = 0
    digest = hashlib.sha256() if checksums is not None else None
    try:
        with target.open("xb") as handle:
            while chunk := await upload.read(1024 * 1024):
                total += len(chunk)
                if total > max_bytes:
                    raise HTTPException(
                        status_code=413, detail=f"单个文件不能超过{max_bytes // 1024 // 1024}MB"
                    )
                handle.write(chunk)
                if digest is not None:
                    digest.update(chunk)
    except BaseException:
        target.unlink(missing_ok=True)
        raise
    finally:
        await upload.close()
    if total == 0:
        target.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail="上传文件不能为空")
    if checksums is not None and digest is not None:
        checksums.append((target.name, digest.hexdigest()))


def create_app(
    data_root: Path | None = None,
    *,
    runner: PipelineRunner | None = None,
    auth_settings: AuthSettings | None = None,
    collection_config: dict[str, Any] | None = None,
    auth: PortalAuth | TunnelAuth | None = None,
) -> FastAPI:
    boundary = None
    if os.getenv("P1_MODE", "standalone") != "standalone":
        from p1_platform import CoreBoundary

        boundary = CoreBoundary.from_environment()
        if boundary is None:
            raise RuntimeError("不支持的 P1_MODE")
        if data_root is not None:
            raise RuntimeError("Core 模式仅使用平台分配的数据目录")
        if boundary.workspace is not None:
            from .core_daily import create_core_daily_app

            return create_core_daily_app(boundary, runner, _save_upload, _record_payload)
    settings = auth_settings or AuthSettings.environment()
    identity = auth or (TunnelAuth(settings) if settings.mode == "tunnel" else PortalAuth(settings))
    root = data_root or DEFAULT_DATA_ROOT
    if boundary is not None:
        root = (boundary.state_dir / "biore").resolve()
        if root.parent != boundary.state_dir:
            raise RuntimeError("碧柔数据目录超出 Core 应用范围")
    manager = JobManager(root, runner=runner)
    collector = CollectionService(manager, collection_config or load_collection_config())
    public_path = f"/p1/{boundary.brand_id}/{boundary.application_id}" if boundary else ""
    batches = BatchService(manager, collector, file_only=boundary is not None, public_path=public_path)
    shared = SharedReportService(batches)
    if boundary is not None:
        def queue_core_audit(record):
            if record.state == "succeeded" and record.owner_id and record.finished_at:
                stamp = record.finished_at.astimezone(UTC).isoformat().replace("+00:00", "Z")
                boundary.queue_report_audit(record.job_id, record.owner_id, stamp)

        manager.listeners.append(queue_core_audit)

    def job_payload(job_id: str, owner: str) -> dict[str, Any]:
        return _job_payload(manager, job_id, owner, public_path)

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        yield
        manager.shutdown()

    app = FastAPI(
        title="碧柔日报自动化",
        version=__version__,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        lifespan=lifespan,
    )
    app.state.job_manager = manager
    app.state.collection_service = collector
    app.state.batch_service = batches
    app.state.shared_service = shared
    if boundary is not None:
        install_task_metrics(app, manager, boundary.brand_id, boundary.application_id)

    @app.exception_handler(HTTPException)
    async def business_exception(request: Request, exc: HTTPException) -> JSONResponse:
        detail = exc.detail if isinstance(exc.detail, str) else str(exc.detail)
        technical = any(
            token in detail
            for token in (
                "Traceback",
                "Permission",
                "哈希",
                "未找到重算",
                "维护人员",
                "sqlite",
                "C:\\",
                "/data/",
            )
        )
        notice = (
            failure_notice(detail)
            if technical
            else {
                "summary": detail,
                "owner": "business",
                "next_action": {"label": "查看提示", "action": "review"},
            }
        )
        if technical and request.url.path.startswith("/api/shared"):
            key = hashlib.sha256((request.url.path + detail).encode()).hexdigest()[:24]
            manager.store.save(
                "maintenance_items",
                key,
                {
                    "id": key,
                    **notice,
                    "status": "pending",
                    "detail": detail,
                    "request_path": request.url.path,
                },
            )
        return JSONResponse(
            {"detail": exc.detail, "notice": notice},
            status_code=exc.status_code,
            headers=exc.headers,
        )

    @app.middleware("http")
    async def protect(request: Request, call_next: Any) -> Any:
        try:
            path = request.url.path.rstrip("/")
            if boundary is not None and path not in {"/api/health", TASK_METRICS_PATH}:
                actor = await boundary.authorize(request, _core_action(path, request.method))
                request.state.p1_actor = actor
                request.state.principal = Principal(actor.employee_id, actor.employee_id, "")
                _check_core_route(path)
            elif boundary is None and request.url.path.startswith("/api/") and request.url.path not in {
                "/api/health",
                "/api/public-config",
                "/api/auth/login",
            }:
                if request.url.path.startswith("/api/batch-collector/"):
                    batches.authorize(
                        request.url.path.split("/")[3], request.headers.get("authorization", "")
                    )
                elif request.url.path.startswith("/api/collector/"):
                    # This capability can access only its own collection endpoints.
                    job_id = request.url.path.split("/")[3]
                    collector.authorize(job_id, request.headers.get("authorization", ""))
                else:
                    principal = await run_in_threadpool(identity.authenticate, request)
                    request.state.principal = principal
                    if request.method in {"POST", "PUT", "PATCH", "DELETE"}:
                        identity.verify_write(request, principal)
        except HTTPException as exc:
            return JSONResponse(
                {"detail": exc.detail}, status_code=exc.status_code, headers=exc.headers
            )
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        return response

    @app.get("/portal", include_in_schema=False)
    def return_to_portal() -> RedirectResponse:
        return RedirectResponse(
            CORE_LOGIN if boundary else identity.settings.login_url, status_code=303
        )

    @app.post("/api/auth/login")
    def tunnel_login(request: Request, response: Response, supplied: TunnelLogin) -> dict[str, str]:
        if not isinstance(identity, TunnelAuth):
            raise HTTPException(404, "当前部署不使用独立验收登录")
        return identity.login(request, response, supplied)

    @app.post("/api/auth/logout", status_code=204)
    def tunnel_logout(request: Request, response: Response) -> None:
        if not isinstance(identity, TunnelAuth):
            raise HTTPException(404, "当前部署不使用独立验收登录")
        identity.logout(request, response)

    @app.get("/api/public-config")
    def public_config() -> dict[str, Any]:
        required = {"I1", "I2", "I3", "I4", "P1", "P2", "P3"}
        missing = sorted(
            code
            for code in required
            if not collector.config.get("sources", {}).get(code, {}).get("verified")
        )
        ready = bool(
            collector.config.get("verified") and collector.config.get("shop_id") and not missing
        )
        if boundary is not None:
            return {
                "login_url": CORE_LOGIN,
                "csrf_cookie_name": CORE_CSRF_COOKIE,
                "mode": "core",
                "collection_ready": False,
                "unverified_sources": missing,
                "extension_version": EXTENSION_VERSION,
                "supports_formula_preservation": True,
                "supports_legacy_formula_repairs": True,
                "transport": "server",
                "extension_download": None,
            }
        return {
            "login_url": (
                "/login.html" if isinstance(identity, TunnelAuth) else identity.settings.login_url
            ),
            "csrf_cookie_name": CSRF_COOKIE if isinstance(identity, TunnelAuth) else "portal_csrf",
            "mode": identity.settings.mode,
            "collection_ready": ready,
            "unverified_sources": missing,
            "extension_version": EXTENSION_VERSION,
            "supports_formula_preservation": True,
            "supports_legacy_formula_repairs": True,
            "transport": "server",
            "extension_download": "/api/extensions/download",
        }

    @app.get("/api/extensions/download")
    def extension_download() -> Response:
        try:
            package = build_extension(
                identity.settings.public_origin,
                allowed_http_origin=identity.settings.allowed_http_origin,
            )
        except (OSError, ValueError, KeyError):
            raise HTTPException(503, "插件安装包尚未配置，请联系维护人员") from None
        return Response(
            package,
            media_type="application/zip",
            headers={
                "Content-Disposition": (
                    f'attachment; filename="biore-collector-{EXTENSION_VERSION}.zip"'
                ),
            },
        )

    @app.get("/api/session")
    def session(request: Request) -> dict[str, str]:
        return {"username": request.state.principal.username}

    @app.get("/api/health")
    def health() -> dict[str, str]:
        return {"status": "ok", "mode": "chrome_collection"}

    @app.get("/api/runs")
    def list_runs(request: Request) -> list[dict[str, Any]]:
        owner = request.state.principal.subject
        return [
            job_payload(record.job_id, owner)
            for record in [
                item for item in manager.list() if item.owner_id == owner and not item.batch_id
            ][:20]
        ]

    dictionary_mode = os.environ.get("BIORE_CORE_DICTIONARY_ENABLED", "0")
    if dictionary_mode not in {"0", "1"} or (dictionary_mode == "1" and boundary is None):
        raise ValueError("BIORE_CORE_DICTIONARY_ENABLED 需使用 Core 模式并配置为 0 或 1")
    dictionary_locks = WeakValueDictionary()

    async def resolve_dictionary(job_id: str, request: Request) -> JobRecord:
        import yaml
        from p1_platform.dictionary import DictionaryPending, read_dictionary
        from ..application.pipeline import CONFIG_ROOT
        from ..application.task_dictionary import local_bindings, select_aliases

        job_payload(job_id, request.state.principal.subject)
        async with dictionary_locks.setdefault(job_id, asyncio.Lock()):
            record = manager.get(job_id)
            if record.state != "awaiting_dictionary":
                return record
            state = record.dictionary.copy()
            try:
                report = state.get("report") or os.environ.get("BIORE_CORE_DICTIONARY_REPORT", "").strip()
                if not report:
                    raise DictionaryPending("等待已登记的精确 report 名称")
                bindings = state.get("bindings") or local_bindings()
                state["report"] = report
                catalog = await read_dictionary(boundary, request, job_id, report, state.get("catalog_version"))
                contract = yaml.safe_load((CONFIG_ROOT / "input_contracts.yaml").read_text(encoding="utf-8"))["i1_core_daily"]
                aliases = select_aliases(catalog, report, bindings,
                                         set(contract["field_types"]) | set(contract["required_headers"]))
                if state.get("catalog_version") and (catalog["catalog_sha256"] != state["catalog_sha256"]
                                                     or aliases != state["aliases"]):
                    raise DictionaryPending("字典历史版本摘要或映射与任务记录不符")
                state.update(bindings=bindings, catalog_version=catalog["catalog_version"], catalog_sha256=catalog["catalog_sha256"],
                             aliases=aliases)
                return manager.queue_dictionary_job(job_id, state)
            except DictionaryPending as exc:
                manager.update_collection(job_id, dictionary=state, error=str(exc))
                return record

    @app.post("/api/runs", status_code=status.HTTP_202_ACCEPTED)
    async def create_run(
        request: Request,
        report_date: Annotated[str, Form()],
        template: Annotated[UploadFile, File()],
        page_input: Annotated[UploadFile, File()],
        inputs: Annotated[list[UploadFile], File()],
    ) -> dict[str, object]:
        try:
            parsed_date = date.fromisoformat(report_date)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="日期必须为YYYY-MM-DD") from exc
        if len(inputs) != 4:
            raise HTTPException(status_code=400, detail="必须上传且只能上传4份后台导出文件")

        keys = request.headers.getlist("Idempotency-Key")
        if len(keys) > 1 or (keys and not (0 < len(keys[0]) <= 128 and keys[0].strip() == keys[0])):
            raise HTTPException(400, "提交标识必须是单个非空值，最长128个字符")
        key = keys[0] if keys else None
        checksums: list[tuple[str, str]] | None = [] if key else None
        owner = request.state.principal.subject
        staging = manager.data_root / "staging"
        staging.mkdir(exist_ok=True)
        with TemporaryDirectory(dir=staging) as temporary:
            upload_dir = Path(temporary) / "uploads"
            await _save_upload(
                template, upload_dir / "template.xlsx", {".xlsx"}, checksums=checksums
            )
            page_suffix = Path(page_input.filename or "").suffix.lower()
            page_name = "page_input" + page_suffix
            await _save_upload(
                page_input, upload_dir / page_name, {".xlsx", ".json"}, checksums=checksums
            )
            for index, upload in enumerate(inputs, start=1):
                suffix = Path(upload.filename or "").suffix.lower()
                target = upload_dir / "inputs" / f"input_{index}{suffix}"
                await _save_upload(upload, target, {".xls", ".xlsx"}, checksums=checksums)

            fingerprint = None
            if checksums is not None:
                manifest = json.dumps([parsed_date.isoformat(), checksums]).encode()
                fingerprint = hashlib.sha256(manifest).hexdigest()

            def submit() -> JobRecord:
                with collector.lock:
                    return manager.submit_upload(
                        parsed_date,
                        owner,
                        upload_dir,
                        page_name,
                        key,
                        fingerprint,
                        collector.shared_admission,
                        os.environ.get("BIORE_CORE_DICTIONARY_REPORT", "").strip() if dictionary_mode == "1" else None,
                    )

            try:
                record = await run_in_threadpool(submit)
            except SubmissionConflict as exc:
                raise HTTPException(409, str(exc)) from None
        if record.state == "awaiting_dictionary":
            record = await resolve_dictionary(record.job_id, request)
        return _record_payload(record, public_path)

    if boundary is not None:
        @app.post("/api/runs/{job_id}/dictionary/resume")
        async def resume_dictionary(job_id: str, request: Request) -> dict:
            return _record_payload(await resolve_dictionary(job_id, request), public_path)

    @app.post("/api/collections", status_code=202)
    async def create_collection(
        request: Request,
        report_date: Annotated[date, Form()],
        template: Annotated[UploadFile | None, File()] = None,
    ) -> dict[str, Any]:
        temporary: Path | None = None
        try:
            if template:
                staging = manager.data_root / "staging"
                temporary = staging / (secrets.token_hex(16) + ".xlsx")
                await _save_upload(template, temporary, {".xlsx"})
                template_path = temporary
            else:
                template_path = Path(os.getenv("BIORE_TEMPLATE", "__not_configured__"))
            record, token = collector.create(
                report_date,
                request.state.principal.subject,
                template_path,
            )
        finally:
            if temporary:
                temporary.unlink(missing_ok=True)
        payload = job_payload(record.job_id, request.state.principal.subject)
        payload["collector_token"] = token
        return payload

    @app.get("/api/collector/{job_id}")
    def collector_status(job_id: str, request: Request) -> dict[str, Any]:
        record = collector.authorize(job_id, request.headers.get("authorization", ""))
        return {
            "job_id": job_id,
            "report_date": record.report_date.isoformat(),
            "state": record.state,
            "config": collector.config,
            "received": sorted(record.collection["artifacts"]),
            "recollect_sources": record.collection.get("recollect_sources", []),
        }

    @app.put("/api/collector/{job_id}/artifacts/{code}")
    async def receive_artifact(
        job_id: str,
        code: str,
        request: Request,
        file: Annotated[UploadFile, File()],
    ) -> dict[str, str]:
        if code not in ARTIFACTS or code == "corrections":
            raise HTTPException(400, "未知来源代码")
        temporary = manager.job_dir(job_id) / "staging" / (secrets.token_hex(16) + ARTIFACTS[code])
        try:
            await _save_upload(file, temporary, {ARTIFACTS[code]})
            await run_in_threadpool(
                collector.commit,
                job_id,
                request.headers.get("authorization", ""),
                code,
                temporary,
                file.filename or "",
            )
        finally:
            temporary.unlink(missing_ok=True)
        return {"status": "received", "code": code}

    @app.post("/api/collector/{job_id}/finish", status_code=202)
    def finish_collection(job_id: str, request: Request) -> dict[str, str]:
        collector.finish(job_id, request.headers.get("authorization", ""))
        return {"status": "queued", "job_id": job_id}

    @app.post("/api/collector/{job_id}/export-slot")
    def export_slot(job_id: str, request: Request) -> dict[str, int]:
        return collector.reserve_export(job_id, request.headers.get("authorization", ""))

    @app.post("/api/collector/{job_id}/normalize")
    def normalize_collection(job_id: str, request: Request) -> dict[str, str]:
        collector.normalize(job_id, request.headers.get("authorization", ""))
        return {"status": "normalized"}

    @app.post("/api/collector/{job_id}/shopping")
    def shopping_collection(job_id: str, request: Request) -> dict[str, Any]:
        return collector.shopping(job_id, request.headers.get("authorization", ""))

    @app.post("/api/collector/{job_id}/fail")
    def fail_collection(
        job_id: str,
        request: Request,
        error: Annotated[str, Form(max_length=500)] = "",
    ) -> dict[str, str]:
        with collector.lock:
            record = collector.authorize(job_id, request.headers.get("authorization", ""))
            manager.update_collection(
                job_id,
                state="failed",
                error=error or "插件采集停止，请在插件中查看原因并新建任务",
                collection={**record.collection, "token_hash": ""},
            )
        return {"status": "failed"}

    @app.post("/api/runs/{job_id}/cancel")
    def cancel_collection(job_id: str, request: Request) -> dict[str, Any]:
        with collector.lock:
            job_payload(job_id, request.state.principal.subject)
            record = manager.get(job_id)
            assert record is not None
            if record.state not in {"awaiting_login", "collecting"}:
                raise HTTPException(409, "当前任务无法取消")
            manager.update_collection(
                job_id,
                state="cancelled",
                collection={
                    **record.collection,
                    "token_hash": "",
                },
            )
        return job_payload(job_id, request.state.principal.subject)

    @app.get("/api/runs/{job_id}")
    def get_run(job_id: str, request: Request) -> dict[str, Any]:
        return job_payload(job_id, request.state.principal.subject)

    def _result_path(job_id: str, kind: str, request: Request) -> Path:
        job_payload(job_id, request.state.principal.subject)
        record = manager.get(job_id)
        if record is None:
            raise HTTPException(status_code=404, detail="任务不存在")
        if record.batch_id and (boundary is not None or kind == "report"):
            raise HTTPException(404, "请在全部日期通过校验后下载批次日报")
        allowed_root = manager.job_dir(job_id)
        path_text = record.files.get(kind)
        if path_text is not None:
            path = Path(path_text).resolve()
        elif boundary is not None:
            paths = {
                "source-template": "uploads/template.xlsx",
                "source-page": "uploads/page_input.*",
                **{f"source-input-{index}": f"uploads/inputs/input_{index}.*" for index in range(1, 5)},
            }
            matches = list(allowed_root.glob(paths[kind])) if kind in paths else []
            if len(matches) != 1:
                raise HTTPException(404, "文件不存在")
            path = matches[0].resolve()
        else:
            raise HTTPException(404, "文件尚未生成")
        if not path.is_relative_to(allowed_root) or not path.is_file():
            raise HTTPException(status_code=404, detail="文件不存在")
        return path

    @app.get("/api/runs/{job_id}/files/{kind}")
    async def download(
        job_id: str, kind: str, request: Request, authorization_id: str | None = None
    ) -> Response:
        path = _result_path(job_id, kind, request)
        if boundary is not None:
            if not authorization_id:
                raise HTTPException(403, "请先申请 Core 下载授权")
            return await boundary.files.download(
                request, request.state.p1_actor, job_id, kind, authorization_id
            )
        return FileResponse(path, filename=path.name)

    if boundary is not None:

        @app.post("/api/runs/{job_id}/files/{kind}/publish")
        async def publish(job_id: str, kind: str, request: Request) -> Any:
            path = _result_path(job_id, kind, request)
            return await boundary.files.publish(request, request.state.p1_actor, job_id, kind, path)

        @app.post("/api/runs/{job_id}/files/{kind}/access-authorizations")
        async def authorize_download(job_id: str, kind: str, request: Request) -> Any:
            _result_path(job_id, kind, request)
            return await boundary.files.authorize_download(
                request, request.state.p1_actor, job_id, kind
            )

    install_batch_routes(app, batches, _save_upload, boundary=boundary)
    install_shared_routes(app, shared, _save_upload)
    return app
