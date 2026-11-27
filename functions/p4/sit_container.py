"""Route separately authorized business apps from the shared SIT listener."""

from __future__ import annotations

import json
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
from time import monotonic, sleep

import httpx
from starlette.responses import JSONResponse

from platform_task_workspace import TaskWorkspaceClient

from .core_service_files import configured_workload_secret


class SharedApplications:
    def __init__(self, biore_review, *, review_pilots=None, daily_report=None, portable_stop_proof=None):
        self.biore_review = biore_review
        self.review_pilots = review_pilots
        self.daily_report = daily_report
        self.portable_stop_proof = portable_stop_proof

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            path = scope["path"]
            if path == "/api/health" and scope["method"] == "GET" and self.portable_stop_proof is not None:
                return await JSONResponse(
                    {"status": "ok", "service": "p4", "portable_stop_proof": self.portable_stop_proof},
                    headers={"Cache-Control": "no-store"},
                )(scope, receive, send)
            if path.startswith("/api/p4/v1/"):
                if self.review_pilots is not None:
                    return await self.review_pilots(scope, receive, send)
                if self.daily_report is not None:
                    return await JSONResponse({"detail": "P4_PILOTS_NOT_CONFIGURED"}, 503)(scope, receive, send)
            if path.startswith("/p1/") or path == "/api/p1/v1/task-metrics/summary":
                if self.daily_report is None:
                    return await JSONResponse({"detail": "P1_PILOT_NOT_CONFIGURED"}, 503)(scope, receive, send)
                return await self.daily_report(scope, receive, send)
        return await self.biore_review(scope, receive, send)


def _stop(process: subprocess.Popen) -> None:
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def first_pilots_profile(base: dict, raw: str) -> dict:
    try:
        pilots = json.loads(raw)
    except ValueError as error:
        raise ValueError("INVALID_FIRST_PILOTS_CONFIG") from error
    if not isinstance(pilots, dict) or not pilots or set(pilots) - {"review_pilots", "daily_report"}:
        raise ValueError("INVALID_FIRST_PILOTS_CONFIG")
    if "review_pilots" in pilots and (
        not isinstance(pilots["review_pilots"], list) or not pilots["review_pilots"]
    ):
        raise ValueError("INVALID_FIRST_PILOTS_CONFIG")
    if "daily_report" in pilots:
        daily = pilots["daily_report"]
        if not isinstance(daily, dict) or set(daily) != {"brand_id", "application_id"} or (
            daily["application_id"] != "p1-biore-daily-report"
        ) or not isinstance(daily["brand_id"], str) or not re.fullmatch(
            r"[A-Za-z0-9_-]{1,128}", daily["brand_id"],
        ):
            raise ValueError("INVALID_FIRST_PILOTS_CONFIG")
        pilots["daily_report"] = {
            **daily, "core_origin": base["biore_archive_core_origin"],
            "config_root": "/app/biore/config",
        }
    return {**base, **pilots}


def configured_pilot_workspaces(pilots, service, biore_bearer):
    if not isinstance(pilots, list) or not pilots:
        raise ValueError("INVALID_P4_WORKSPACE_SCOPES")
    credentials = {service.workload_bearer(), biore_bearer}
    credential_names = {}
    clients = {}
    for pilot in pilots:
        scope = pilot["brand_id"], pilot["application_id"]
        name = pilot.get("workspace_secret_env")
        if not isinstance(name, str) or not re.fullmatch(
            r"OPS_P4_[A-Z0-9_]{1,48}_WORKSPACE_SECRET", name,
        ):
            raise ValueError("INVALID_P4_WORKSPACE_SCOPES")
        if scope in clients:
            if name != credential_names[scope]:
                raise ValueError("INVALID_P4_WORKSPACE_SCOPES")
            continue
        secret = configured_workload_secret(name, "P4_WORKSPACE_SECRET_MISSING_OR_INVALID")
        if secret in credentials:
            raise ValueError("P4_WORKSPACE_SECRET_REUSE")
        credentials.add(secret)
        credential_names[scope] = name
        clients[scope] = TaskWorkspaceClient(
            service.http, "P4", scope[1], scope[0], lambda value=secret: value,
        )
    return clients


def portable_proof_readiness(pilots, verifier):
    """Summarize verifier coverage for validated pilot scopes without exposing them."""
    readiness = {}
    for brand in ("ANF", "HCO", "BAPE"):
        scopes = [pilot for pilot in pilots if pilot["brand"] == brand]
        readiness[brand.lower()] = bool(scopes and verifier and all(verifier.supports(pilot) for pilot in scopes))
    return readiness


def start_daily_report(public_origin: str, settings: dict, resources):
    """Use a distinct Python environment and a loopback-only P1 worker."""
    scratch = resources.enter_context(TemporaryDirectory(prefix="ops-p1-scratch-"))
    routes_file = settings.get("routes_file")
    if routes_file is None:
        routes_file = str(Path(scratch) / "routes.json")
        Path(routes_file).write_text(json.dumps([{
            "brand_id": settings["brand_id"],
            "application_id": settings["application_id"],
            "upstream": "http://127.0.0.1:8002",
            "frontend": "/app/biore/frontend",
        }]), encoding="utf-8")
    env = {
        "P1_MODE": "core",
        "P1_WORKSPACE_STORAGE": "core",
        "P1_PUBLIC_ORIGIN": public_origin,
        "P1_CORE_ORIGIN": settings["core_origin"],
        "P1_BRAND_ID": settings["brand_id"],
        "P1_APPLICATION_ID": settings["application_id"],
        "P1_STATE_DIR": scratch,
        "P1_ROUTES_FILE": routes_file,
        "BIORE_CONFIG_ROOT": settings["config_root"],
    }
    if not Path(env["P1_STATE_DIR"]).is_absolute() or not Path(env["BIORE_CONFIG_ROOT"]).is_absolute():
        raise ValueError("P1 pilot runtime paths must be absolute")
    from p1_platform.gateway import create_app

    for key, value in env.items():
        os.environ[key] = value
    gateway = create_app()
    child_env = {
        name: value for name, value in os.environ.items()
        if not name.startswith("OPS_P4_") and name != "OPS_BUSINESS_CORE_WORKLOAD_SECRET"
    }
    child_env.update(env, PYTHONPATH=os.pathsep.join(["/app", "/app/biore/src"]))
    process = subprocess.Popen([
        "/opt/p1-python/bin/python3", "-m", "uvicorn", "biore_daily_report.web.app:create_app",
        "--factory", "--host", "127.0.0.1", "--port", "8002", "--no-access-log",
    ], env=child_env)
    resources.callback(_stop, process)
    deadline = monotonic() + 20
    with httpx.Client(timeout=1, trust_env=False) as client:
        while process.poll() is None and monotonic() < deadline:
            try:
                response = client.get("http://127.0.0.1:8002/api/health")
                if response.status_code == 200:
                    payload = response.json()
                    if isinstance(payload, dict) and payload.get("status") == "ok":
                        return gateway
            except (httpx.RequestError, ValueError):
                pass
            sleep(0.2)
    raise RuntimeError("P1_DAILY_REPORT_WORKER_NOT_READY")
