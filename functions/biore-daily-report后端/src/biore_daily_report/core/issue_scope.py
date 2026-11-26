"""Narrowly identify historical warnings created outside the authorized scope."""

from typing import Any


def is_out_of_scope_legacy_issue(issue: dict[str, Any]) -> bool:
    pending = issue.get("pending") or {}
    return (
        issue.get("code") == "MANUAL_DAILY_FIELDS_PENDING"
        and pending.get("kind") == "manual_daily_fields"
        and pending.get("key") in {"退款与体验", "咨询与客服"}
    )
