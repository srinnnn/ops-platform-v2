"""Same-origin entry point for Core and the three isolated P1 services."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import quote, urlsplit

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, StreamingResponse

from .boundary import CoreBoundary, origin

TASK_METRICS_PATH = "api/p1/v1/task-metrics/summary"

REQUEST_HEADERS = {
    b"accept", b"accept-encoding", b"content-type", b"content-length", b"cookie",
    b"origin", b"referer", b"x-csrf-token", b"idempotency-key", b"operation-id", b"if-none-match",
    b"if-modified-since", b"range", b"last-event-id",
}
HOP_HEADERS = {
    b"connection", b"keep-alive", b"proxy-authenticate", b"proxy-authorization",
    b"te", b"trailer", b"transfer-encoding", b"upgrade",
}


@dataclass(frozen=True)
class Route:
    boundary: CoreBoundary
    upstream: str
    frontend: Path | None


def load_routes(config: Path, core: str, public: str, state_root: Path) -> dict[tuple[str, str], Route]:
    items = json.loads(config.read_text(encoding="utf-8"))
    if not isinstance(items, list) or not items:
        raise ValueError("P1 routes must be a nonempty list")
    routes = {}
    for item in items:
        key = item["brand_id"], item["application_id"]
        if key in routes:
            raise ValueError("Duplicate P1 route")
        upstream = origin(item["upstream"], internal=True)
        if urlsplit(upstream).hostname not in {"127.0.0.1", "::1", "localhost"}:
            raise ValueError("P1 upstreams must bind to loopback")
        frontend = Path(item["frontend"]).resolve() if item.get("frontend") else None
        if frontend and not (frontend / "index.html").is_file():
            raise ValueError("Configured P1 frontend has no index.html")
        boundary = CoreBoundary(core, public, *key, state_root, authorization_only=True)
        routes[key] = Route(boundary, upstream, frontend)
    if len({r.upstream for r in routes.values()}) != len(routes):
        raise ValueError("Each configured brand/application requires an isolated worker")
    return routes


def create_app() -> FastAPI:
    core = origin(os.environ["P1_CORE_ORIGIN"], internal=True)
    public = origin(os.environ["P1_PUBLIC_ORIGIN"])
    routes = load_routes(Path(os.environ["P1_ROUTES_FILE"]), core, public, Path(os.environ["P1_STATE_DIR"]))
    public_host = urlsplit(public).netloc
    metrics_scope = (
        os.getenv("P1_TASK_METRICS_BRAND_ID"), os.getenv("P1_TASK_METRICS_APPLICATION_ID")
    )

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    @app.middleware("http")
    async def public_host_only(request: Request, call_next):
        if request.headers.get("host") != public_host:
            return JSONResponse({"detail": "P1_INVALID_HOST"}, status_code=400)
        return await call_next(request)

    async def proxy(request: Request, target: str, path: str, scope: tuple[str, str] | None = None,
                    *, service_read: bool = False):
        if any(part in {".", ".."} for part in path.split("/")) or chr(92) in path:
            raise HTTPException(404, "RESOURCE_NOT_FOUND")
        # Only server-selected upstreams are allowed. Identity/forwarding headers
        # from browsers are omitted, including Core's synthetic test headers.
        url = httpx.URL(target + "/" + quote(path, safe="/"), query=request.scope["query_string"])
        allowed_headers = {b"authorization"} if service_read else REQUEST_HEADERS
        headers = [(k, v) for k, v in request.headers.raw if k.lower() in allowed_headers]
        if scope:
            headers += [(b"x-p1-brand-id", scope[0].encode()), (b"x-p1-application-id", scope[1].encode())]
        # A proxy request has its own cookie jar and never inherits another client's cookies.
        data = request.stream() if request.method not in {"GET", "HEAD"} else None
        client = httpx.AsyncClient(timeout=httpx.Timeout(90, connect=5), trust_env=False, follow_redirects=False)
        upstream = client.build_request(request.method, url, headers=headers, content=data)
        try:
            response = await client.send(upstream, stream=True)
        except BaseException as exc:
            await client.aclose()
            if isinstance(exc, httpx.HTTPError):
                raise HTTPException(503, "UPSTREAM_UNAVAILABLE") from exc
            raise
        declared = {item.strip().lower().encode() for item in response.headers.get("connection", "").split(",")}
        async def body():
            try:
                async for chunk in response.aiter_raw():
                    yield chunk
            finally:
                await response.aclose()
                await client.aclose()

        stream = StreamingResponse(body(), status_code=response.status_code)
        stream.raw_headers = [
            (k.lower(), v) for k, v in response.headers.raw if k.lower() not in HOP_HEADERS | declared
        ]
        return stream

    @app.get("/health/live")
    def live():
        return {"service": "ops-p1-data", "status": "ok"}

    methods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]

    @app.api_route("/api/core/v1/{path:path}", methods=methods)
    async def core_api(request: Request, path: str):
        return await proxy(request, core, "api/core/v1/" + path)

    @app.get("/" + TASK_METRICS_PATH)
    async def task_metrics(request: Request, brand_id: str, application_id: str):
        query = request.query_params
        if set(query) != {"brand_id", "application_id"} or len(query.multi_items()) != 2:
            raise HTTPException(422, "INVALID_TASK_METRICS_QUERY")
        if (brand_id, application_id) != metrics_scope:
            raise HTTPException(404, "RESOURCE_NOT_FOUND")
        route = routes.get((brand_id, application_id))
        if route is None:
            raise HTTPException(404, "RESOURCE_NOT_FOUND")
        return await proxy(request, route.upstream, TASK_METRICS_PATH, service_read=True)

    @app.get("/p1/{brand_id}/{application_id}")
    async def canonical(request: Request, brand_id: str, application_id: str):
        if (brand_id, application_id) not in routes:
            raise HTTPException(404, "RESOURCE_NOT_FOUND")
        return RedirectResponse(request.url.path + "/", status_code=308)

    @app.api_route("/p1/{brand_id}/{application_id}/{path:path}", methods=methods)
    async def p1_api(request: Request, brand_id: str, application_id: str, path: str):
        route = routes.get((brand_id, application_id))
        if not route:
            raise HTTPException(404, "RESOURCE_NOT_FOUND")
        if any(part in {".", ".."} for part in path.split("/")) or "\\" in path:
            raise HTTPException(404, "RESOURCE_NOT_FOUND")
        if path.startswith("api/"):
            if path.rstrip("/") == TASK_METRICS_PATH:
                raise HTTPException(404, "RESOURCE_NOT_FOUND")
            # The worker checks its own action, identity and record ownership.
            return await proxy(request, route.upstream, path, (brand_id, application_id))
        if request.method not in {"GET", "HEAD"}:
            raise HTTPException(405, "METHOD_NOT_ALLOWED")
        await route.boundary.authorize(request, "view")
        if route.frontend:
            target = (route.frontend / (path or "index.html")).resolve()
            if target.is_relative_to(route.frontend) and target.is_file():
                return FileResponse(target, headers={"Cache-Control": "no-store"})
            raise HTTPException(404, "RESOURCE_NOT_FOUND")
        if not path:
            return {"brand_id": brand_id, "application_id": application_id, "frontend": "NOT_CONFIGURED"}
        raise HTTPException(404, "RESOURCE_NOT_FOUND")

    return app
