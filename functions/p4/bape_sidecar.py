"""Private Windows V24 session for the scoped P4 employee agent."""
import argparse
from asyncio import Lock
from contextlib import asynccontextmanager
from http.cookies import SimpleCookie
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets
import sys

import httpx
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool

from .bape_release import verify_release
from .bape_stop_receipts import BapeCollectionStopReceipts, configured_signer


PREFIX = "/api/v1/brands/BAPE/prices/"
MAX_BODY = (10 << 20) + (256 << 10)
READ = re.compile(r"status|captures/[a-f0-9]{32}(/content)?")


def load_release(release):
    """Authenticate the manifest before selecting code. Do not import from the operator's cwd."""
    release = release.absolute()
    if "bape_launch" in sys.modules:
        raise ValueError("BAPE_CLEAN_RELEASE_REQUIRED")
    verified = verify_release(release)
    sys.dont_write_bytecode = True
    # The outer application uses the employee runtime's FastAPI and HTTP client.
    # V24-specific dependencies such as Playwright are provided by its pinned release.
    sys.path.append(str(release / "vendor"))
    spec = importlib.util.spec_from_file_location("bape_launch", release / "bape_launch/__init__.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules["bape_launch"] = module
    spec.loader.exec_module(module)
    if verified.channel == "SYSTEM_CHROME":
        os.environ["BAPE_BROWSER_CHANNEL"] = "chrome"
    else:
        os.environ.pop("BAPE_BROWSER_CHANNEL", None)
        os.environ["PLAYWRIGHT_BROWSERS_PATH"] = str(release / "runtime/browsers")
    return verified


def _matching_site_catalog(inner):
    from bape_launch.catalog_export_browser import CatalogExportBrowser
    from bape_launch.domain import GenerationError

    runtime = inner.state.brands["BAPE"]
    try:
        contract = CatalogExportBrowser(runtime.service.backend)._contract()
    except (OSError, GenerationError):
        return False
    return (contract["store_id"] == runtime.config.store_id and contract.get("container_format") == "ZIP"
            and contract.get("exclusive_operator") is True)


def _json_object(raw):
    try:
        body = json.loads(raw)
        if isinstance(body, dict):
            return body
    except ValueError:
        pass
    raise HTTPException(422, "BAPE_STOP_REQUEST_INVALID")


def create_sidecar(inner, origin, bearer, *, require_site_catalog=False, stop_receipts=None):
    if not isinstance(bearer, str) or not bearer.isascii() or len(bearer) < 32:
        raise ValueError("P4_LOCAL_TOOL_BEARER_REQUIRED")
    @asynccontextmanager
    async def lifespan(app):
        async with inner.router.lifespan_context(inner):
            transport = httpx.ASGITransport(app=inner)
            # Call the login route in process. Do not write a launch file, emit a URL
            # with the one-time key to HTTP client logs, or expose the login route.
            login = httpx.Request("GET", origin + "/login", params={"key": inner.state.launch_key})
            reply = await transport.handle_async_request(login)
            jar = SimpleCookie()
            jar.load(reply.headers.get("set-cookie", ""))
            await reply.aclose()
            if reply.status_code != 303 or "price_session" not in jar:
                raise RuntimeError("V24_PRIVATE_SESSION_UNAVAILABLE")
            async with httpx.AsyncClient(base_url=origin, transport=transport, follow_redirects=False,
                    cookies={"price_session": jar["price_session"].value}, trust_env=False) as client:
                identity = (await client.get("/api/application")).raise_for_status().json()
                if (identity.get("mode") != "LOCAL" or identity.get("business_mode") != "READ_ONLY"
                        or not identity.get("csrf_token") or [b["brand_code"] for b in identity["brands"]] != ["BAPE"]):
                    raise RuntimeError("V24_READ_ONLY_SCOPE_REQUIRED")
                client.headers.update({"Origin": origin, "X-CSRF-Token": identity["csrf_token"]})
                app.state.inner_client = client
                app.state.stop_lock = Lock()
                from .bape_collector import BapeCollector
                runtime = inner.state.brands["BAPE"]
                app.state.collector = BapeCollector(runtime.service.backend, runtime.service.runtime / "p4-captures", runtime.config.store_id)
                if stop_receipts is not None:
                    stop_receipts.collector = app.state.collector
                yield

    app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)

    @app.api_route(PREFIX + "{route:path}", methods=["GET", "POST"])
    async def forward(route: str, request: Request):
        if not secrets.compare_digest(request.headers.get("authorization", "").encode(), ("Bearer " + bearer).encode()):
            raise HTTPException(401, "P4_LOCAL_TOOL_AUTH_REQUIRED")
        if request.headers.get("origin") or request.url.query:
            raise HTTPException(403, "DEVICE_ONLY")
        commands = {"captures", "browser/connect"}
        if stop_receipts is not None:
            commands.add("p4-stop-receipts")
        if ((request.method == "GET" and not READ.fullmatch(route))
                or (request.method == "POST" and route not in commands)):
            raise HTTPException(404, "UNKNOWN_TOOL_ROUTE")
        raw = bytearray()
        limit = 4096 if route == "p4-stop-receipts" else MAX_BODY
        async for part in request.stream():
            if len(raw) + len(part) > limit:
                raise HTTPException(413, "BAPE_TARGET_TOO_LARGE")
            raw.extend(part)
        headers = {h:request.headers[h] for h in ("content-type", "idempotency-key") if h in request.headers}
        async with app.state.stop_lock:
            return await dispatch(request.method, route, bytes(raw), headers)

    async def dispatch(method, route, raw, headers):
        client = app.state.inner_client
        runtime = inner.state.brands["BAPE"]
        if route == "p4-stop-receipts":
            receipt = stop_receipts.receipt(_json_object(raw), runtime.service)
            return Response(json.dumps(receipt), media_type="application/json", headers={"Cache-Control": "no-store"})
        if route == "captures" or route.startswith("captures/"):
            if method == "POST":
                body = _json_object(raw)
                scope = body.pop("p4_execution", None)
                if set(body) != {"task_id"} or headers.get("idempotency-key") != body["task_id"]:
                    raise HTTPException(422, "BAPE_CAPTURE_REQUEST_INVALID")
                ident = body["task_id"]
                if stop_receipts is not None:
                    stop_receipts.bind_collection(scope, ident)
            else:
                ident = route.split("/")[1]
                # A read must never create or start an unbound export.
                state_path = app.state.collector.root / ident / "state.json"
                if not state_path.is_file() or state_path.resolve() != state_path:
                    raise HTTPException(404, "BAPE_CAPTURE_NOT_FOUND")
                if stop_receipts is not None:
                    binding_path = stop_receipts._path(ident)
                    if not binding_path.is_file():
                        raise HTTPException(404, "BAPE_CAPTURE_NOT_FOUND")
                    binding = stop_receipts._read(binding_path)
                    if binding.get("run_id") != ident or binding.get("scope", {}).get("task_id") != ident:
                        raise HTTPException(409, "BAPE_STOP_BINDING_MISMATCH")
                    if (app.state.collector.status(ident)["phase"] != "COMPLETE"
                            and stop_receipts.active != ident):
                        raise HTTPException(409, "BAPE_STOP_BINDING_MISMATCH")
            if route.endswith("/content"):
                content = await run_in_threadpool(app.state.collector.content, ident)
                return Response(content, media_type="application/zip", headers={"Cache-Control": "no-store"})
            service = runtime.service
            def advance():
                if app.state.collector.status(ident)["phase"] == "COMPLETE":
                    return app.state.collector.status(ident)
                if stop_receipts is not None and stop_receipts.close_future is not None:
                    raise ValueError("P4_STOP_NOT_CONFIRMED")
                if service.connection["state"] == "NOT_CONNECTED":
                    service._connect()
                return app.state.collector.step(ident)
            try:
                value = await run_in_threadpool(lambda: service.pool.submit(advance).result())
            except ValueError as exc:
                raise HTTPException(422, "BAPE_CAPTURE_REQUEST_INVALID") from exc
            return Response(json.dumps(value), media_type="application/json", headers={"Cache-Control": "no-store"})
        if route == "browser/connect" and stop_receipts is not None and (stop_receipts.active is not None or stop_receipts.close_future is not None):
            raise HTTPException(409, "P4_STOP_NOT_CONFIRMED")
        if require_site_catalog and method == "POST":
            status = await client.get(PREFIX + "status")
            if status.status_code == 401:
                raise HTTPException(503, "V24_SESSION_EXPIRED_RESTART_SIDECAR")
            if not status.is_success or not await run_in_threadpool(_matching_site_catalog, inner):
                raise HTTPException(503, "BAPE_SITE_CATALOG_NOT_READY")
        response = await client.request(method, PREFIX + route, content=raw, headers=headers)
        if response.status_code == 401:
            raise HTTPException(503, "V24_SESSION_EXPIRED_RESTART_SIDECAR")
        if route == "status" and response.is_success and (require_site_catalog or stop_receipts is not None):
            payload = response.json()
            if require_site_catalog and not await run_in_threadpool(_matching_site_catalog, inner):
                for capability in ("catalog_export_verification", "catalog_export_adjustment_preview"):
                    payload["capabilities"][capability] = False
                payload["catalog_export"] = {"available": False, "contract_version": None,
                                             "blockers": ["BAPE_SITE_CATALOG_NOT_READY"]}
            if stop_receipts is not None:
                payload["capabilities"]["p4_stop_proof"] = True
                payload["p4_stop_proof_brand_id"] = stop_receipts.brand
            payload["capabilities"]["catalog_export_collection"] = not require_site_catalog or await run_in_threadpool(_matching_site_catalog, inner)
            payload["capabilities"]["catalog_export_verification"] = False
            return Response(content=json.dumps(payload), media_type="application/json",
                            headers={"Cache-Control": "no-store"})
        if route == "status" and response.is_success:
            payload = response.json()
            payload["capabilities"]["catalog_export_collection"] = True
            payload["capabilities"]["catalog_export_verification"] = False
            payload["capabilities"]["p4_stop_proof"] = False
            return Response(json.dumps(payload), media_type="application/json", headers={"Cache-Control": "no-store"})
        return Response(content=response.content, status_code=response.status_code, headers={
            "Content-Type":response.headers.get("content-type","application/octet-stream"), "Cache-Control":"no-store"})
    return app


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--release", type=Path, required=True)
    parser.add_argument("--state-dir", type=Path, required=True)
    parser.add_argument("--shop-id", required=True)
    parser.add_argument("--shop-name", required=True)
    parser.add_argument("--port", type=int, default=18769)
    args = parser.parse_args()
    if os.name != "nt" or not 1 <= args.port <= 65535:
        parser.error("Windows and a valid loopback port are required")
    state = args.state_dir.absolute()
    release = args.release.absolute()
    if (state != state.resolve() or state == Path(state.anchor) or state.is_relative_to(release)
            or release.is_relative_to(state)):
        raise ValueError("BAPE_DEDICATED_STATE_REQUIRED")
    bearer = os.environ.pop("P4_LOCAL_TOOL_BEARER")
    for name in ("P4_DEVICE_BEARER", "OPS_BUSINESS_CORE_WORKLOAD_SECRET"):
        os.environ.pop(name, None)
    verified = load_release(release)
    signer = configured_signer(os.environ.get("P4_BAPE_STOP_SIGNER_JSON"), args.shop_id, bearer)
    if signer is not None and not verified.require_site_catalog:
        raise ValueError("BAPE_STOP_APPROVED_RELEASE_REQUIRED")
    from bape_launch.brand_runtime import BrandConfig
    from bape_launch.browser_session import exclusive_process_lock
    from bape_launch.price_app import ApplicationConfig, create_app
    import uvicorn
    state.mkdir(parents=True, exist_ok=True)
    marker = state / "p4-bape-sidecar.json"
    lock = state / "sidecar.lock"
    with exclusive_process_lock(lock):
        expected = {"shop_id": args.shop_id, "mode": "COLLECTOR_ONLY_V1"}
        if signer is not None:
            expected.update(portable_brand_id=signer[0])
        if marker.exists():
            if marker.resolve() != marker or json.loads(marker.read_text("utf8")) != expected:
                raise ValueError("BAPE_SIDECAR_STATE_SCOPE_MISMATCH")
        elif any(path != lock for path in state.iterdir()):
            raise ValueError("BAPE_FRESH_STATE_DIR_REQUIRED")
        else:
            with marker.open("x", encoding="utf8") as handle:
                json.dump(expected, handle)
        stops = BapeCollectionStopReceipts(state / "p4-stop-receipts", args.shop_id, signer) if signer else None
        cfg = ApplicationConfig(host="127.0.0.1", port=args.port, deployment_mode="LOCAL", instance_id="p4-bape",
            session_ttl_seconds=86400, log_dir=state/"logs", brands=[BrandConfig(brand_code="BAPE",
            store_id=args.shop_id, store_name=args.shop_name, runtime=state/"runtime")])
        inner = create_app(cfg)
        sidecar = create_sidecar(inner, f"http://127.0.0.1:{args.port}", bearer,
                                 require_site_catalog=verified.require_site_catalog, stop_receipts=stops)
        uvicorn.run(sidecar, host="127.0.0.1", port=args.port, access_log=False)


if __name__ == "__main__":
    main()
