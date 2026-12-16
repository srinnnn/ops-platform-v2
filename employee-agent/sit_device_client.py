"""SIT device approval exchange and own-device observation, with a fixed AF/HCO pickup route."""
import base64
from dataclasses import dataclass, field
from datetime import datetime, timezone
import hashlib
import json
import math
import os
import re
import secrets
import ssl
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request

from device_identity import DeviceIdentity, SIT_ORIGIN, _validate

def _pilot_capability():
    from review_link import COLLECTOR_BRANDS
    biore = 'p4-biore-review'
    scopes = [(COLLECTOR_BRANDS[biore], biore, 'biore-official')]
    for name, app in [('AAPE', 'p4-aape-price-verification'), ('NESPRESSO', 'p4-nespresso-price-review')]:
        scopes.append((os.getenv(f'OPS_P4_{name}_BRAND_ID', ''), app, os.getenv(f'OPS_P4_{name}_SHOP_ID', '')))
    active = [key for scope in scopes if (key := _verified_scope(*scope))]
    return {'pilot_scopes': active} if active else {}


def _verified_scope(brand, app, shop):
    from review_link import validate_dispatch_link
    if not re.fullmatch('[a-f0-9]{32}', brand) or not shop:
        return None
    try:
        validate_dispatch_link('ops-p4-review://start?' + urllib.parse.urlencode(
            dict(brand_id=brand, application_id=app, task_id='a' * 32)))
        from p4_components import verify_pickup_configuration
        verify_pickup_configuration(app)
    except (ValueError, RuntimeError, ImportError, OSError, KeyError, TypeError):
        return None
    return hashlib.sha256('\0'.join((brand, app, shop)).encode()).hexdigest()


_REDEEM = "/api/core/v1/device-bindings/redeem"
_LIMIT = 65536
_ERROR = "设备连接暂未完成，请核实绑定状态后使用原请求继续。"


class DeviceClientError(RuntimeError):
    pass


class PickupUnavailable(DeviceClientError):
    pass


class _LegacyReviewPoll(DeviceClientError):
    pass


class DeviceBindingNotReady(DeviceClientError):
    pass


@dataclass(frozen=True)
class PendingDeviceBinding:
    proof: str = field(repr=False)
    challenge: str
    approval_url: str
    runtime_version: str


def _proof_digest(value):
    return base64.urlsafe_b64encode(hashlib.sha256(value.encode("ascii")).digest()).decode("ascii").rstrip("=")


def _valid_proof(value):
    if type(value) is not str or not re.fullmatch(r"[A-Za-z0-9_-]{43}", value):
        return False
    raw = base64.urlsafe_b64decode(value + "=")
    return len(raw) == 32 and base64.urlsafe_b64encode(raw).decode().rstrip("=") == value


def _device_name(value):
    if (type(value) is not str or not 1 <= len(value) <= 80 or value != value.strip() or
            any(unicodedata.category(char) in ("Cc", "Cf", "Cs") for char in value)):
        raise DeviceClientError(_ERROR)
    return value


def _approval(challenge, name):
    return SIT_ORIGIN + "/downloads?" + urllib.parse.urlencode({"device_challenge": challenge, "device_name": name})


def begin_binding(device_name="Windows员工机", runtime_version="0.2.0"):
    """Generate a pending proof in memory; this is not a device credential."""
    try:
        name = _device_name(device_name)
        _version(runtime_version)
        proof = base64.urlsafe_b64encode(secrets.token_bytes(32)).decode("ascii").rstrip("=")
        challenge = _proof_digest(proof)
        return PendingDeviceBinding(proof, challenge, _approval(challenge, name), runtime_version)
    except Exception:
        raise DeviceClientError(_ERROR) from None


def _pending(pending):
    if type(pending) is not PendingDeviceBinding or not _valid_proof(pending.proof):
        raise DeviceClientError(_ERROR)
    _version(pending.runtime_version)
    challenge = _proof_digest(pending.proof)
    if pending.challenge != challenge or type(pending.approval_url) is not str:
        raise DeviceClientError(_ERROR)
    parts = urllib.parse.urlsplit(pending.approval_url)
    query = urllib.parse.parse_qs(parts.query, strict_parsing=True)
    if set(query) != {"device_challenge", "device_name"} or any(len(v) != 1 for v in query.values()):
        raise DeviceClientError(_ERROR)
    name = _device_name(query["device_name"][0])
    if pending.approval_url != _approval(challenge, name):
        raise DeviceClientError(_ERROR)


def _version(value):
    if type(value) is not str or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", value) or len(value) > 32:
        raise DeviceClientError(_ERROR)
    if any(int(part) > 2147483647 for part in value.split(".")):
        raise DeviceClientError(_ERROR)


def _timestamp(value):
    if type(value) is not str or not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})", value):
        raise DeviceClientError(_ERROR)
    result = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if result.utcoffset() is None:
        raise DeviceClientError(_ERROR)
    return result


def _own(identity):
    _validate(identity, datetime.now(timezone.utc))
    if any(value is not None for value in (identity.brand_id, identity.application_id, identity.task_id)):
        raise DeviceClientError(_ERROR)
    return "/api/core/v1/automation/resources/" + identity.resource_id


def _object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise DeviceClientError(_ERROR)
        result[key] = value
    return result


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise DeviceClientError(_ERROR)


class SITDeviceClient:
    def __init__(self, timeout=5):
        if type(timeout) not in (int, float) or not math.isfinite(timeout) or timeout <= 0:
            raise DeviceClientError(_ERROR)
        context = ssl.create_default_context()
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        self._opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect(),
                                                 urllib.request.HTTPSHandler(context=context))
        self._timeout = timeout
        self._pending_review = None

    def _request(self, method, path, body=None, identity=None):
        try:
            if identity is None:
                if (method, path) != ("POST", _REDEEM):
                    raise DeviceClientError(_ERROR)
            else:
                own = _own(identity)
                if (method, path) not in (("GET", own), ("POST", own + "/heartbeats"),
                                          ("POST", own + "/review-starts")):
                    raise DeviceClientError(_ERROR)
            payload = None if body is None else json.dumps(body, ensure_ascii=True, allow_nan=False).encode()
            if payload is not None and len(payload) > _LIMIT:
                raise DeviceClientError(_ERROR)
            headers = {"Accept": "application/json"}
            if payload is not None:
                headers["Content-Type"] = "application/json"
            if identity is not None:
                headers["Authorization"] = "Bearer " + identity.device_bearer
            url = SIT_ORIGIN + path
            request = urllib.request.Request(url, data=payload, headers=headers, method=method)
            try:
                response = self._opener.open(request, timeout=self._timeout)
            except urllib.error.HTTPError as error:
                try:
                    if error.code in (502, 503, 504) and path.endswith('/review-starts'):
                        raise PickupUnavailable(_ERROR) from None
                    raw = error.read(_LIMIT + 1)
                    if len(raw) > _LIMIT:
                        raise DeviceClientError(_ERROR)
                    details = json.loads(raw, object_pairs_hook=_object)
                    if (identity is not None and path == own + "/review-starts" and method == "POST"
                            and isinstance(body, dict) and body.get("pilot_auto") is True
                            and error.code == 422 and error.geturl() == url and type(details) is dict
                            and type(details.get("error")) is dict
                            and details["error"].get("code") == "VALIDATION_ERROR"):
                        raise _LegacyReviewPoll(_ERROR) from None
                    if (identity is None and error.code == 404 and type(details) is dict and
                            type(details.get("error")) is dict and details["error"].get("code") == "DEVICE_BINDING_NOT_READY"):
                        raise DeviceBindingNotReady("请先在公司登录页面批准此设备，再使用原绑定请求继续。") from None
                finally:
                    error.close()
                raise DeviceClientError(_ERROR)
            with response:
                if response.status != 200 or response.geturl() != url:
                    raise DeviceClientError(_ERROR)
                raw = response.read(_LIMIT + 1)
                if len(raw) > _LIMIT:
                    raise DeviceClientError(_ERROR)
            result = json.loads(raw, object_pairs_hook=_object)
            if type(result) is not dict:
                raise DeviceClientError(_ERROR)
            return result
        except (TimeoutError, ConnectionError, urllib.error.URLError):
            raise PickupUnavailable(_ERROR) from None
        except (DeviceBindingNotReady, _LegacyReviewPoll, PickupUnavailable):
            raise
        except Exception:
            # No response contents, URL, headers, verifier or credential enter errors.
            raise DeviceClientError(_ERROR) from None

    def redeem(self, pending, runtime_version=None):
        try:
            _pending(pending)
            if runtime_version is not None:
                _version(runtime_version)
                if runtime_version != pending.runtime_version:
                    raise DeviceClientError(_ERROR)
            # A lost response must be replayed with the originally approved runtime.
            result = self._request("POST", _REDEEM, {"code_verifier": pending.proof, "runtime_version": pending.runtime_version})
            if set(result) != {"device_bearer", "resource_id", "resource_generation", "employee_id", "expires_at", "origin"}:
                raise DeviceClientError(_ERROR)
            identity = DeviceIdentity(origin=result["origin"], resource_id=result["resource_id"],
                                      resource_generation=result["resource_generation"], employee_id=result["employee_id"],
                                      expires_at=_timestamp(result["expires_at"]), device_bearer=result["device_bearer"],
                                      brand_id=None, application_id=None, task_id=None)
            _own(identity)
            return identity
        except DeviceBindingNotReady:
            raise
        except Exception:
            raise DeviceClientError(_ERROR) from None

    def disable_reviews(self, identity):
        self._pending_review = None
        reply = self._request("POST", _own(identity) + "/review-starts", {"enabled": False}, identity)
        if set(reply) != {"available"} or reply["available"] is not False:
            raise DeviceClientError(_ERROR)

    def take_review(self, identity):
        from review_link import validate_dispatch_link, validate_native_review_link
        path = _own(identity) + "/review-starts"
        now = time.monotonic()
        pending = self._pending_review
        if pending is None or pending[0] != identity or now >= pending[1]:
            pending = (identity, now + 180, secrets.token_urlsafe(32))
            self._pending_review = pending
        proof = pending[2]
        challenge = _proof_digest(proof)
        validate = validate_dispatch_link
        try:
            reply = self._request("POST", path, {"code_challenge": challenge, "pilot_auto": True, **_pilot_capability()}, identity)
        except _LegacyReviewPoll:
            # Older Core rejects unknown fields before recording presence or allocating a grant.
            validate = validate_native_review_link
            reply = self._request("POST", path, {"code_challenge": challenge}, identity)
        if set(reply) == {"available"} and reply["available"] is False:
            self._pending_review = None
            return None
        if (set(reply) != {"available", "brand_id", "application_id", "task_id", "execution_id"}
                or reply["available"] is not True or not all(type(reply[k]) is str for k in reply if k != "available")
                or not re.fullmatch("[A-Za-z0-9_-]{1,128}", reply["execution_id"])):
            raise DeviceClientError(_ERROR)
        scope = {k: reply[k] for k in ("brand_id", "application_id", "task_id")}
        url = "ops-p4-review://start?" + urllib.parse.urlencode(scope)
        if validate(url) != scope:
            raise DeviceClientError(_ERROR)
        self._pending_review = None
        return url, proof, reply["execution_id"]

    def read_status(self, identity):
        try:
            result = self._request("GET", _own(identity), identity=identity)
            if set(result) != {"resource_id", "resource_kind", "resource_generation", "runtime_version", "capabilities", "state", "revision", "last_heartbeat_at"}:
                raise DeviceClientError(_ERROR)
            if (result["resource_id"] != identity.resource_id or type(result["resource_generation"]) is not int or
                    result["resource_generation"] != identity.resource_generation or result["resource_kind"] != "EMPLOYEE_AGENT" or
                    type(result["revision"]) is not int or result["revision"] <= 0 or
                    result["state"] not in ("REGISTERED", "READY", "BUSY", "OFFLINE", "QUARANTINED", "REVOKED") or
                    type(result["capabilities"]) is not list or sorted(result["capabilities"]) != ["device.heartbeat", "device.status"]):
                raise DeviceClientError(_ERROR)
            _version(result["runtime_version"])
            if result["last_heartbeat_at"] is not None:
                _timestamp(result["last_heartbeat_at"])
            return result
        except Exception:
            raise DeviceClientError(_ERROR) from None

    def heartbeat(self, identity, body):
        try:
            if type(body) is not dict or set(body) != {"resource_generation", "expected_revision", "event_id", "runtime_version", "observed_at"}:
                raise DeviceClientError(_ERROR)
            if (type(body["resource_generation"]) is not int or body["resource_generation"] != identity.resource_generation or
                    type(body["expected_revision"]) is not int or body["expected_revision"] <= 0 or
                    type(body["event_id"]) is not str or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", body["event_id"])):
                raise DeviceClientError(_ERROR)
            _version(body["runtime_version"])
            _timestamp(body["observed_at"])
            result = self._request("POST", _own(identity) + "/heartbeats", dict(body), identity=identity)
            if (set(result) != {"resource_id", "resource_generation", "revision", "state", "received_at"} or
                    result["resource_id"] != identity.resource_id or type(result["resource_generation"]) is not int or
                    result["resource_generation"] != identity.resource_generation or type(result["revision"]) is not int or
                    result["revision"] != body["expected_revision"] + 1 or result["state"] not in ("READY", "BUSY", "OFFLINE")):
                raise DeviceClientError(_ERROR)
            _timestamp(result["received_at"])
            return result
        except Exception:
            raise DeviceClientError(_ERROR) from None
