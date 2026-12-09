"""Exchange employee-approved task authority for one local P4 execution."""

from __future__ import annotations

import argparse
from base64 import urlsafe_b64encode
from datetime import datetime, timezone
from hashlib import sha256
import os
from pathlib import Path
import secrets
import signal
from threading import Event
from time import monotonic
from urllib.parse import parse_qsl, urlencode, urlsplit
import webbrowser

import httpx

from .pilot_worker import loopback_tool_origin, serve_pilot_device
from .web_authority import https_origin
from .web_employee import _id


APPLICATIONS = {
    "p4-anf-hco-review": {
        "e4df136a99874a164cf5910e8f8921c9",
        "ac21743329a6a4f80f7be4438c19c5ef",
    },
    "p4-bape-price-verification": {"b3fcfcc319ba669fae2a92780cc62601"},
    "p4-rapido-review": {"842552234f8c9496f6c55ba2359ae221"},
    "p4-columbia-review": {"44fb5b8cf9f4700a8ca57bd06605377e"},
}
PARAMETERS = ("brand_id", "application_id", "task_id")
REDEEM = "/api/core/v1/automation/review-session-grants/redeem"
WAIT_SECONDS = 180


def parse_start_url(value):
    if len(value) > 600 or not value.isascii() or any(c.isspace() for c in value):
        raise ValueError("INVALID_P4_START_LINK")
    url = urlsplit(value)
    if not value.startswith("ops-p4-review://") or url.netloc != "start" or url.path or url.fragment:
        raise ValueError("INVALID_P4_START_LINK")
    pairs = parse_qsl(url.query, strict_parsing=True, max_num_fields=3)
    scope = dict(pairs)
    if len(pairs) != len(scope) or set(scope) != set(PARAMETERS):
        raise ValueError("INVALID_P4_START_LINK")
    for name in PARAMETERS:
        _id(scope[name])
    if scope["brand_id"] not in APPLICATIONS.get(scope["application_id"], ()):
        raise ValueError("UNSUPPORTED_P4_REVIEW_SCOPE")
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


def await_approval(client, verifier, stop, *, timeout=WAIT_SECONDS):
    deadline = monotonic() + timeout
    while not stop.is_set() and monotonic() < deadline:
        try:
            reply = client.post(
                REDEEM, json={"code_verifier": verifier},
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


def start_portable_review(scope, portal, root, local_origin, local_token, stop,
                          *, browser_open=webbrowser.open, transport=None, run=serve_pilot_device,
                          collector_channel=None, collector_launch_url=None, collector_control=None):
    portal = https_origin(portal)
    collector = scope['application_id'] in ('p4-rapido-review', 'p4-columbia-review')
    bape_config = {}
    if scope['application_id'] == 'p4-bape-price-verification':
        for name in ('P4_BAPE_COLLECTOR_ROOT', 'P4_BAPE_STOP_SIGNER_JSON'):
            if not os.environ.get(name):
                raise ValueError('BAPE_CLIENT_CONFIGURATION_REQUIRED')
            bape_config[name] = os.environ[name]
        local_origin = 'http://127.0.0.1'
    if collector:
        if not collector_channel or not collector_launch_url:
            raise ValueError('P4_COLLECTOR_CONFIGURATION_REQUIRED')
    elif not bape_config:
        local_origin = loopback_tool_origin(local_origin)
    if not collector and not local_token:
        raise ValueError("P4_LOCAL_TOOL_CONFIGURATION_REQUIRED")
    payload = collector_control.load_grant(scope, portal) if collector and collector_control is not None else None
    if payload is None:
        verifier = base64url(secrets.token_bytes(32))
        challenge = base64url(sha256(verifier.encode("ascii")).digest())
        connect = portal + "/p4/connect#" + urlencode({**scope, "code_challenge": challenge})
        if not browser_open(connect):
            raise ValueError("P4_PORTAL_BROWSER_UNAVAILABLE")
        with httpx.Client(base_url=portal, transport=transport, trust_env=False, follow_redirects=False) as client:
            payload = await_approval(client, verifier, stop)
    resource, generation, bearer, expires = validate_grant(payload, scope)
    if collector and collector_control is not None:
        collector_control.save_grant(scope, portal, payload)
    config = {
        "P4_DEVICE_ORIGIN": portal,
        "P4_DEVICE_BRAND_ID": scope["brand_id"],
        "P4_DEVICE_APPLICATION_ID": scope["application_id"],
        "P4_RESOURCE_ID": resource,
        "P4_RESOURCE_GENERATION": generation,
        "P4_DEVICE_BEARER": bearer,
        "P4_LOCAL_TOOL_BEARER": local_token,
    }
    if collector:
        config.update(P4_COLLECTOR_CHANNEL=str(collector_channel),
                      P4_COLLECTOR_LAUNCH_URL=collector_launch_url)
    config.update(bape_config)
    options = {'collector_control': collector_control} if collector_control is not None and collector else {}
    run(root, local_origin, stop, config=config, task_id=scope["task_id"], expires_at=expires, **options)


def main(*, collector_control=None):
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
        local_origin = args.anf_local_origin if anf else args.bape_local_origin
        name = "P4_ANF_LOCAL_TOOL_BEARER" if anf else "P4_BAPE_LOCAL_TOOL_BEARER"
        token = os.getenv(name, "")
        app = scope['application_id']
        tool = {'p4-rapido-review':'rapido', 'p4-columbia-review':'columbia'}.get(app)
        options = {}
        if tool:
            extension = {'rapido':'elpelebimjpllllbjgjmbifbgpggbhbn',
                         'columbia':'bkelninghhoijkmonjhhddegpdonleco'}[tool]
            options = {'collector_channel':args.root / (tool + '-collector.json'),
                       'collector_launch_url':f'chrome-extension://{extension}/collector.html'}
        start_portable_review(scope, args.portal_origin, args.root, local_origin, token, stop,
                              collector_control=collector_control, browser_open=webbrowser.open, **options)
    except (ValueError, OSError) as exc:
        # Keep browser/HTTP response bodies and temporary credentials out of launcher diagnostics.
        if type(exc) is ValueError and str(exc).isidentifier() and str(exc).isupper():
            parser.exit(1, f"复核助手未接单（{exc}）\n")
        parser.exit(1, "复核助手无法启动。请检查本机工具和安装配置。\n")


if __name__ == "__main__":
    main()
