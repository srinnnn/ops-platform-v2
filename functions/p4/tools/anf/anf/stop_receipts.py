"""Task-scoped stop receipts from the controlled ANF/HCO review process."""

import base64
import binascii
import hmac
import json
import re
from datetime import datetime, timezone
from os import environ
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


BRAND_ID_PATTERN = r"^[a-f0-9]{32}$"
KEY_ID_PATTERN = r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}"


class ExecutionScope(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    task_id: str = Field(min_length=1, max_length=128)
    execution_id: str = Field(min_length=1, max_length=128)
    brand_id: str = Field(pattern=BRAND_ID_PATTERN)
    application_id: Literal["p4-anf-hco-review"]
    store_id: str = Field(min_length=1, max_length=128)
    resource_id: str = Field(min_length=1, max_length=128)
    resource_generation: int = Field(gt=0)
    lease_id: str = Field(min_length=1, max_length=128)
    fencing_token: int = Field(gt=0)
    input_sha256: str = Field(pattern=r"^[a-f0-9]{64}$")


class StopReceiptScope(ExecutionScope):
    local_run_id: str = Field(pattern=r"^[a-f0-9]{32}$")


def canonical_json(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def configured_signers():
    """Read only paths from config; the signing keys are supplied separately."""
    config = environ.get("ANF_P4_STOP_SIGNERS_JSON")
    if config is None:
        return {}
    try:
        declarations = json.loads(config)
        if not isinstance(declarations, dict) or not declarations.keys() <= {"anf", "hco"}:
            raise ValueError
        signers = {}
        for brand, item in declarations.items():
            if not isinstance(item, dict) or item.keys() != {"brand_id", "key_id", "key_file"}:
                raise ValueError
            brand_id, key_id, key_path = item["brand_id"], item["key_id"], Path(item["key_file"])
            if not re.fullmatch(BRAND_ID_PATTERN, brand_id):
                raise ValueError
            if not isinstance(key_id, str) or not re.fullmatch(KEY_ID_PATTERN, key_id) or not key_path.is_absolute():
                raise ValueError
            with key_path.open("rb") as key_file:
                encoded = key_file.read(128).strip()
            if not re.fullmatch(rb"[A-Za-z0-9_-]{43}", encoded):
                raise ValueError
            key = base64.b64decode(encoded + b"=", altchars=b"-_", validate=True)
            if base64.urlsafe_b64encode(key).rstrip(b"=") != encoded:
                raise ValueError
            if any(brand_id == other_brand or key_id == other_id or key == other_key
                   for other_brand, other_id, other_key in signers.values()):
                raise ValueError
            signers[brand] = (brand_id, key_id, key)
        return signers
    except (OSError, ValueError, TypeError, binascii.Error):
        raise RuntimeError("ANF_P4_STOP_SIGNER_CONFIG_INVALID") from None


def sign_stop_receipt(scope, signer):
    key_id, key = signer
    payload = {
        **scope.model_dump(), "version": "P4_STOP_V1", "key_id": key_id,
        "stopped_at": datetime.now(timezone.utc).isoformat(),
        "active_operations": 0, "control_channel": "CLOSED",
    }
    return {"payload": payload, "signature": hmac.digest(key, canonical_json(payload), "sha256").hex()}
