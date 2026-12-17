"""Exchange employee-approved task authority for one local P4 execution."""

from __future__ import annotations

import argparse
from base64 import urlsafe_b64encode
from datetime import datetime, timezone
from hashlib import sha256
import os
from pathlib import Path
import re
import secrets
import signal
from threading import Event
from time import monotonic
from urllib.parse import parse_qsl, urlencode, urlsplit
import webbrowser

import httpx

from .pilot_worker import RITUALS_APP, RITUALS_BRAND, loopback_tool_origin, serve_pilot_device
from .core_files import https_origin
from .core_files import _id


APPLICATIONS = {
    "p4-biore-review": {"f394db42f21dc0b14546113c6bad3224"},
    RITUALS_APP: {RITUALS_BRAND},
    "p4-anf-hco-review": {
        "e4df136a99874a164cf5910e8f8921c9",
        "ac21743329a6a4f80f7be4438c19c5ef",
    },
    "p4-bape-price-verification": {"b3fcfcc319ba669fae2a92780cc62601"},
    "p4-rapido-review": {"842552234f8c9496f6c55ba2359ae221"},
    "p4-columbia-review": {"44fb5b8cf9f4700a8ca57bd06605377e"},
}
NESPRESSO_APP = "p4-nespresso-price-review"
_brand = os.environ.get("OPS_P4_NESPRESSO_BRAND_ID", "")
_shop = os.environ.get("OPS_P4_NESPRESSO_SHOP_ID", "")
if (re.fullmatch("[a-f0-9]{32}", _brand) and re.fullmatch("[1-9][0-9]{0,29}", _shop)
        and not any(_brand in brands for brands in APPLICATIONS.values())):
    APPLICATIONS[NESPRESSO_APP] = {_brand}
PARAMETERS = ("brand_id", "application_id", "task_id")
REDEEM = "/api/core/v1/automation/review-session-grants/redeem"
WAIT_SECONDS = 180


def _authorized_scope(scope):
    if scope["application_id"] == "p4-aape-price-verification":
        from .aape_scope import registration
        brand, _ = registration()
        return (scope["brand_id"] == brand and not any(brand in known for known in APPLICATIONS.values())
                and re.fullmatch("[a-f0-9]{32}", scope["task_id"]))
    return scope["brand_id"] in APPLICATIONS.get(scope["application_id"], ())


def parse_start_url(value):
    if len(value) > 600 or not value.isascii() or any(c.isspace() for c in value):
        raise ValueError("INVALID_P4_START_LINK")
    url = urlsplit(value)
    common_entry = value.startswith("ops-p4-review://") and url.netloc == "start"
    anf_entry = value.startswith("ops-anf-employee://") and url.netloc == "review"
    if not (common_entry or anf_entry) or url.path or "#" in value:
        raise ValueError("INVALID_P4_START_LINK")
    pairs = parse_qsl(url.query, strict_parsing=True, max_num_fields=3)
    scope = dict(pairs)
    if len(pairs) != len(scope) or set(scope) != set(PARAMETERS):
        raise ValueError("INVALID_P4_START_LINK")
    for name in PARAMETERS:
        _id(scope[name])
    if anf_entry and scope["application_id"] != "p4-anf-hco-review":
        raise ValueError("UNSUPPORTED_P4_REVIEW_SCOPE")
    if not _authorized_scope(scope):
        raise ValueError("UNSUPPORTED_P4_REVIEW_SCOPE")
    if scope["application_id"] in (RITUALS_APP, NESPRESSO_APP, "p4-biore-review") and not re.fullmatch("[0-9a-f]{32}", scope["task_id"]):
        raise ValueError("INVALID_P4_START_LINK")
    return scope


def base64url(data):
    return urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def validate_grant(payload, scope):
    if not isinstance(payload, dict) or any(payload.get(name) != value for name, value in scope.items()):
        raise ValueError("P4_GRANT_SCOPE_MISMATCH")
    bearer = payload.get("device_bearer")
    generation = payload.get("resource_generation")
    if (not isinstance(bearer, str) or not 32 <= len(bearer) <= 512
            or any(not 33 <= ord(c) <= 126 for c in bearer)
            or type(generation) is not int or not 1 <= generation <= 9_007_199_254_740_991):
        raise ValueError("INVALID_P4_GRANT")
    resource = _id(payload.get("resource_id"))
    try:
        expires = datetime.fromisoformat(payload["expires_at"].replace("Z", "+00:00"))
    except (KeyError, AttributeError, TypeError, ValueError):
        raise ValueError("INVALID_P4_GRANT_EXPIRY") from None
    if expires.tzinfo is None or not 0 < (expires - datetime.now(timezone.utc)).total_seconds() <= 7205:
        raise ValueError("INVALID_P4_GRANT_EXPIRY")
    return resource, generation, bearer, expires


def await_approval(client, verifier, stop, *, timeout=WAIT_SECONDS, activity_list=False):
    form = {"code_verifier": verifier}
    if activity_list:
        form.update(runtime_version="1.1.0", capabilities=["review", "anf_activity_list"])
    deadline = monotonic() + timeout
    while not stop.is_set() and monotonic() < deadline:
        try:
            reply = client.post(
                REDEEM, json=form,
                timeout=min(5, max(0.1, deadline - monotonic())),
            )
        except httpx.TransportError:
            # Keep the same proof on retry so an interrupted response cannot create a second resource.
            stop.wait(min(3, max(0, deadline - monotonic())))
            continue
        if reply.status_code == 200:
            try:
                return reply.json()
            except ValueError:
                raise ValueError("INVALID_P4_GRANT") from None
        if reply.status_code != 404:
            raise ValueError("P4_GRANT_REJECTED")
        stop.wait(min(3, max(0, deadline - monotonic())))
    raise ValueError("P4_GRANT_APPROVAL_TIMED_OUT")


def supports_activity_list(origin, token):
    try:
        with httpx.Client(base_url=origin, headers={"Authorization": "Bearer " + token},
                          trust_env=False, timeout=3, follow_redirects=False) as local:
            response = local.get("/api/p4-collections/capabilities")
            return response.is_success and "anf_activity_list" in response.json().get("operations", [])
    except (httpx.HTTPError, ValueError, AttributeError, TypeError):
        return False


def supports_full_review(origin, token):
    """Select only the exact P4 review contract of the owned local service."""
    try:
        with httpx.Client(base_url=origin, headers={"Authorization": "Bearer " + token},
                          trust_env=False, timeout=3, follow_redirects=False) as local:
            response = local.get("/api/review-capabilities")
            if not response.is_success:
                return False
            value = response.json()
            return (isinstance(value, dict) and type(value.get("contract_version")) is int
                    and value["contract_version"] == 1
                    and value.get("application_id") == "p4-anf-hco-review"
                    and value.get("brands") == ["ANF", "HCO"]
                    and value.get("checks") == ["product_scope", "activity_label_conflicts"])
    except (httpx.HTTPError, ValueError, AttributeError, TypeError):
        return False


def supports_legacy_collection(origin, token):
    try:
        with httpx.Client(base_url=origin, headers={"Authorization": "Bearer " + token},
                          trust_env=False, timeout=3, follow_redirects=False) as local:
            response = local.get("/api/p4-collections/capabilities")
            if not response.is_success:
                return False
            value = response.json()
            return (isinstance(value, dict) and value.get("protocol") == "ANF_COLLECTION_V1"
                    and isinstance(value.get("operations"), list)
                    and "activity_review" in value["operations"])
    except (httpx.HTTPError, ValueError, AttributeError, TypeError):
        return False


def start_portable_review(scope, portal, root, local_origin, local_token, stop,
                          *, browser_open=webbrowser.open, transport=None, run=serve_pilot_device, approved_verifier=None, on_tool_grant=None, bound_grant=None,
                          collector_channel=None, collector_launch_url=None, collector_control=None, bape_config=None,
                          collector_launch=None, notify=None):
    if approved_verifier is not None:
        if (not isinstance(scope, dict) or set(scope) != set(PARAMETERS)
                or not isinstance(approved_verifier, str)
                or not re.fullmatch(r"[A-Za-z0-9_-]{43}", approved_verifier)):
            raise ValueError("INVALID_DEVICE_REVIEW_PROOF")
        scope = {key: _id(scope[key]) for key in PARAMETERS}
        if not _authorized_scope(scope):
            raise ValueError("UNSUPPORTED_P4_REVIEW_SCOPE")
    portal = https_origin(portal)
    biore = scope['application_id'] == 'p4-biore-review'
    collector = biore or scope['application_id'] in ('p4-rapido-review', 'p4-columbia-review', RITUALS_APP, NESPRESSO_APP)
    if scope["application_id"] == NESPRESSO_APP and (
            approved_verifier is None or not re.fullmatch("[a-f0-9]{32}", scope["task_id"])
            or not callable(collector_launch)):
        raise ValueError("NESPRESSO_MANAGED_DEVICE_REQUIRED")
    bape_settings = {}
    if scope['application_id'] == 'p4-aape-price-verification':
        if approved_verifier is None or not _authorized_scope(scope) or not isinstance(bape_config, dict):
            raise ValueError('AAPE_CLIENT_CONFIGURATION_REQUIRED')
    price_brand = 'AAPE' if scope['application_id'] == 'p4-aape-price-verification' else 'BAPE'
    if bape_config is not None:
        if (scope['application_id'] not in ('p4-aape-price-verification', 'p4-bape-price-verification') or not isinstance(bape_config,dict) or
                set(bape_config) != {f'P4_{price_brand}_COLLECTOR_ROOT',f'P4_{price_brand}_STOP_SIGNER_JSON','P4_LOCAL_TOOL_BEARER'} or
                any(not isinstance(v,str) or not v for v in bape_config.values()) or
                not bape_config['P4_LOCAL_TOOL_BEARER'].isascii() or len(bape_config['P4_LOCAL_TOOL_BEARER']) < 32):
            raise ValueError('BAPE_CLIENT_CONFIGURATION_REQUIRED')
        bape_settings = {k:bape_config[k] for k in (f'P4_{price_brand}_COLLECTOR_ROOT',f'P4_{price_brand}_STOP_SIGNER_JSON')}
        local_token = bape_config['P4_LOCAL_TOOL_BEARER']
    if scope['application_id'] in ('p4-bape-price-verification', 'p4-aape-price-verification'):
        if bape_config is None:
            for name in ('P4_BAPE_COLLECTOR_ROOT', 'P4_BAPE_STOP_SIGNER_JSON'):
                if not os.environ.get(name):
                    raise ValueError('BAPE_CLIENT_CONFIGURATION_REQUIRED')
                bape_settings[name] = os.environ[name]
        local_origin = 'http://127.0.0.1'
    if collector:
        if approved_verifier is not None and collector_control is None:
            raise ValueError('COLLECTOR_STOP_CONTROL_REQUIRED')
        if collector_launch is not None and not callable(collector_launch):
            raise ValueError('COLLECTOR_LAUNCH_URL_REQUIRED')
        if biore and (approved_verifier is None or collector_control is None or not callable(collector_launch)):
            raise ValueError('BIORE_MANAGED_BROWSER_REQUIRED')
        if not biore and (not collector_channel or not collector_launch_url):
            raise ValueError('P4_COLLECTOR_CONFIGURATION_REQUIRED')
    elif not bape_settings:
        local_origin = loopback_tool_origin(local_origin)
    if not collector and not local_token:
        raise ValueError("P4_LOCAL_TOOL_CONFIGURATION_REQUIRED")
    anf = scope["application_id"] == "p4-anf-hco-review"
    full_review = (anf and scope["brand_id"] in APPLICATIONS["p4-anf-hco-review"]
                   and supports_full_review(local_origin, local_token))
    # Only the isolated employee child can supply a device-approved proof.
    # A link can never carry authority or select this path.
    if approved_verifier is not None and anf and not full_review:
        raise ValueError("INVALID_DEVICE_REVIEW_PROOF")
    if anf and not full_review and not supports_legacy_collection(local_origin, local_token):
        raise ValueError("LOCAL_REVIEW_CAPABILITY_UNCONFIRMED")
    activity_list = anf and not full_review and supports_activity_list(local_origin, local_token)
    # A new approval must redeem its own proof, never restore or persist a manual grant.
    manual_cache = collector and collector_control is not None and approved_verifier is None
    payload = collector_control.load_grant(scope, portal) if manual_cache else None
    if bound_grant is not None:
        if approved_verifier is None or scope["application_id"] not in (
                NESPRESSO_APP, "p4-biore-review", "p4-aape-price-verification"):
            raise ValueError("INVALID_DEVICE_REVIEW_PROOF")
        payload = bound_grant.payload
    if payload is None:
        verifier = approved_verifier
        if verifier is None:
            verifier = base64url(secrets.token_bytes(32))
            challenge = base64url(sha256(verifier.encode("ascii")).digest())
            connect = portal + "/p4/connect#" + urlencode({**scope, "code_challenge": challenge})
            if not browser_open(connect):
                raise ValueError("P4_PORTAL_BROWSER_UNAVAILABLE")
        with httpx.Client(base_url=portal, transport=transport, trust_env=False, follow_redirects=False) as client:
            payload = await_approval(client, verifier, stop, activity_list=activity_list)
    resource, generation, bearer, expires = validate_grant(payload, scope)
    if full_review and on_tool_grant is not None:
        on_tool_grant(verifier, resource, generation, bearer)
    if bound_grant is not None and bound_grant.payload is None:
        bound_grant.save(scope, payload)
    if manual_cache:
        collector_control.save_grant(scope, portal, payload)
    config = {
        "P4_DEVICE_ORIGIN": portal,
        "P4_AGENT_VERSION": "1.1.0" if activity_list else "1.0.0",
        "P4_DEVICE_BRAND_ID": scope["brand_id"],
        "P4_DEVICE_APPLICATION_ID": scope["application_id"],
        "P4_RESOURCE_ID": resource,
        "P4_RESOURCE_GENERATION": generation,
        "P4_DEVICE_BEARER": bearer,
        "P4_LOCAL_TOOL_BEARER": local_token,
        **({"P4_ANF_PROTOCOL": "AF_HCO_REVIEW_V1" if full_review else "ANF_COLLECTION_V1"} if anf else {}),
    }
    if collector and not biore:
        config.update(P4_COLLECTOR_CHANNEL=str(collector_channel),
                      P4_COLLECTOR_LAUNCH_URL=collector_launch_url)
    config.update(bape_settings)
    if bound_grant is not None and bound_grant.payload is not None:
        config['P4_RESUME_EXECUTION_ID'] = _id(bound_grant.execution)
    options = {'collector_control': collector_control} if collector_control is not None and collector else {}
    if collector and collector_launch is not None:
        options['collector_launch'] = collector_launch
    if bape_settings and notify is not None:
        options["notify"] = notify
    run(root, local_origin, stop, config=config, task_id=scope["task_id"], expires_at=expires, **options)
    if bound_grant is not None:
        bound_grant.complete()


def main(*, collector_control=None, bape_config=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--portal-origin", required=True, help="Trusted HTTPS Portal origin from installation")
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--anf-local-origin", default="http://127.0.0.1:8765")
    parser.add_argument("--bape-local-origin", default="http://127.0.0.1:18769")
    parser.add_argument("start_url")
    args = parser.parse_args()
    stop = Event()
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    try:
        scope = parse_start_url(args.start_url)
        anf = scope["application_id"] == "p4-anf-hco-review"
        if bape_config is not None and scope['application_id'] not in ('p4-aape-price-verification', 'p4-bape-price-verification'):
            raise ValueError('BAPE_CLIENT_CONFIGURATION_REQUIRED')
        local_origin = args.anf_local_origin if anf else args.bape_local_origin
        name = "P4_ANF_LOCAL_TOOL_BEARER" if anf else "P4_BAPE_LOCAL_TOOL_BEARER"
        token = os.getenv(name, "")
        app = scope['application_id']
        tool = {RITUALS_APP:'rituals', 'p4-rapido-review':'rapido', 'p4-columbia-review':'columbia'}.get(app)
        options = {}
        if tool:
            if tool == 'rituals':
                from .rituals_device import EXTENSION_ID as extension
            else:
                extension = {'rapido':'elpelebimjpllllbjgjmbifbgpggbhbn',
                             'columbia':'bkelninghhoijkmonjhhddegpdonleco'}[tool]
            options = {'collector_channel':args.root / (tool + '-collector.json'),
                       'collector_launch_url':f'chrome-extension://{extension}/collector.html'}
        if anf and (Path(__file__).parent / "anf_employee_host.py").is_file():
            from .anf_employee_host import local_collector
            storage = Path(os.environ["LOCALAPPDATA"]) / "Baozun" / "ANF-HCO-Collector"
            with local_collector(storage) as (origin, token):
                start_portable_review(scope, args.portal_origin, args.root, origin, token, stop)
        else:
            start_portable_review(scope, args.portal_origin, args.root, local_origin, token, stop,
                                  collector_control=collector_control, browser_open=webbrowser.open,
                                  **({'bape_config':bape_config} if bape_config is not None else {}), **options)
    except (ValueError, OSError) as exc:
        # Keep browser/HTTP response bodies and temporary credentials out of launcher diagnostics.
        if type(exc) is ValueError and str(exc).isidentifier() and str(exc).isupper():
            parser.exit(1, f"复核助手未接单（{exc}）\n")
        parser.exit(1, "复核助手无法启动。请检查本机工具和安装配置。\n")


if __name__ == "__main__":
    main()
