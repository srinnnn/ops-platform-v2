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


def create_af_hco_review_profile(raw, resources):
    """Create only the explicitly enrolled new AF/HCO contract, never old pilots."""
    from .pilot import create_pilot_app, validate_af_hco_profile_scopes
    from .pilot_authority import PilotAuthority
    from .sit_container import configured_pilot_workspaces, portable_proof_readiness
    from .stop_proof import configured_stop_proof_verifier, strict_json

    if os.getenv("OPS_P4_REQUIRE_PORTABLE_PROOF") not in (None, "", "1"):
        raise ValueError("P4_PORTABLE_PROOF_REQUIRED")
    try:
        cfg = strict_json(raw)
        if (not isinstance(cfg, dict) or set(cfg) != {
                "public_origin", "biore_archive_core_origin", "review_pilots"}):
            raise ValueError("INVALID_AF_HCO_REVIEW_PROFILE")
        pilots = validate_af_hco_profile_scopes(cfg["review_pilots"])
        for row in pilots:
            if (set(row) - {"brand", "brand_id", "application_id", "shop_id", "tool", "operation",
                            "label", "workspace_secret_env"}
                    or row.get("workspace_secret_env") != "OPS_P4_" + row["brand"] + "_WORKSPACE_SECRET"):
                raise ValueError("INVALID_AF_HCO_REVIEW_PROFILE")
    except (TypeError, KeyError, ValueError) as exc:
        raise ValueError("INVALID_AF_HCO_REVIEW_PROFILE") from exc
    transport = configured_service_transport({**cfg, "mode": "af_hco_review"})
    if transport is None:
        raise ValueError("CORE_SERVICE_TRANSPORT_REQUIRED")
    resources.callback(transport.close)
    # Existing helper accepts the excluded Biore bearer as a credential to avoid.
    # This profile has no Biore identity; reusing its already-blocked service value
    # does not create or read a Biore credential.
    workspaces = configured_pilot_workspaces(pilots, transport, transport.workload_bearer())
    verifier = configured_stop_proof_verifier(pilots, blocked_credentials={
        transport.workload_bearer(), *(client.bearer() for client in workspaces.values()),
    })
    if not all(verifier.supports(row) for row in pilots):
        raise ValueError("P4_PORTABLE_PROOF_NOT_READY")
    authority = PilotAuthority(cfg["public_origin"], cfg["biore_archive_core_origin"], transport)
    app = create_pilot_app(None, authority, pilots, service=transport,
                          workspace_clients=workspaces, stop_proof_verifier=verifier,
                          af_hco_review_only=True)
    readiness = portable_proof_readiness(pilots, verifier)
    @app.get("/api/health")
    def health():
        return {"status": "ok", "service": "p4", "portable_stop_proof": {
            row["brand"].lower(): readiness[row["brand"].lower()] for row in pilots}}
    return app


def create_enrolled_review_profile(af_raw, collectors_raw, resources):
    """Only the existing AF/HCO contract and explicitly enrolled collectors."""
    from .pilot import create_pilot_app, validate_af_hco_profile_scopes
    from .pilot_authority import PilotAuthority
    from .sit_container import configured_pilot_workspaces
    from .stop_proof import configured_stop_proof_verifier, strict_json

    if os.getenv("OPS_P4_REQUIRE_PORTABLE_PROOF") not in (None, "", "1"):
        raise ValueError("P4_PORTABLE_PROOF_REQUIRED")
    try:
        cfg, source = strict_json(af_raw), strict_json(collectors_raw)
        if (not isinstance(cfg, dict) or set(cfg) != {
                "public_origin", "biore_archive_core_origin", "review_pilots"}
                or not isinstance(source, dict) or not isinstance(source.get("review_pilots"), list)):
            raise ValueError()
        af = validate_af_hco_profile_scopes(cfg["review_pilots"])
        if len(af) != 2:
            raise ValueError()
        allowed_fields = {"brand", "brand_id", "application_id", "shop_id", "tool", "operation",
                          "label", "workspace_secret_env"}
        for row in af:
            if set(row) - allowed_fields or row.get("workspace_secret_env") != "OPS_P4_" + row["brand"] + "_WORKSPACE_SECRET":
                raise ValueError()
        # Historical daily/Biore settings are not application inputs.
        expected = {
            ("bape", "BAPE", "b3fcfcc319ba669fae2a92780cc62601", "p4-bape-price-verification", "22"),
            ("rapido", "RAPIDO", "842552234f8c9496f6c55ba2359ae221", "p4-rapido-review", "sit-rapido-review"),
            ("columbia", "Columbia", "44fb5b8cf9f4700a8ca57bd06605377e", "p4-columbia-review", "sit-columbia-review"),
        }
        if any(not isinstance(row, dict) for row in source["review_pilots"]):
            raise ValueError()
        collectors = [row for row in source["review_pilots"] if row.get("tool") in {"bape", "rapido", "columbia"}]
        actual = {(row.get("tool"), row.get("brand"), row.get("brand_id"), row.get("application_id"), row.get("shop_id"))
                  for row in collectors}
        if len(collectors) != 3 or actual != expected:
            raise ValueError()
        aape = [row for row in source["review_pilots"] if row.get("tool") == "aape"]
        if aape:
            from .aape_scope import validate_scope
            if len(aape) != 1:
                raise ValueError()
            validate_scope(aape[0])
            collectors.extend(aape)
        # A historical Rituals entry without the new price operation never opts in.
        rituals = [row for row in source["review_pilots"]
                   if row.get("tool") == "rituals" and row.get("operation") == "price"]
        if rituals:
            from .rituals_enrollment import validate_scope
            if len(rituals) != 1:
                raise ValueError()
            validate_scope(rituals[0])
            collectors.extend(rituals)
        nespresso = [row for row in source["review_pilots"] if row.get("tool") == "nespresso"]
        if nespresso:
            from .nespresso_routes import validate_scope
            if len(nespresso) != 1:
                raise ValueError()
            validate_scope(nespresso[0])
            collectors.extend(nespresso)
        biore = [row for row in source["review_pilots"] if row.get("tool") == "biore"
                 and row.get("calculation_owner") == "functions"]
        if biore:
            from .biore_collection import SCOPE
            if biore != [SCOPE]:
                raise ValueError()
        for row in collectors:
            if row.get("workspace_secret_env") != "OPS_P4_" + row["brand"].upper() + "_WORKSPACE_SECRET":
                raise ValueError()
    except (TypeError, KeyError, ValueError) as exc:
        raise ValueError("INVALID_ENROLLED_REVIEW_PROFILE") from exc
    pilots = [*af, *collectors]
    transport = configured_service_transport({**cfg, "mode": "af_hco_review"})
    if transport is None:
        raise ValueError("CORE_SERVICE_TRANSPORT_REQUIRED")
    resources.callback(transport.close)
    biore_workspace = None
    if biore:
        from .web_workspace import configured_workspace
        biore_workspace = configured_workspace(transport)
    excluded = biore_workspace.workload_bearer() if biore_workspace else transport.workload_bearer()
    workspaces = configured_pilot_workspaces(pilots, transport, excluded)
    # The union is validated once. No global environment switching or partial
    # verifier may accept another application's configured signer by accident.
    verifier = configured_stop_proof_verifier(pilots + biore, blocked_credentials={
        transport.workload_bearer(), excluded, *(client.bearer() for client in workspaces.values()),
    })
    if not all(verifier.supports(row) for row in pilots + biore):
        raise ValueError("P4_PORTABLE_PROOF_NOT_READY")
    authority = PilotAuthority(cfg["public_origin"], cfg["biore_archive_core_origin"], transport)
    app = create_pilot_app(None, authority, pilots, service=transport,
                          workspace_clients=workspaces, stop_proof_verifier=verifier,
                          enrolled_review_profile=True)
    if biore:
        from .web_authority import WebAuthority
        from .web_device_authority import CoreReviewDevices
        from .web_review import create_web_app
        devices = CoreReviewDevices(cfg["biore_archive_core_origin"])
        auth = WebAuthority(cfg["public_origin"], cfg["biore_archive_core_origin"], transport, devices=devices)
        web = create_web_app(None, auth, transport, workspace=biore_workspace, collector_verifier=verifier)
        # Keep v1's handlers, docs and health endpoints untouched.
        app.router.routes.extend(route for route in web.routes if route.path.startswith("/api/p4/v2/"))
    @app.get("/api/health")
    def health():
        return {"status": "ok", "service": "p4", "portable_stop_proof": {
            row["brand"].lower(): verifier.supports(row) for row in pilots + biore}}
    return app


def main(*, wrap_application=None):
    p=argparse.ArgumentParser(description='P4 coordinator')
    config_entry = p.add_mutually_exclusive_group(required=True)
    config_entry.add_argument("--config")
    config_entry.add_argument("--first-pilots-from-env", action="store_true")
    config_entry.add_argument("--af-hco-review-from-env", action="store_true")
    config_entry.add_argument("--enrolled-reviews-from-env", action="store_true")
    p.add_argument('--port',type=int,default=19140)
    p.add_argument('--resume-biore-archive',metavar='TASK_ID')
    p.add_argument('--container',action='store_true')
    args = p.parse_args()
    if args.enrolled_reviews_from_env:
        if not args.container or os.getenv("ENV_ORIGIN") != "sit" or args.resume_biore_archive:
            p.error("enrolled-reviews-from-env requires its dedicated SIT container")
        with ExitStack() as resources:
            app = create_enrolled_review_profile(os.getenv("OPS_AF_HCO_REVIEW_CONFIG_JSON", ""),
                os.getenv("OPS_FIRST_PILOTS_CONFIG_JSON", ""), resources)
            import uvicorn
            uvicorn.run(app, host="0.0.0.0", port=args.port, workers=1, proxy_headers=False)
        return
    if args.af_hco_review_from_env:
        if not args.container or os.getenv("ENV_ORIGIN") != "sit" or args.resume_biore_archive:
            p.error("af-hco-review-from-env requires its dedicated SIT container")
        import uvicorn
        with ExitStack() as resources:
            app = create_af_hco_review_profile(os.getenv("OPS_AF_HCO_REVIEW_CONFIG_JSON", ""), resources)
            # This dedicated profile cannot enter the legacy multi-domain composer.
            # Original configuration paths below retain their wrapper behavior.
            uvicorn.run(app, host="0.0.0.0", port=args.port, workers=1, proxy_headers=False)
        return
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
