"""Preserve the original task and its links. A matching read-only copy marks archival."""
from __future__ import annotations

import json
import math
from pathlib import Path
import re
import stat
import subprocess
import sys
import time

RUNNER = Path.home() / ".codex/workflows/delivery-acceptance/execution.py"


def _closed(report: dict, root: Path, task: str, now: float) -> bool:
    state, business = report["state"], report["business"]
    steps, event = state["steps"], state["events"][-1]
    final, = [s for s in steps if s["kind"] == "delivery"]
    closed = event["at"]
    return (
        Path(state["root"]) == root and state["task"] == task and state["mode"] == "sit"
        and report["steps_complete"] is True and report["verified"] == report["total"] == len(steps)
        and business["status"] == "EVIDENCE_VERIFIED" and business["evidence_ok"] is True
        and all(s["status"] == "verified" for s in steps)
        and {s["version"] for s in steps if s["kind"] != "work"} == {final["version"]}
        and event["action"] == "verify" and event["step"] == final["id"]
        and event["version"] == final["version"] and event["proof"] == final["proof"]
        and math.isfinite(now) and 0 < state["started"] <= closed == state["updated"]
        and now - closed >= 7 * 86400
    )


def _plain(path: Path) -> None:
    try:
        info = path.lstat()
    except FileNotFoundError:
        return
    if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 1024:
        raise ValueError("归档路径包含链接，请核对原任务目录")


def archive(root: Path, task: str) -> Path:
    root, runner = root.resolve(), RUNNER.resolve()
    if runner.name != "execution.py" or runner.is_relative_to(root):
        raise ValueError("请使用工作树外的正式验收程序")
    if not re.fullmatch("[a-z0-9][a-z0-9_-]{0,69}", task):
        raise ValueError("请核对任务编号")
    source = root / ".srin" / "tasks" / task / "TASK_STATE.md"
    target = source.parent / "archive" / source.name
    paths = (*source.parents[:3], source, target.parent, target)
    for path in paths:
        _plain(path)
    raw = source.read_bytes()
    result = subprocess.run(
        [sys.executable, "-I", "-B", "-X", "utf8", str(runner), "check", "--json", task],
        cwd=root, capture_output=True, check=False,
    )
    if result.returncode:
        raise ValueError("业务证据核验未通过，请核对原始回执后再归档")
    try:
        eligible = _closed(json.loads(result.stdout), root, task, time.time())
    except (KeyError, TypeError, IndexError, ValueError, OverflowError) as error:
        raise ValueError("验收记录不完整，请核对交付步骤和回执") from error
    for path in paths:
        _plain(path)
    if not eligible or source.read_bytes() != raw:
        raise ValueError("请确认同一任务同版交付已核实满七天，且记录未变更")
    # A generated archive must never enter the Git diff used for business verification.
    subprocess.check_call(["git", "check-ignore", "-q", "--", target.relative_to(root).as_posix()], cwd=root)
    target.parent.mkdir(exist_ok=True)
    try:
        with target.open("xb") as snapshot:
            snapshot.write(raw)
    except FileExistsError:
        _plain(target)
        if target.read_bytes() != raw or target.stat().st_mode & stat.S_IWUSR:
            raise ValueError("已有归档与只读原件不符，请保留并核对历史版本")
    else:
        target.chmod(0o444)
    return target


def archive_due(root: Path) -> None:
    """Only the matching branch's registered and verified task can be settled locally."""
    if not RUNNER.is_file():
        return
    branch = subprocess.check_output(["git", "branch", "--show-current"], cwd=root).decode().strip()
    match = re.fullmatch(r"codex/([a-z0-9][a-z0-9_-]{0,69})", branch)
    if not match:
        return
    task = match[1]
    source = root / ".srin" / "tasks" / task / "TASK_STATE.md"
    if not source.is_file() or b"<!-- srin:execution:v1 -->" not in source.read_bytes():
        return
    report = json.loads(subprocess.check_output(
        [sys.executable, "-I", "-B", "-X", "utf8", str(RUNNER), "status", task, "--json"], cwd=root))
    if report["business"]["evidence_ok"] and _closed(report, root, task, time.time()):
        archive(root, task)
