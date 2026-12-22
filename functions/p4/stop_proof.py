"""Task-scoped proof verification for controlled review tool signers."""

from base64 import urlsafe_b64decode, urlsafe_b64encode
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import hmac
import json
import os
import re

from .core_service_files import configured_workload_secret


ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
HEX256 = re.compile(r"[a-f0-9]{64}")
UTC = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?(Z|\+00:00)")
MAX_PROOF_BYTES = 4096
SCOPE_FIELDS = ("brand_id", "application_id", "store_id")
BINDINGS = (
    "task_id", "execution_id", *SCOPE_FIELDS, "resource_id", "resource_generation",
    "lease_id", "fencing_token", "local_run_id", "input_sha256",
)
TASK_FIELDS = tuple(field for field in BINDINGS if field != "local_run_id")
TASK_KEY_ID = re.compile(r"task-v1-[0-9a-f]{64}")
TOOL_FIELDS = {"version", "key_id", "stopped_at", "active_operations", "control_channel"}
TRUST_ENV = "OPS_P4_STOP_PROOF_TRUST_JSON"


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")


def strict_json(raw):
    def object_mapping(pairs):
        value = dict(pairs)
        if len(value) != len(pairs):
            raise ValueError("DUPLICATE_PROOF_FIELDS")
        return value

    return json.loads(raw, object_pairs_hook=object_mapping)


def utc_datetime(value):
    if not isinstance(value, str) or not UTC.fullmatch(value):
        raise ValueError("INVALID_PROOF_UTC")
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


@dataclass(frozen=True, repr=False)
class TrustedSigner:
    scope: tuple[str, str, str]
    credential: bytes


class StopProofVerifier:
    def __init__(self, signers):
        self._signers = dict(signers)
        self._scopes = {signer.scope for signer in signers.values()}

    def supports(self, task):
        return (task["brand_id"], task["application_id"], task["shop_id"]) in self._scopes

    def _task_key(self, expected, key_id=None, *, task_context=None):
        scope = {field: expected[field] for field in TASK_FIELDS}
        owner = tuple(scope[field] for field in SCOPE_FIELDS)
        material = b"P4_STOP_TASK_KEY_V1\x00" + canonical(scope)
        if task_context is not None:
            if scope["application_id"] == "rituals-price-audit" and "browser" in task_context:
                material = b"P4_CHROME_RITUALS_KEY_V1\x00" + canonical([scope, task_context])
            elif scope["application_id"] == "p4-bape-price-verification":
                material = b"P4_CHROME_BAPE_KEY_V1\x00" + canonical([scope, task_context])
            else:
                raise ValueError("STOP_PROOF_BINDING_MISMATCH")
        for signer in self._signers.values():
            if signer.scope != owner:
                continue
            key = hmac.digest(signer.credential, material, "sha256")
            identifier = "task-v1-" + sha256(key).hexdigest()
            if identifier not in self._signers and (key_id is None or hmac.compare_digest(identifier, key_id)):
                return identifier, key, scope
        raise ValueError("STOP_PROOF_SIGNER_NOT_TRUSTED")

    def task_credential(self, expected, *, task_context=None):
        identifier, key, scope = self._task_key(expected, task_context=task_context)
        return {"key_id": identifier, "key": urlsafe_b64encode(key).rstrip(b"=").decode("ascii"), "scope": scope}

    def verify(self, proof, expected, *, dispatched_at, now=None, allow_task_key=False, no_export=False,
               task_context=None):
        if not isinstance(proof, dict) or proof.keys() != {"payload", "signature"}:
            raise ValueError("INVALID_STOP_PROOF")
        payload, signature = proof["payload"], proof["signature"]
        if (
            not isinstance(payload, dict) or payload.keys() != set(BINDINGS) | TOOL_FIELDS
            or not isinstance(signature, str) or not HEX256.fullmatch(signature)
            or not isinstance(payload["key_id"], str) or not ID.fullmatch(payload["key_id"])
            or payload["version"] != ("P4_BAPE_NO_EXPORT_V1" if no_export else "P4_STOP_V1")
            or no_export and (expected["application_id"] != "p4-bape-price-verification"
                              or allow_task_key and not (task_context and task_context.get("no_export") is True))
            or type(payload["active_operations"]) is not int or payload["active_operations"] != 0
            or payload["control_channel"] != "CLOSED"
        ):
            raise ValueError("INVALID_STOP_PROOF")
        signer = self._signers.get(payload["key_id"])
        if task_context is None and signer is not None and signer.scope == tuple(expected[field] for field in SCOPE_FIELDS):
            credential = signer.credential
        elif allow_task_key and TASK_KEY_ID.fullmatch(payload["key_id"]):
            _, credential, _ = self._task_key(expected, payload["key_id"], task_context=task_context)
        else:
            raise ValueError("STOP_PROOF_SIGNER_NOT_TRUSTED")
        if any(type(payload[field]) is not type(expected[field]) or payload[field] != expected[field]
               for field in BINDINGS):
            raise ValueError("STOP_PROOF_BINDING_MISMATCH")
        stopped = utc_datetime(payload["stopped_at"])
        if stopped < utc_datetime(dispatched_at) or stopped > (now or datetime.now(timezone.utc)) + timedelta(seconds=30):
            raise ValueError("STOP_PROOF_TIME_MISMATCH")
        generated = hmac.digest(credential, canonical(payload), "sha256").hex()
        if not hmac.compare_digest(signature, generated):
            raise ValueError("STOP_PROOF_SIGNATURE_MISMATCH")
        return sha256(canonical(proof)).hexdigest()


def configured_stop_proof_verifier(pilots, *, blocked_credentials=()):
    raw = os.getenv(TRUST_ENV, "")
    if not raw:
        return StopProofVerifier({})
    try:
        records = strict_json(raw)
    except ValueError:
        raise ValueError("INVALID_STOP_PROOF_TRUST") from None
    if not isinstance(records, list) or not 1 <= len(records) <= 24:
        raise ValueError("INVALID_STOP_PROOF_TRUST")
    scopes = {(pilot["brand_id"], pilot["application_id"], pilot["shop_id"]) for pilot in pilots}
    signers = {}
    configured_credentials = set(blocked_credentials)
    for row in records:
        if (
            not isinstance(row, dict) or row.keys() != {"key_id", "secret_env", *SCOPE_FIELDS}
            or any(not isinstance(value, str) or not ID.fullmatch(value) for value in row.values())
            or not re.fullmatch(r"OPS_P4_[A-Z0-9_]{1,48}_STOP_PROOF_SECRET", row["secret_env"])
            or row["key_id"] in signers
        ):
            raise ValueError("INVALID_STOP_PROOF_TRUST")
        scope = tuple(row[field] for field in SCOPE_FIELDS)
        if scope not in scopes:
            raise ValueError("INVALID_STOP_PROOF_TRUST_SCOPE")
        credential = configured_workload_secret(row["secret_env"], "STOP_PROOF_SECRET_MISSING_OR_INVALID")
        if credential in configured_credentials:
            raise ValueError("STOP_PROOF_SECRET_REUSE")
        configured_credentials.add(credential)
        signers[row["key_id"]] = TrustedSigner(scope, urlsafe_b64decode(credential + "="))
    return StopProofVerifier(signers)
