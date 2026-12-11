"""Lease-bound transport for brand collectors; never calculates a business result."""
from .core_files import digest
from .core_files import _id, _json


APPS = {"rapido": "p4-rapido-review", "columbia": "p4-columbia-review"}


class BrandCaptureBridge:
    def __init__(self, remote, assignment, tool, *, verify_lease):
        if tool not in APPS or assignment.get("application_id") != APPS[tool]:
            raise ValueError("BRAND_ASSIGNMENT_SCOPE_MISMATCH")
        self.remote, self.assignment, self.tool = remote, dict(assignment), tool
        self.verify_lease = verify_lease
        self.tid, self.eid = _id(assignment["task_id"]), _id(assignment["execution_id"])
        if assignment.get("payload_ref") != self.tid or assignment.get("execution_target") != "EMPLOYEE_AGENT":
            raise ValueError("BRAND_ASSIGNMENT_SCOPE_MISMATCH")
        self.headers = {"X-P4-Execution-Id": self.eid, "X-P4-Lease-Id": _id(assignment["lease_id"]),
                        "X-P4-Fencing-Token": str(assignment["fencing_token"])}
        self.path = f"/api/p4/v1/{tool}/tasks/{self.tid}"

    def context(self):
        self.verify_lease()
        value = _json(self.remote.get(self.path + "/collector-context", headers=self.headers))
        if (value.get("task_id"), value.get("execution_id"), value.get("tool"),
            value.get("brand_id"), value.get("application_id")) != (
            self.tid, self.eid, self.tool, self.assignment["brand_id"], APPS[self.tool]):
            raise ValueError("BRAND_COLLECTOR_CONTEXT_MISMATCH")
        if not isinstance(value.get("standard_files"), list) or "files" in value or "parameters" in value:
            raise ValueError("BRAND_COLLECTOR_CONTEXT_MISMATCH")
        return value

    def capture(self, packet):
        context = self.context()
        if not isinstance(packet, dict) or (packet.get("task_id"), packet.get("standard_sha256"),
            packet.get("operation")) != (self.tid, context["standard_sha256"], context["operation"]):
            raise ValueError("BRAND_CAPTURE_BINDING_MISMATCH")
        # Only raw collector material crosses this boundary; local verdicts are ignored.
        raw = {key: packet[key] for key in ("task_id", "standard_sha256", "operation",
               "collection_complete", "records", "files", "platform_identity") if key in packet}
        self.verify_lease()
        task = _json(self.remote.post(self.path + "/collector-captures", headers=self.headers, json=raw))
        fact = task.get("review_result", {})
        if (task.get("task_id"), task.get("execution_id"), task.get("standard_sha256"),
            task.get("capture_sha256")) != (self.tid, self.eid, context["standard_sha256"], digest(raw)):
            raise ValueError("BRAND_CAPTURE_RECEIPT_MISMATCH")
        if task.get("result") is not None and (
            fact.get("producer") != "FUNCTIONS" or fact.get("result_sha256") != digest(task["result"])
            or fact.get("standard_sha256") != context["standard_sha256"]
            or fact.get("capture_sha256") != digest(raw)):
            raise ValueError("BRAND_CAPTURE_RECEIPT_MISMATCH")
        self.verify_lease()
        return task

    def coupon_review(self, packet):
        context = self.context()
        if self.tool != "rapido" or context.get("operation") != "coupon" or not isinstance(packet, dict):
            raise ValueError("BRAND_COUPON_SCOPE_MISMATCH")
        if packet.get("standard_sha256") != context["standard_sha256"]:
            raise ValueError("BRAND_CAPTURE_BINDING_MISMATCH")
        self.verify_lease()
        task = _json(self.remote.post(self.path + "/collector-coupon-reviews", headers=self.headers, json=packet))
        fact = task.get("review_result", {})
        if ((task.get("task_id"), task.get("execution_id"), task.get("brand_id"), task.get("application_id")) != (
                self.tid, self.eid, self.assignment["brand_id"], APPS[self.tool]) or
                task.get("standard_sha256") != context["standard_sha256"] or
                task.get("capture_sha256") != packet.get("capture_sha256") or
                task.get("coupon_review_revision") != packet.get("expected_revision", -1) + 1 or
                not isinstance(task.get("result"), dict) or fact.get("producer") != "FUNCTIONS" or
                fact.get("result_sha256") != digest(task["result"]) or
                fact.get("standard_sha256") != context["standard_sha256"] or
                fact.get("capture_sha256") != packet.get("capture_sha256")):
            raise ValueError("BRAND_COUPON_RECEIPT_MISMATCH")
        self.verify_lease()
        return task

    def result(self):
        self.verify_lease()
        return _json(self.remote.get(self.path + "/collector-result", headers=self.headers))
