"""Core execution envelope helpers; this does not authenticate a sender."""
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

from jsonschema import Draft202012Validator, FormatChecker

SCHEMA_ROOT = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent.parent))
SCHEMA_PATH = SCHEMA_ROOT / "backend" / "docs" / "execution-envelope.schema.json"


def validator(schema_path=SCHEMA_PATH):
    schema = json.loads(Path(schema_path).read_text(encoding="utf-8"))
    return Draft202012Validator(schema, format_checker=FormatChecker())


def validate_assignment(assignment, schema_validator, now=None, agent_version=None):
    schema_validator.validate(assignment)
    if assignment["message_type"] != "EXECUTION_ASSIGNMENT" or assignment["execution_target"] != "EMPLOYEE_AGENT":
        raise ValueError("not an employee agent assignment")
    if assignment["source_application"] == "ops-platform-validation":
        raise ValueError("cloud validation tasks are not employee agent assignments")
    now = now or datetime.now(timezone.utc)
    issued = datetime.fromisoformat(assignment["issued_at"].replace("Z", "+00:00"))
    expires = datetime.fromisoformat(assignment["expires_at"].replace("Z", "+00:00"))
    if issued > now or expires <= now or issued >= expires:
        raise ValueError("assignment outside validity period")
    if agent_version is not None:
        parts = agent_version.split(".")
        if len(parts) != 3 or any(not p.isascii() or not p.isdigit() for p in parts):
            raise ValueError("unsupported agent version")
        if tuple(map(int, parts)) < tuple(map(int, assignment["required_agent_version"].split("."))):
            raise ValueError("agent version too old")


def make_report(assignment, schema_validator, event_id, revision, status, progress=0, error_code=None, result_ref=None):
    report = dict(assignment)
    report.update(message_type="EXECUTION_REPORT", event_id=event_id, event_revision=revision,
                  status=status, progress=progress, result_ref=result_ref, error_code=error_code)
    schema_validator.validate(report)
    return report
