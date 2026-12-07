import copy
import unittest
from datetime import datetime, timezone
from jsonschema import ValidationError

from execution_contract import validator, validate_assignment, make_report


def assignment():
    return {"protocol_version": "1.1-draft.1", "message_type": "EXECUTION_ASSIGNMENT",
            "source_application": "ops-p1-data", "task_id": "synthetic-task", "task_type": "synthetic-noop",
            "application_id": "synthetic-app", "brand_id": "synthetic-brand", "target_account_ref": "synthetic-account",
            "execution_target": "EMPLOYEE_AGENT", "payload_schema_version": "1.0.0", "payload_ref": "synthetic-payload",
            "issued_at": "2026-01-01T00:00:00Z", "expires_at": "2027-01-01T00:00:00Z", "idempotency_key": "synthetic-key",
            "required_runtime_capabilities": ["synthetic-noop"], "required_agent_version": "1.0.0",
            "execution_id": "synthetic-execution", "lease_id": "synthetic-lease", "fencing_token": 1}


class ContractTests(unittest.TestCase):
    def setUp(self):
        self.v = validator()
        self.now = datetime(2026, 6, 1, tzinfo=timezone.utc)

    def test_assignment_and_report_use_core_schema(self):
        item = assignment()
        validate_assignment(item, self.v, self.now)
        report = make_report(item, self.v, "event-1", 1, "WAITING_FOR_USER")
        self.assertEqual(report["lease_id"], item["lease_id"])
        self.assertEqual(report["fencing_token"], item["fencing_token"])
        self.assertEqual(report["payload_ref"], item["payload_ref"])

    def test_expired_wrong_target_and_unknown_fields_rejected(self):
        item = assignment()
        with self.assertRaises(ValueError):
            validate_assignment(item, self.v, datetime(2028, 1, 1, tzinfo=timezone.utc))
        altered = copy.deepcopy(item)
        altered["execution_target"] = "SERVER_WORKER"
        with self.assertRaises(ValidationError):
            validate_assignment(altered, self.v, self.now)
        altered = copy.deepcopy(item)
        altered["script"] = "never execute"
        with self.assertRaises(ValidationError):
            validate_assignment(altered, self.v, self.now)

    def test_agent_version_must_meet_required_minimum(self):
        item = assignment()
        validate_assignment(item, self.v, self.now, "1.0.0")
        with self.assertRaisesRegex(ValueError, "too old"):
            validate_assignment(item, self.v, self.now, "0.9.0")
        with self.assertRaisesRegex(ValueError, "unsupported"):
            validate_assignment(item, self.v, self.now, "1.0.0-dev")

    def test_cloud_validation_source_cannot_be_relabelled_as_employee_assignment(self):
        item = assignment()
        item["source_application"] = "ops-platform-validation"
        with self.assertRaisesRegex(ValueError, "cloud validation"):
            validate_assignment(item, self.v, self.now)


if __name__ == "__main__":
    unittest.main()
