"""Employee desktop polling loop. Core alone grants, fences and renews assignments."""
from datetime import datetime, timezone
import json
import logging
import os
from pathlib import Path
import re
from time import monotonic
from uuid import uuid4

import httpx

from .core_files import digest
from .core_files import APP, BRAND, https_origin
from .core_files import _id, _json

LOG = logging.getLogger(__name__)
VERSION = "1.0.0"
SHA256 = re.compile(r"[a-f0-9]{64}")
COMPLETION_STATES = ("UPLOAD_PENDING", "VALIDATING", "EXECUTION_COMPLETED")


def run_web_assignment(*args, **kwargs):
    from .web_employee import run_web_assignment as deliver
    return deliver(*args, **kwargs)


class ExecutionReconciliationRequired(ValueError):
    pass


def stop_execution_context(assignment, task, resource, generation):
    return {
        "task_id": assignment["task_id"], "execution_id": assignment["execution_id"],
        "brand_id": assignment["brand_id"], "application_id": assignment["application_id"],
        "store_id": task["shop_id"], "resource_id": resource, "resource_generation": generation,
        "lease_id": assignment["lease_id"], "fencing_token": assignment["fencing_token"],
        "input_sha256": task["standard_sha256"],
    }


def portable_stop_context(remote, assignment, task):
    if task.get("stop_proof_required") is not True:
        raise ExecutionReconciliationRequired("P4_STOP_PROOF_TRUST_UNAVAILABLE")
    return stop_execution_context(
        assignment, task, _id(remote.headers.get("X-P4-Resource-Id")),
        int(remote.headers["X-P4-Resource-Generation"]),
    )


def persist(path, value):
    temp = path.with_suffix(".new")
    with temp.open("w", encoding="utf-8") as stream:
        json.dump(value, stream)
        stream.flush()
        os.fsync(stream.fileno())
    temp.replace(path)


def collector_online(local):
    status = _json(local.get("/api/v1/p4-device-status"))
    return status["ready"] is True


class Worker:
    def __init__(self, core, remote, local, resource, generation, journal, *, scope=(BRAND, APP),
                 runner=None, online=None, task_id=None, runtime_version=VERSION):
        self.runtime_version = runtime_version
        self.scope = scope
        self.task_id = task_id
        self.runner, self.online = runner or run_web_assignment, online or collector_online
        self.core, self.remote, self.local = core, remote, local
        self.rid, self.gen = _id(resource), int(generation)
        if self.gen < 1:
            raise ValueError("INVALID_RESOURCE_GENERATION")
        self.resource = "resources/" + self.rid
        self.journal = Path(journal)
        self.next_renewal = 0

    def heartbeat(self):
        row = _json(self.core.get(self.resource))
        return _json(self.core.post(self.resource + "/heartbeats", json={
            "resource_generation": self.gen, "expected_revision": row["revision"], "event_id": uuid4().hex,
            "runtime_version": self.runtime_version, "observed_at": datetime.now(timezone.utc).isoformat()}))

    @staticmethod
    def lease_headers(assignment):
        return {
            "X-P4-Execution-Id": assignment["execution_id"],
            "X-P4-Lease-Id": assignment["lease_id"],
            "X-P4-Fencing-Token": str(assignment["fencing_token"]),
        }

    def read_back_result(self, assignment, report):
        task_id, execution_id = _id(assignment["task_id"]), _id(assignment["execution_id"])
        response = self.remote.get(f"/api/p4/v1/tasks/{task_id}/input", headers=self.lease_headers(assignment))
        if response.status_code == 409:
            raise ExecutionReconciliationRequired("RESULT_READBACK_LEASE_UNCONFIRMED")
        task = _json(response)
        if not isinstance(task, dict) or (
            task.get("task_id"), task.get("execution_id"), task.get("brand_id"), task.get("application_id")
        ) != (task_id, execution_id, *self.scope):
            raise ExecutionReconciliationRequired("RESULT_READBACK_SCOPE_MISMATCH")
        try:
            if self.scope[1] == "p4-aape-price-verification":
                from .aape_scope import registration
                from .core_files import digest as result_digest
                fact = task["review_result"]
                if (not task.get("stop_proof_required") or task["tool"] != "aape"
                        or (task["brand_id"], task["shop_id"]) != registration()
                        or fact["producer"] != "FUNCTIONS" or fact["result_sha256"] != report["result_sha256"]
                        or fact["result_sha256"] != result_digest(task["result"])
                        or fact["standard_sha256"] != task["standard_sha256"]
                        or fact["capture_sha256"] != task["capture_sha256"]
                        or fact["complete"] != task["result"]["complete"] or fact["outcome"] != task["result"]["outcome"]):
                    raise ValueError("AAPE_RESULT_READBACK_MISMATCH")
            expected_receipt = {
                "task_id": task_id,
                "execution_id": execution_id,
                "result_id": _id(report["result_id"]),
                "result_sha256": report["result_sha256"],
            }
            archive = task["file_archive"]
            output = archive["output"]
            files = output["files"]
            result = task["result"]
            digest = result["output_sha256"]
            size = result["output_size"]
            if (
                not SHA256.fullmatch(expected_receipt["result_sha256"])
                or report != expected_receipt
                or task["result_receipt"] != expected_receipt
                or task["state"] not in {"COMPLETED", "INCOMPLETE"}
                or archive["state"] != "VERIFIED" or output["state"] != "VERIFIED"
                or len(files) != 1 or not SHA256.fullmatch(digest)
                or type(size) is not int or size <= 0
                or files[0]["sha256"] != digest or files[0]["size"] != size
            ):
                raise ValueError("RESULT_READBACK_MISMATCH")
            verified_output = {"file_id": _id(files[0]["file_id"]), "sha256": digest, "size": size}
            if self.scope[1] == "p4-aape-price-verification":
                verified_output["dispatch_issued_at"] = task["dispatch_issued_at"]
            if task.get("stop_proof_required") is True:
                if not SHA256.fullmatch(task["standard_sha256"]):
                    raise ValueError("STOP_PROOF_INPUT_HASH_MISSING")
                verified_output["stop_context"] = {
                    **stop_execution_context(assignment, task, self.rid, self.gen),
                    "local_run_id": expected_receipt["result_id"],
                }
            return verified_output
        except (IndexError, KeyError, TypeError, ValueError):
            raise ExecutionReconciliationRequired("RESULT_READBACK_UNCONFIRMED") from None

    def record_stop_proof(self, pending, assignment):
        context = pending["verified_output"].get("stop_context")
        if self.scope[1] == "p4-aape-price-verification" and (
                not context or pending.get("stop_proof_missing")
                or self.local is None and not (pending.get("stop_proof") or pending.get("stop_proof_receipt"))):
            raise ExecutionReconciliationRequired("AAPE_STOP_PROOF_UNCONFIRMED")
        if context is None or pending.get("stop_proof_missing") or pending.get("stop_proof_receipt"):
            return
        if "stop_proof" not in pending:
            path = {
                "p4-anf-hco-review": "/api/p4-stop-receipts",
                "p4-bape-price-verification": "/api/v1/brands/BAPE/prices/p4-stop-receipts",
                "p4-aape-price-verification": "/api/v1/brands/AAPE/prices/p4-stop-receipts",
            }[self.scope[1]]
            response = self.local.post(path, json=context)
            if response.status_code == 409:
                try:
                    body = response.json()
                    waiting = "P4_STOP_NOT_CONFIRMED" in (body.get("message"), body.get("detail"))
                except (AttributeError, ValueError):
                    waiting = False
                if waiting:
                    # The tool may have committed its result while the dedicated browser is still closing.
                    # The next bounded worker poll uses the same durable result and does not rerun the tool.
                    raise RuntimeError("P4_STOP_NOT_CONFIRMED")
            if response.status_code in {404, 409, 503}:
                if self.scope[1] == "p4-aape-price-verification":
                    raise ExecutionReconciliationRequired("AAPE_STOP_PROOF_UNCONFIRMED")
                pending["stop_proof_missing"] = True
                persist(self.journal, pending)
                return
            if len(response.content) > 4096:
                raise ExecutionReconciliationRequired("STOP_PROOF_RESPONSE_INVALID")
            proof = _json(response)
            fields = {"version", "key_id", "stopped_at", "active_operations", "control_channel"}
            if (
                not isinstance(proof, dict) or proof.keys() != {"payload", "signature"}
                or not isinstance(proof["payload"], dict) or proof["payload"].keys() != set(context) | fields
                or any(proof["payload"][key] != value for key, value in context.items())
                or not isinstance(proof["signature"], str) or not SHA256.fullmatch(proof["signature"])
                or any(type(value) not in (str, int) for value in proof["payload"].values())
            ):
                raise ExecutionReconciliationRequired("STOP_PROOF_RESPONSE_INVALID")
            if pending["report"].get("failure") == "BAPE_NO_EXPORT" and proof["payload"]["version"] != "P4_BAPE_NO_EXPORT_V1":
                raise ExecutionReconciliationRequired("STOP_PROOF_BINDING_MISMATCH")
            pending["stop_proof"] = proof
            persist(self.journal, pending)

        proof = pending["stop_proof"]
        task_id = assignment["task_id"]
        confirmed = _json(self.remote.post(f"/api/p4/v1/tasks/{task_id}/stop-proof",
                                           json=proof, headers=self.lease_headers(assignment)))
        if confirmed != {"task_id": task_id, "execution_id": assignment["execution_id"],
                         "proof_sha256": digest(proof), "state": "RECORDED"}:
            raise ExecutionReconciliationRequired("STOP_PROOF_RECEIPT_UNCONFIRMED")
        pending["stop_proof_receipt"] = confirmed
        persist(self.journal, pending)

    def complete_portable(self, pending, assignment, lease, event):
        if pending["report"].get("failure") == "BAPE_NO_EXPORT":
            if self.scope[1] != "p4-bape-price-verification":
                raise ExecutionReconciliationRequired("UNEXPECTED_ASSIGNMENT_SCOPE")
            pending["verified_output"] = {"stop_context": pending["report"]["stop_context"]}
            self.record_stop_proof(pending, assignment)
            if not pending.get("stop_proof_receipt"):
                raise ExecutionReconciliationRequired("STOP_PROOF_RECEIPT_UNCONFIRMED")
            response = event("FAILED", 2)
            if (response.get("event_id") != assignment["task_id"] + "-2"
                    or response.get("dispatch_state") != "FAILED" or response.get("lease_current") is not False
                    or response.get("closure_state") != "RECEIVED"):
                raise ExecutionReconciliationRequired("CLOSURE_RECEIPT_UNCONFIRMED")
            persist(self.journal.with_name("closure-" + assignment["execution_id"] + ".json"), response)
            self.journal.unlink()
            return True
        if "verified_output" not in pending:
            pending["verified_output"] = self.read_back_result(assignment, pending["report"])
            pending["next_event"] = 2
            persist(self.journal, pending)

        self.record_stop_proof(pending, assignment)
        index = pending.get("next_event")
        if type(index) is not int or not 2 <= index <= 4:
            raise ExecutionReconciliationRequired("INVALID_COMPLETION_JOURNAL")
        tid = assignment["task_id"]
        for current in range(index, 5):
            state = COMPLETION_STATES[current - 2]
            response = event(state, current)
            if not isinstance(response, dict):
                raise ExecutionReconciliationRequired("EXECUTION_RECEIPT_UNCONFIRMED")
            revision = response.get("execution_revision")
            proof_accepted = current == 4 and "stop_proof_receipt" in pending and response.get("closure_state") == "RECEIVED"
            if (
                response.get("event_id") != f"{tid}-{current}"
                or response.get("dispatch_state") != state
                or type(revision) is not int or revision < 1
                or not proof_accepted and response.get("lease_current") is not True
                or current < 4 and response.get("business_validation_required") is not False
            ):
                raise ExecutionReconciliationRequired("EXECUTION_RECONCILIATION_REQUIRED")
            if proof_accepted:
                persist(self.journal.with_name("closure-" + assignment["execution_id"] + ".json"), response)
                self.journal.unlink()
                return True
            if current < 4:
                pending["next_event"] = current + 1
                persist(self.journal, pending)
        pending["closure"] = {
            **lease,
            "expected_revision": revision,
            "idempotency_key": tid + "-close",
            "cleanup_state": "PENDING",
            "stop_evidence_ref": pending["report"]["result_id"],
            "cleanup_evidence_ref": pending["report"]["result_sha256"],
        }
        persist(self.journal, pending)

    def check_resume(self, pending):
        resume = getattr(self, "resume_execution_id", None)
        if resume and (pending.get("assignment", {}).get("execution_id") != resume
                       or (self.scope[1] == "p4-aape-price-verification" and (
                           not isinstance(pending.get("report"), dict) or not pending["report"].get("result_id")))):
            raise ExecutionReconciliationRequired("ORIGINAL_REVIEW_REQUIRED")

    def step(self):
        pending = json.loads(self.journal.read_text("utf8")) if self.journal.exists() else {}
        self.check_resume(pending)
        if not pending:
            if not self.online(self.local):
                return
            hb = self.heartbeat()
            pending = {"claim": {"expected_revision": hb["revision"], "resource_generation": self.gen,
                                 "idempotency_key": uuid4().hex}}
            persist(self.journal, pending)
        if "assignment" not in pending:
            reply = self.core.post(self.resource + "/claims", json=pending["claim"])
            if reply.status_code == 409 and (reply.json().get("error") or {}).get("code") == "REVISION_CONFLICT":
                self.journal.unlink()
                return
            claim = _json(reply)["assignment"]
            if claim is None:
                self.journal.unlink()
                return
            if (claim.get("brand_id"), claim.get("application_id"), claim.get("source_application"),
                    claim.get("message_type")) != (*self.scope, "ops-p4-review", "EXECUTION_ASSIGNMENT"):
                raise ValueError("UNEXPECTED_ASSIGNMENT_SCOPE")
            self.check_task(claim)
            pending = {"assignment": claim}
            persist(self.journal, pending)
        a = pending["assignment"]
        self.check_task(a)
        eid, tid = _id(a["execution_id"]), _id(a["task_id"])
        url = "executions/" + eid
        lease = {"resource_id": self.rid, "resource_generation": self.gen, "lease_id": _id(a["lease_id"]),
                 "fencing_token": a["fencing_token"]}

        def verify():
            check = _json(self.core.post(url + "/lease-checks", json={
                **lease, "task_id": tid, "brand_id": self.scope[0], "application_id": self.scope[1]}))
            if any(check.get(k) != v for k, v in {**lease, "task_id": tid, "execution_id": eid,
                                                  "brand_id": self.scope[0], "application_id": self.scope[1]}.items()):
                raise ValueError("LEASE_SCOPE_MISMATCH")
            if monotonic() >= self.next_renewal:
                self.heartbeat()
                _json(self.core.post(url + "/lease-renewals", json={
                    **lease, "expected_revision": check["execution_revision"], "idempotency_key": uuid4().hex}))
                self.next_renewal = monotonic() + 8

        def event(state, index):
            result_ref = None
            if index >= 3:
                result_ref = pending["report"]["result_id"] if self.task_id is not None else tid
            return _json(self.core.post(url + "/events", json={
                **a, "message_type": "EXECUTION_REPORT", "status": state, "event_revision": index,
                "event_id": tid + "-" + str(index), "progress": 100 if index == 4 else 1,
                "result_ref": result_ref, "error_code": "BAPE_NO_EXPORT" if state == "FAILED" else None}))

        if "report" not in pending:
            event("RUNNING", 1)
            receipt = self.runner(self.remote, self.local, a, verify_lease=verify)
            pending["report"] = receipt
            persist(self.journal, pending)
        if self.task_id is not None:
            if "closure_reply" in pending:
                raise ExecutionReconciliationRequired("P4_CLOSURE_REVIEW_PENDING")
            if "closure" not in pending:
                if self.complete_portable(pending, a, lease, event):
                    return True
            elif "verified_output" not in pending:
                raise ExecutionReconciliationRequired("RESULT_READBACK_UNCONFIRMED")
        elif "closure" not in pending:
            for index, state in enumerate(COMPLETION_STATES, 2):
                response = event(state, index)
                if response.get("business_validation_required"):
                    raise ExecutionReconciliationRequired("EXECUTION_RECONCILIATION_REQUIRED")
            pending["closure"] = {**lease, "expected_revision": response["execution_revision"],
                                  "idempotency_key": tid + "-close", "cleanup_state": "VERIFIED",
                                  "stop_evidence_ref": pending["report"]["result_id"],
                                  "cleanup_evidence_ref": pending["report"]["result_sha256"]}
            persist(self.journal, pending)
        closed = _json(self.core.post(url + "/closure-evidence", json=pending["closure"]))
        if self.task_id is not None:
            if (
                not isinstance(closed, dict) or closed.get("execution_id") != eid
                or closed.get("closure_state") not in {"RECEIVED", "CLEANUP_PENDING", "REVIEW_REQUIRED"}
            ):
                raise ExecutionReconciliationRequired("CLOSURE_RECEIPT_UNCONFIRMED")
            if closed["closure_state"] != "RECEIVED":
                pending["closure_reply"] = closed
                persist(self.journal, pending)
                raise ExecutionReconciliationRequired("P4_CLOSURE_REVIEW_PENDING")
        if closed.get("execution_id") != eid or closed.get("closure_state") not in {"RECEIVED", "CLEANUP_PENDING"}:
            raise ValueError("CLOSURE_RECEIPT_UNCONFIRMED")
        persist(self.journal.with_name("closure-" + eid + ".json"), closed)
        self.journal.unlink()
        return True

    def check_task(self, assignment):
        if self.task_id is not None and assignment.get("task_id") != self.task_id:
            raise ValueError("UNEXPECTED_ASSIGNMENT_TASK")


def serve_managed_device(root, local_origin, ui_token, stop):
    """IT provisions one HTTPS gateway and a resource credential, separate from the web session."""
    origin = https_origin(os.environ["BIORE_DEVICE_ORIGIN"])
    rid, generation = os.environ["BIORE_RESOURCE_ID"], int(os.environ["BIORE_RESOURCE_GENERATION"])
    bearer = os.environ["BIORE_DEVICE_BEARER"]
    if not bearer:
        raise ValueError("DEVICE_CREDENTIAL_REQUIRED")
    with (httpx.Client(base_url=origin + "/api/core/v1/automation/", trust_env=False,
                       headers={"Authorization": "Bearer " + bearer}, timeout=8) as core,
          httpx.Client(base_url=origin, trust_env=False, timeout=20, headers={
              "Authorization": "Bearer " + bearer, "X-P4-Resource-Id": rid,
              "X-P4-Resource-Generation": str(generation)}) as remote,
          httpx.Client(base_url=local_origin, headers={"Authorization": "Bearer " + ui_token},
                       timeout=30, trust_env=False) as local):
        worker = Worker(core, remote, local, rid, generation, root / "web-assignment.json")
        while not stop.is_set():
            try:
                worker.step()
            except (httpx.HTTPError, OSError, ValueError, RuntimeError, KeyError) as exc:
                # The response body and request headers can contain employee data.
                LOG.warning("Biore device poll deferred (%s)", type(exc).__name__)
            stop.wait(5)
