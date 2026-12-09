"""Bind a V24 verification to P4 and attest to the dedicated browser closing."""

from base64 import urlsafe_b64decode, urlsafe_b64encode
from datetime import datetime, timezone
from hashlib import sha256
import hmac
import json
from pathlib import Path
import re
from typing import Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .platform import canonical
from .web_device_worker import persist


ID = r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$"
RUN_ID = r"^[a-f0-9]{32}$"
APP = "p4-bape-price-verification"


class Execution(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    task_id: str = Field(pattern=ID)
    execution_id: str = Field(pattern=ID)
    brand_id: str = Field(pattern=ID)
    application_id: Literal[APP]
    store_id: str = Field(pattern=ID)
    resource_id: str = Field(pattern=ID)
    resource_generation: int = Field(gt=0)
    lease_id: str = Field(pattern=ID)
    fencing_token: int = Field(gt=0)
    input_sha256: str = Field(pattern=r"^[a-f0-9]{64}$")


class ReceiptRequest(Execution):
    local_run_id: str = Field(pattern=RUN_ID)


def configured_signer(raw, store, bearer):
    if raw is None:
        return None
    try:
        data = json.loads(raw)
        if (data.keys() != {"brand_id", "store_id", "key_id", "key_file"} or data["store_id"] != store
                or not all(re.fullmatch(ID, data[k]) for k in ("brand_id", "store_id", "key_id"))):
            raise ValueError
        path = Path(data["key_file"])
        if not path.is_absolute() or path.resolve() != path:
            raise ValueError
        with path.open("rb") as source:
            encoded = source.read(128).strip()
        if not re.fullmatch(rb"[A-Za-z0-9_-]{43}", encoded) or encoded == bearer.encode():
            raise ValueError
        key = urlsafe_b64decode(encoded + b"=")
        if len(key) != 32 or urlsafe_b64encode(key).rstrip(b"=") != encoded:
            raise ValueError
        return data["brand_id"], data["key_id"], key
    except (AttributeError, OSError, TypeError, ValueError):
        raise ValueError("BAPE_STOP_SIGNER_CONFIG_INVALID") from None


def _scope(model, raw):
    try:
        return model.model_validate(raw).model_dump()
    except ValidationError:
        raise HTTPException(422, "BAPE_STOP_SCOPE_INVALID") from None


def _close_run(service, run_id):
    # This is queued on the same single worker as V24's catalog operation.
    run = service.catalog.get(run_id, verification_only=True)
    with service.catalog.timer_lock:
        if run_id in service.catalog.timers:
            return False
    if (run["phase"] != "COMPLETE" or not run["collection_completed_at"] or not run["completed_at"]
            or service.store.has_active_price_work()):
        return False
    service._disconnect()
    backend = service.backend
    return (service.connection["state"] == "NOT_CONNECTED"
            and all(getattr(backend, name) is None for name in ("context", "page", "_pw", "_lock")))


class BapeStopReceipts:
    def __init__(self, root, store, signer):
        if root.resolve() != root:
            raise ValueError("BAPE_STOP_STATE_PATH_INVALID")
        root.mkdir(exist_ok=True)
        self.root, self.store = root, store
        self.brand, self.key_id, self.key = signer
        self.active = None
        self.close_future = None
        for path in root.glob("*.json"):
            row = self._read(path)
            if self._saved_receipt(row) is None:
                # The old browser owner may have disappeared before proving closure.
                raise ValueError("BAPE_STOP_PRIOR_EXECUTION_UNKNOWN")

    def _path(self, task_id):
        return self.root / (sha256(task_id.encode()).hexdigest() + ".json")

    @staticmethod
    def _read(path):
        if path.resolve() != path or path.stat().st_nlink != 1:
            raise ValueError("BAPE_STOP_STATE_PATH_INVALID")
        return json.loads(path.read_text(encoding="utf-8"))

    def _saved_receipt(self, row):
        receipt = row.get("receipt")
        if receipt is None:
            return None
        payload, signature = receipt["payload"], receipt["signature"]
        binding = {**row["scope"], "local_run_id": row["run_id"], "key_id": self.key_id}
        if (payload["brand_id"], payload["store_id"]) != (self.brand, self.store) or any(
                payload.get(name) != value for name, value in binding.items()):
            raise ValueError("BAPE_STOP_STORED_RECEIPT_INVALID")
        if not hmac.compare_digest(signature, hmac.digest(self.key, canonical(payload), "sha256").hex()):
            raise ValueError("BAPE_STOP_STORED_RECEIPT_INVALID")
        return receipt

    def begin(self, scope, task_key, body, file_hash):
        scope = _scope(Execution, scope)
        if (scope["brand_id"], scope["store_id"], scope["task_id"], scope["input_sha256"]) != (
            self.brand, self.store, task_key, file_hash,
        ):
            raise HTTPException(409, "BAPE_STOP_BINDING_MISMATCH")
        path = self._path(scope["task_id"])
        fields = {"scope": scope, "request_sha256": sha256(canonical(body)).hexdigest()}
        if path.exists():
            row = self._read(path)
            if any(row[name] != value for name, value in fields.items()):
                raise HTTPException(409, "BAPE_STOP_BINDING_CONFLICT")
            if row.get("batch_id"):
                return row["batch_id"], False
            return None, False
        if self.active is not None:
            raise HTTPException(409, "BAPE_STOP_PREVIOUS_RUN_PENDING")
        persist(path, fields)
        self.active = scope["task_id"]
        return None, True

    def started(self, task_id, batch):
        path = self._path(task_id)
        row = self._read(path)
        batch_id = batch["id"]
        run_id = batch["verification_run"]["id"]
        if (batch.get("brand_code"), batch.get("store_id"), batch.get("source_hash"),
                batch.get("request", {}).get("mode")) != ("BAPE", self.store, row["scope"]["input_sha256"], "VERIFY"):
            raise HTTPException(409, "BAPE_STOP_BINDING_MISMATCH")
        if not re.fullmatch(RUN_ID, batch_id) or not re.fullmatch(RUN_ID, run_id):
            raise HTTPException(409, "BAPE_STOP_BINDING_MISMATCH")
        persist(path, {**row, "batch_id": batch_id, "run_id": run_id})

    def receipt(self, raw, service):
        expected = _scope(ReceiptRequest, raw)
        run_id = expected.pop("local_run_id")
        path = self._path(expected["task_id"])
        if not path.exists():
            raise HTTPException(404, "BAPE_STOP_RUN_BINDING_NOT_FOUND")
        row = self._read(path)
        if row["scope"] != expected or row.get("run_id") != run_id:
            raise HTTPException(404, "BAPE_STOP_RUN_BINDING_NOT_FOUND")
        receipt = self._saved_receipt(row)
        if receipt is not None:
            return receipt
        if self.active != expected["task_id"]:
            raise HTTPException(409, "P4_STOP_NOT_CONFIRMED")
        if self.close_future is None:
            self.close_future = service.pool.submit(self.close_run, service, run_id)
        if not self.close_future.done():
            raise HTTPException(409, "P4_STOP_NOT_CONFIRMED")
        if self.close_future.exception() is not None:
            raise HTTPException(409, "P4_STOP_NOT_CONFIRMED")
        if self.close_future.result() is not True:
            self.close_future = None
            raise HTTPException(409, "P4_STOP_NOT_CONFIRMED")
        payload = {
            **expected, "local_run_id": run_id, "key_id": self.key_id, "version": "P4_STOP_V1",
            "stopped_at": datetime.now(timezone.utc).isoformat(), "active_operations": 0, "control_channel": "CLOSED",
        }
        receipt = {"payload": payload, "signature": hmac.digest(self.key, canonical(payload), "sha256").hex()}
        persist(path, {**row, "receipt": receipt})
        self.active = self.close_future = None
        return receipt

    close_run = staticmethod(_close_run)


class BapeCollectionStopReceipts(BapeStopReceipts):
    """原关闭证明协议绑定采集ID，关闭操作不读取本机核价或报告。"""

    def bind_collection(self, raw_scope, task_id):
        scope = _scope(Execution, raw_scope)
        self.begin(scope, task_id, {"task_id": task_id}, scope["input_sha256"])
        path = self._path(task_id)
        row = self._read(path)
        if not re.fullmatch(RUN_ID, task_id):
            raise HTTPException(422, "BAPE_CAPTURE_ID_INVALID")
        if row.get("run_id") is None:
            persist(path, {**row, "batch_id": task_id, "run_id": task_id})

    def close_run(self, service, run_id):
        if self.collector.status(run_id)["phase"] != "COMPLETE":
            return False
        self.collector.content(run_id)  # 确认原始文件仍与采集回执一致。
        if service.store.has_active_price_work():
            return False
        service._disconnect()
        backend = service.backend
        return (service.connection["state"] == "NOT_CONNECTED"
                and all(getattr(backend, name) is None for name in ("context", "page", "_pw", "_lock")))
