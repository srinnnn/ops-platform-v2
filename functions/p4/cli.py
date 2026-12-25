from pathlib import Path
import argparse
import json

from fastapi.responses import JSONResponse

from .platform import create_app

def enable_container_health(app):
    @app.middleware("http")
    async def container_boundary(request, call_next):
        if request.method == "GET" and request.url.path == "/api/health":
            return JSONResponse({"status": "ok", "service": "p4"})
        peer = request.client
        if peer is None or peer.host not in ("127.0.0.1", "::1"):
            return JSONResponse({"detail": "LOCAL_CLIENT_REQUIRED"}, status_code=403)
        return await call_next(request)


def main(*, wrap_application=None):
    parser = argparse.ArgumentParser(description="P4 local coordinator", allow_abbrev=False)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--port", type=int, default=19140)
    parser.add_argument("--container", action="store_true")
    args = parser.parse_args()
    cfg = json.loads(args.config.read_text(encoding="utf-8"))
    if (not isinstance(cfg, dict) or cfg.get("mode") != "local_synthetic"
            or set(cfg) != {"mode", "core_url", "root", "identities"}):
        parser.error("Only a local synthetic profile without business tools is supported")
    import uvicorn
    app = create_app(cfg["core_url"], cfg["root"], cfg["identities"], mode=cfg["mode"])
    try:
        if args.container:
            enable_container_health(app)
        listener = wrap_application(app) if wrap_application is not None else app
        uvicorn.run(listener, host="0.0.0.0" if args.container else "127.0.0.1",
                    port=args.port, workers=1, proxy_headers=False)
    finally:
        app.state.store.db.close()


if __name__ == "__main__":
    main()
