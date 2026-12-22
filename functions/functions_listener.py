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
        preview = create_asgi_application(authorizer)

    weekly = client = None
    if os.getenv("OPS_P1_TB_BRAND_ID"):
        from p1_tb_weekly.api import configured
        weekly, client = configured()

    async def listener(scope, receive, send):
        if scope["type"] == "lifespan" and client is not None:
            try:
                await p1_p4(scope, receive, send)
            finally:
                client.close()
            return
        if scope["type"] == "http":
            path = scope["path"]
            parts = path.split("/", 4)
            if len(parts) >= 4 and parts[1] == "p1" and parts[3] == "p1-tb-channel-weekly":
                if weekly is None:
                    await JSONResponse({"detail": "渠道周报尚未开通。"}, 404,
                                       headers={"Cache-Control": "no-store"})(scope, receive, send)
                    return
                await weekly(scope, receive, send)
                return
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
