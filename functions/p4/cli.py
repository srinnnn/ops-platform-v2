import argparse,json,os
from contextlib import ExitStack
from pathlib import Path

from fastapi.responses import JSONResponse

from .biore_archive_worker import resume_paused_archive
from .core_service_files import configured_service_transport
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
    p=argparse.ArgumentParser(description='P4 coordinator')
    config_entry = p.add_mutually_exclusive_group(required=True)
    config_entry.add_argument("--config")
    config_entry.add_argument("--first-pilots-from-env", action="store_true")
    p.add_argument('--port',type=int,default=19140)
    p.add_argument('--resume-biore-archive',metavar='TASK_ID')
    p.add_argument('--container',action='store_true')
    args = p.parse_args()
    proof_mode = None
    if args.first_pilots_from_env:
        from .sit_container import first_pilots_profile

        if not args.container or os.getenv("ENV_ORIGIN") != "sit":
            p.error("first-pilots-from-env requires the Shanghai SIT container")
        proof_mode = os.getenv("OPS_P4_REQUIRE_PORTABLE_PROOF") or None
        if proof_mode not in (None, "0", "1"):
            p.error("OPS_P4_REQUIRE_PORTABLE_PROOF must be 0 or 1")
        base = json.loads(Path("/etc/ops-p4/biore-web-shanghai-sit.json").read_text(encoding="utf-8"))
        cfg = first_pilots_profile(base, os.getenv("OPS_FIRST_PILOTS_CONFIG_JSON", ""))
    else:
        cfg = json.loads(Path(args.config).read_text(encoding="utf-8"))
    import uvicorn
    with ExitStack() as resources:
        transport = configured_service_transport(cfg)
        if transport is not None:
            resources.callback(transport.close)
        if cfg['mode'] == 'biore_web':
            from .web_authority import WebAuthority
            from .web_device_authority import CoreReviewDevices
            from .web_review import create_web_app
            from .web_workspace import configured_workspace
            if args.resume_biore_archive:
                p.error("biore_web archive recovery is performed by the employee client")
            if transport is None:
                p.error("biore_web requires the Core service transport")
            devices = CoreReviewDevices(cfg['biore_archive_core_origin'])
            authority = WebAuthority(cfg['public_origin'], cfg['biore_archive_core_origin'], transport, devices=devices)
            biore_workspace = configured_workspace(transport)
            app = create_web_app(None, authority, transport, workspace=biore_workspace)
        else:
            app=create_app(cfg['core_url'],cfg['root'],cfg['identities'],mode=cfg['mode'],
                           enable_biore_handoff=cfg.get('enable_biore_handoff',False),
                           biore_file_service=transport,enable_biore_archive_worker=transport is not None)
        if cfg["mode"] != "biore_web":
            resources.callback(app.state.store.db.close)
        if args.resume_biore_archive:
            if transport is None:
                p.error("Biore service archive is disabled")
            if not resume_paused_archive(app.state.store, args.resume_biore_archive):
                p.error("No paused Biore archive for this task")
            return
        if args.container and cfg["mode"] != "biore_web":
            enable_container_health(app)
        if cfg["mode"] == "biore_web" and (cfg.get("review_pilots") or cfg.get("daily_report")):
            from .sit_container import (
                SharedApplications, configured_pilot_workspaces, portable_proof_readiness, start_daily_report,
            )

            review_pilots = None
            daily_report = None
            proof_verifier = None
            if cfg.get("review_pilots"):
                from .pilot import create_pilot_app
                from .pilot_authority import PilotAuthority
                from .stop_proof import configured_stop_proof_verifier

                biore_bearer = biore_workspace.workload_bearer()
                workspaces = configured_pilot_workspaces(cfg["review_pilots"], transport, biore_bearer)
                proof_verifier = configured_stop_proof_verifier(cfg["review_pilots"], blocked_credentials={
                    biore_bearer, transport.workload_bearer(), *(workspace.bearer() for workspace in workspaces.values()),
                })

                review_pilots = create_pilot_app(
                    None, PilotAuthority(cfg["public_origin"], cfg["biore_archive_core_origin"], transport),
                    cfg["review_pilots"], service=transport, workspace_clients=workspaces,
                    stop_proof_verifier=proof_verifier,
                )
            proof_status = None
            if proof_mode is not None:
                proof_status = portable_proof_readiness(cfg.get("review_pilots", ()), proof_verifier)
                if proof_mode == "1" and not (proof_status["anf"] and proof_status["bape"]):
                    p.error("P4_PORTABLE_PROOF_NOT_READY")
            if cfg.get("daily_report"):
                daily_report = start_daily_report(cfg["public_origin"], cfg["daily_report"], resources)
            app = SharedApplications(
                app, review_pilots=review_pilots, daily_report=daily_report, portable_stop_proof=proof_status,
            )
        if wrap_application is not None:
            app = wrap_application(app)
        uvicorn.run(app, host='0.0.0.0' if args.container else '127.0.0.1',
                    port=args.port, workers=1, proxy_headers=False)
if __name__=='__main__':main()
