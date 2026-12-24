"""SIT-only ASGI factory for one enrolled Rituals price workspace."""
from contextlib import ExitStack, asynccontextmanager
from importlib import import_module
import os

from p4.core_service_files import configured_service_transport
from p4.pilot import create_pilot_app
from p4.pilot_authority import PilotAuthority
from p4.rituals_enrollment import validate_scope
from p4.sit_container import configured_pilot_workspaces
from p4.stop_proof import TRUST_ENV, configured_stop_proof_verifier, strict_json


def _profile():
    if (os.getenv("ENV_ORIGIN") != "sit" or os.getenv("OPS_AF_HCO_REVIEW_CONFIG_JSON")
            or os.getenv("OPS_P4_CONTAINER_PROFILE") not in (None, "", "enrolled-p4-reviews-shanghai-sit")):
        raise ValueError("RITUALS_SIT_REQUIRED")
    if os.getenv("OPS_P4_REQUIRE_PORTABLE_PROOF") not in (None, "", "1"):
        raise ValueError("P4_PORTABLE_PROOF_REQUIRED")
    config = strict_json(os.getenv("OPS_FIRST_PILOTS_CONFIG_JSON", ""))
    if (not isinstance(config, dict) or set(config) != {
            "public_origin", "biore_archive_core_origin", "review_pilots"}
            or not isinstance(config["public_origin"], str)
            or not isinstance(config["biore_archive_core_origin"], str)):
        raise ValueError("INVALID_RITUALS_PROFILE")
    pilots = config["review_pilots"]
    if not isinstance(pilots, list) or len(pilots) != 1 or not isinstance(pilots[0], dict):
        raise ValueError("INVALID_RITUALS_PROFILE")
    validate_scope(pilots[0])
    return config


def create_app():
    config = _profile()
    pilots = config["review_pilots"]
    with ExitStack() as startup:
        service = configured_service_transport({**config, "mode": "rituals_review"})
        if service is None:
            raise ValueError("CORE_SERVICE_TRANSPORT_REQUIRED")
        startup.callback(service.close)
        clients = configured_pilot_workspaces(pilots, service, service.workload_bearer())
        trust = strict_json(os.getenv(TRUST_ENV) or "[]")
        if (not isinstance(trust, list) or len(trust) != 1 or not isinstance(trust[0], dict)
                or trust[0].get("secret_env") != "OPS_P4_RITUALS_STOP_PROOF_SECRET"):
            raise ValueError("INVALID_RITUALS_SIGNER")
        verifier = configured_stop_proof_verifier(pilots, blocked_credentials={
            service.workload_bearer(), *(client.bearer() for client in clients.values()),
        })
        if not verifier.supports(pilots[0]):
            raise ValueError("P4_PORTABLE_PROOF_NOT_READY")
        authority = PilotAuthority(config["public_origin"], config["biore_archive_core_origin"], service)

        # Some capture and PDF dependencies normally load only on the first task.
        for module in (
            "rituals_pdf", "rituals_pdf_archive", "rituals_pdf_worker", "rituals_routes",
            "rituals_sources", "rituals_review", "rituals_capture_plan",
            "tools.rituals.src.rituals_audit.pdf_standard",
        ):
            import_module("p4." + module)

        app = create_pilot_app(None, authority, pilots, service=service, workspace_clients=clients,
                               stop_proof_verifier=verifier, enrolled_review_profile=True)
        pilot_lifespan = app.router.lifespan_context

        @asynccontextmanager
        async def lifespan(application):
            with resources:
                async with pilot_lifespan(application) as state:
                    yield state

        app.router.lifespan_context = lifespan

        @app.get("/api/health")
        def health():
            return {"status": "ok", "service": "p4",
                    "portable_stop_proof": {"rituals": verifier.supports(pilots[0])}}

        resources = startup.pop_all()
        return app
