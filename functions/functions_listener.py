"""Compose the shared Functions HTTP listener across domain boundaries."""

import os

from starlette.responses import JSONResponse

from p3.api import configured_authorizer
from p3.asgi import create_asgi_application
from p4.cli import main as run_p1_p4


P3_PREFIX = "/api/p3/v1"


def compose_listener(p1_p4):
    enabled = os.getenv("OPS_FUNCTIONS_P3_PREVIEW", "0")
    if enabled not in {"0", "1"}:
        raise ValueError("OPS_FUNCTIONS_P3_PREVIEW must be 0 or 1")
    preview = None
    if enabled == "1":
        authorizer = configured_authorizer()
        if authorizer is None:
            raise ValueError("Enable the P3 preview with both OPS_P3_CORE_ORIGIN and OPS_P3_PUBLIC_ORIGIN")
        if getattr(authorizer, "coupon_tasks", None) is not None:
            from p4.promotion_review import review_promotion
            authorizer.coupon_tasks.reviewer = review_promotion
        preview = create_asgi_application(authorizer)

    async def listener(scope, receive, send):
        if scope["type"] == "http":
            path = scope["path"]
            if path == P3_PREFIX or path.startswith(P3_PREFIX + "/"):
                if preview is None:
                    await JSONResponse({"error": {"code": "RESOURCE_NOT_FOUND"}}, status_code=404,
                                       headers={"Cache-Control": "no-store"})(scope, receive, send)
                    return
                await preview(scope, receive, send)
                return
        await p1_p4(scope, receive, send)

    return listener


def main():
    run_p1_p4(wrap_application=compose_listener)


if __name__ == "__main__":
    main()
