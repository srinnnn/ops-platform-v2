from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import date, datetime
from pathlib import Path


@dataclass(frozen=True)
class RunContext:
    run_id: str
    report_date: date
    started_at: datetime
    output_dir: Path
    report_path: Path
    exception_path: Path
    manifest_path: Path
    log_path: Path
    evidence_dir: Path


def create_run_context(report_date: date, output_root: Path) -> RunContext:
    run_id = f"{report_date:%Y%m%d}-{uuid.uuid4().hex[:8]}"
    report_name = (
        f"【{report_date.month}月】碧柔官方旗舰店日报"
        f"{report_date.year % 100:02d}年{report_date.month}月{report_date.day}日.xlsx"
    )
    date_dir = output_root / report_date.isoformat()
    reserved = (report_name, "异常清单.xlsx", "run_manifest.json", "run.log")
    has_prior_run = any((date_dir / name).exists() for name in reserved)
    output_dir = date_dir / "runs" / run_id if has_prior_run else date_dir
    output_dir.mkdir(parents=True, exist_ok=not has_prior_run)
    return RunContext(
        run_id=run_id,
        report_date=report_date,
        started_at=datetime.now().astimezone(),
        output_dir=output_dir,
        report_path=output_dir / report_name,
        exception_path=output_dir / "异常清单.xlsx",
        manifest_path=output_dir / "run_manifest.json",
        log_path=output_dir / "run.log",
        evidence_dir=output_dir / "browser_evidence",
    )
