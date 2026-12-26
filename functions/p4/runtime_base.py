"""Compose explicitly registered review modules behind a shared HTTP boundary."""

from collections.abc import Callable, Sequence
from contextlib import ExitStack, asynccontextmanager
from dataclasses import dataclass
import re
from typing import Protocol

from fastapi import APIRouter, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse

from .web_auth import CoreSessionAuthorizer, EmployeeAuthorizer, checked_origin, valid_scope
from .workspace_store import ReviewFileGateway, ReviewTaskStore


@dataclass(frozen=True)
class ReviewServiceConfig:
    public_origin: str
    core_origin: str
    allowed_scopes: frozenset[tuple[str, str]]
    title: str = "P4 review service"
    allow_local_http: bool = False

    def __post_init__(self) -> None:
        for name in ("public_origin", "core_origin"):
            origin = checked_origin(getattr(self, name), self.allow_local_http)
            object.__setattr__(self, name, origin)
        if not isinstance(self.allowed_scopes, frozenset) or not all(
            isinstance(scope, tuple) and len(scope) == 2 and valid_scope(*scope)
            for scope in self.allowed_scopes
        ):
            raise ValueError("INVALID_REVIEW_SCOPE")


class ReviewModule(Protocol):
    name: str

    def build_router(self, runtime: "ReviewRuntime") -> APIRouter: ...


@dataclass
class ReviewRuntime:
    config: ReviewServiceConfig
    authorizer: EmployeeAuthorizer
    store: ReviewTaskStore | None
    files: ReviewFileGateway | None
    closers: Sequence[Callable[[], None]] = ()

    def authorize(
        self, request: Request, *, brand_id: str, application_id: str, actions: Sequence[str],
        module_id: str = "P4",
    ) -> str:
        if (brand_id, application_id) not in self.config.allowed_scopes:
            raise HTTPException(404, "REVIEW_SCOPE_NOT_FOUND")
        # Existing P4 authorizers may only accept the original keyword arguments.
        if module_id == "P4":
            return self.authorizer.authenticate(
                request, brand_id=brand_id, application_id=application_id, actions=actions,
            )
        return self.authorizer.authenticate(
            request, brand_id=brand_id, application_id=application_id, actions=actions, module_id=module_id,
        )

    def close(self) -> None:
        with ExitStack() as stack:
            for closer in self.closers:
                stack.callback(closer)


def create_review_service_app(
    config: ReviewServiceConfig, *, modules: Sequence[ReviewModule] = (),
    authorizer: EmployeeAuthorizer | None = None, store: ReviewTaskStore | None = None,
    files: ReviewFileGateway | None = None, closers: Sequence[Callable[[], None]] = (),
) -> FastAPI:
    names = []
    for module in modules:
        name = getattr(module, "name", None)
        if not isinstance(name, str) or not re.fullmatch(r"[a-z][a-z0-9_-]{0,63}", name) or name in names:
            raise ValueError("INVALID_OR_DUPLICATE_REVIEW_MODULE")
        names.append(name)

    if authorizer is None:
        authorizer = CoreSessionAuthorizer(
            public_origin=config.public_origin, core_origin=config.core_origin,
            allow_local_http=config.allow_local_http,
        )
    runtime = ReviewRuntime(config, authorizer, store, files, tuple(closers))

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        try:
            yield
        finally:
            runtime.close()

    app = FastAPI(
        title=config.title, lifespan=lifespan, openapi_url=None, docs_url=None, redoc_url=None,
        redirect_slashes=False,
    )
    app.state.review_runtime = runtime

    @app.middleware("http")
    async def same_origin(request: Request, call_next):
        health = request.method == "GET" and request.url.path == "/api/health"
        if not health and any(origin != config.public_origin for origin in request.headers.getlist("origin")):
            return JSONResponse({"detail": "ORIGIN_REJECTED"}, status_code=403)
        return await call_next(request)

    @app.get("/api/health")
    def health():
        return {"status": "ok", "service": "p4-review-base", "modules": names}

    for module in modules:
        app.include_router(module.build_router(runtime))
    return app
