"""Shared BAPE task binding, persisted stop receipts and strict wire validation."""
from base64 import urlsafe_b64decode, urlsafe_b64encode
from datetime import datetime, timezone
from hashlib import sha256
import hmac
import json
from pathlib import Path
import re
from .core_files import canonical
from .web_device_worker import persist
ID = r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$"
RUN_ID = r"^[a-f0-9]{32}$"
APP = "p4-bape-price-verification"
SHA256_PATTERN = r"^[a-f0-9]{64}$"

class ProtocolError(ValueError):
    def __init__(self, status_code, detail):
        self.status_code, self.detail = status_code, detail
        super().__init__(detail)


def execution_scope(raw, receipt=False):
    return _price_scope(raw, receipt, APP)


def aape_execution_scope(raw, receipt=False):
    from .aape_scope import APP as AAPE_APP, registration
    scope = _price_scope(raw, receipt, AAPE_APP)
    if (scope["brand_id"], scope["store_id"]) != registration():
        raise ProtocolError(422, "AAPE_STOP_SCOPE_INVALID")
    return scope


def _price_scope(raw, receipt, application_id):
    ids = ('task_id','execution_id','brand_id','store_id','resource_id','lease_id')
    numbers = ('resource_generation','fencing_token')
    required = {*ids,*numbers,'application_id','input_sha256'} | ({'local_run_id'} if receipt else set())
    if not isinstance(raw, dict) or raw.keys() != required:
        raise ProtocolError(422, 'BAPE_STOP_SCOPE_INVALID')
    if any(not isinstance(raw[k], str) or not re.fullmatch(ID, raw[k]) for k in ids):
        raise ProtocolError(422, 'BAPE_STOP_SCOPE_INVALID')
    if any(not isinstance(raw[k], int) or isinstance(raw[k], bool) or raw[k] <= 0 for k in numbers):
        raise ProtocolError(422, 'BAPE_STOP_SCOPE_INVALID')
    if (raw['application_id'] != application_id or not isinstance(raw['input_sha256'], str)
            or not re.fullmatch(SHA256_PATTERN, raw['input_sha256'])
            or receipt and (not isinstance(raw['local_run_id'], str) or not re.fullmatch(RUN_ID, raw['local_run_id']))):
        raise ProtocolError(422, 'BAPE_STOP_SCOPE_INVALID')
    return {k:int(v) if k in numbers else str(v) for k,v in raw.items()}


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

class StopReceiptState:
    proof_version = "P4_STOP_V1"
    error = ProtocolError
    validate_scope = staticmethod(execution_scope)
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
        scope = self.validate_scope(scope)
        if (scope["brand_id"], scope["store_id"], scope["task_id"], scope["input_sha256"]) != (
            self.brand, self.store, task_key, file_hash,
        ):
            raise self.error(409, "BAPE_STOP_BINDING_MISMATCH")
        path = self._path(scope["task_id"])
        fields = {"scope": scope, "request_sha256": sha256(canonical(body)).hexdigest()}
        if path.exists():
            row = self._read(path)
            if any(row[name] != value for name, value in fields.items()):
                raise self.error(409, "BAPE_STOP_BINDING_CONFLICT")
            if row.get("batch_id"):
                return row["batch_id"], False
            return None, False
        if self.active is not None:
            raise self.error(409, "BAPE_STOP_PREVIOUS_RUN_PENDING")
        persist(path, fields)
        self.active = scope["task_id"]
        return None, True

    def receipt(self, raw, service):
        expected = self.validate_scope(raw, receipt=True)
        run_id = expected.pop("local_run_id")
        path = self._path(expected["task_id"])
        if not path.exists():
            raise self.error(404, "BAPE_STOP_RUN_BINDING_NOT_FOUND")
        row = self._read(path)
        if row["scope"] != expected or row.get("run_id") != run_id:
            raise self.error(404, "BAPE_STOP_RUN_BINDING_NOT_FOUND")
        receipt = self._saved_receipt(row)
        if receipt is not None:
            return receipt
        if self.active != expected["task_id"]:
            raise self.error(409, "P4_STOP_NOT_CONFIRMED")
        if self.close_future is None:
            self.close_future = service.pool.submit(self.close_run, service, run_id)
        if not self.close_future.done():
            raise self.error(409, "P4_STOP_NOT_CONFIRMED")
        if self.close_future.exception() is not None:
            raise self.error(409, "P4_STOP_NOT_CONFIRMED")
        if self.close_future.result() is not True:
            self.close_future = None
            raise self.error(409, "P4_STOP_NOT_CONFIRMED")
        payload = {
            **expected, "local_run_id": run_id, "key_id": self.key_id, "version": self.proof_version,
            "stopped_at": datetime.now(timezone.utc).isoformat(), "active_operations": 0, "control_channel": "CLOSED",
        }
        receipt = {"payload": payload, "signature": hmac.digest(self.key, canonical(payload), "sha256").hex()}
        persist(path, {**row, "receipt": receipt})
        self.active = self.close_future = None
        return receipt



class CollectionReceiptState(StopReceiptState):
    """原关闭证明协议绑定采集ID，关闭操作不读取本机核价或报告。"""

    def bind_collection(self, raw_scope, task_id):
        scope = self.validate_scope(raw_scope)
        self.begin(scope, task_id, {"task_id": task_id}, scope["input_sha256"])
        path = self._path(task_id)
        row = self._read(path)
        if not re.fullmatch(RUN_ID, task_id):
            raise self.error(422, "BAPE_CAPTURE_ID_INVALID")
        if row.get("run_id") is None:
            persist(path, {**row, "batch_id": task_id, "run_id": task_id})

    def close_run(self, service, run_id):
        if self.collector.status(run_id)["phase"] != "COMPLETE":
            return False
        self.collector.content(run_id)
        if service.store.has_active_price_work():
            return False
        service._disconnect()
        backend = service.backend
        return (service.connection["state"] == "NOT_CONNECTED"
                and all(getattr(backend, name) is None for name in ("context", "page", "_pw", "_lock")))


class RawCollectionReceipts(CollectionReceiptState):
    """Only the embedded collector persists the no-submission marker."""

    def close_run(self, service, run_id):
        status = self.collector.status(run_id)
        if status["phase"] == "COMPLETE":
            return super().close_run(service, run_id)
        if (status["phase"] != "FAILED" or status.get("submission_started") is not False
                or status.get("id") != run_id or status.get("shop_id") != self.store
                or service.store.has_active_price_work()):
            return False
        service._disconnect()
        if (service.connection["state"] != "NOT_CONNECTED" or
                any(getattr(service.backend, name) is not None for name in ("context", "page", "_pw", "_lock"))):
            return False
        self.proof_version = "P4_BAPE_NO_EXPORT_V1"
        return True


class AapeCollectionReceiptState(CollectionReceiptState):
    validate_scope = staticmethod(aape_execution_scope)

    @classmethod
    def read_closed(cls, root, signer, context, dispatched_at):
        """A restarted worker can only replay an already signed, task-bound receipt."""
        from .stop_proof import StopProofVerifier, TrustedSigner
        expected = cls.validate_scope(context, receipt=True)
        brand, key_id, credential = signer
        tid = expected["task_id"]
        if (brand != expected["brand_id"] or expected["local_run_id"] != tid
                or root.resolve() != root or not root.is_dir()):
            raise ValueError("AAPE_STOP_SCOPE_INVALID")
        row = cls._read(root / (sha256(tid.encode()).hexdigest() + ".json"))
        scope = {k: v for k, v in expected.items() if k != "local_run_id"}
        if (row["scope"] != scope or row["run_id"] != tid or row["batch_id"] != tid
                or row["request_sha256"] != sha256(canonical({"task_id": tid})).hexdigest()):
            raise ValueError("AAPE_STOP_SCOPE_INVALID")
        signer_scope = (brand, expected["application_id"], expected["store_id"])
        verifier = StopProofVerifier({key_id: TrustedSigner(signer_scope, credential)})
        verifier.verify(row["receipt"], expected, dispatched_at=dispatched_at)
        return row["receipt"]
