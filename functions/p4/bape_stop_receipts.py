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

from .core_files import canonical
from .bape_stop_protocol import StopReceiptState, CollectionReceiptState, configured_signer, ID, RUN_ID, APP, SHA256_PATTERN
from .web_device_worker import persist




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
    input_sha256: str = Field(pattern=SHA256_PATTERN)


class ReceiptRequest(Execution):
    local_run_id: str = Field(pattern=RUN_ID)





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


class BapeStopReceipts(StopReceiptState):
    error = HTTPException

    @staticmethod
    def validate_scope(raw, receipt=False):
        return _scope(ReceiptRequest if receipt else Execution, raw)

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

    close_run = staticmethod(_close_run)


class BapeCollectionStopReceipts(CollectionReceiptState, BapeStopReceipts):
    pass
