from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from ..core.models import Issue, RunStatus


@dataclass(frozen=True)
class RunResult:
    status: RunStatus
    report_path: Path | None
    exception_path: Path
    manifest_path: Path
    issues: tuple[Issue, ...]


def status_from_issues(issues: list[Issue]) -> RunStatus:
    if any(issue.severity.value == "error" for issue in issues):
        return RunStatus.FAILED
    if issues:
        return RunStatus.COMPLETED_WITH_WARNINGS
    return RunStatus.COMPLETED
