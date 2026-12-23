"""Shared Git reference-transaction hook for this local Windows repository."""
from __future__ import annotations

import os
from pathlib import Path
import re
import subprocess
import sys


def pending(common: Path, new: str) -> tuple[Path, str] | None:
    """Identify the exact linked worktree Git is initializing, before HEAD is published."""
    candidates = []
    existing = False
    for lock in [common / "HEAD.lock", *(common / "worktrees").glob("*/HEAD.lock")]:
        admin = lock.parent
        if not lock.is_file():
            continue
        ref = lock.read_text("utf-8").rstrip("\r\n")
        if ref != new.replace("ref:", "ref: ", 1):
            continue
        if (admin / "HEAD").is_file():
            # Git also uses an all-zero old value when switching an existing symref.
            existing = True
            continue
        if not (admin / "locked").is_file() or not (admin / "gitdir").is_file():
            raise ValueError("新工作树登记不完整")
        marker = (admin / (admin / "gitdir").read_text("utf-8").rstrip("\r\n")).resolve(strict=True)
        backlink = marker.read_text("utf-8").rstrip("\r\n")
        if (marker.name != ".git" or not backlink.startswith("gitdir: ")
                or (marker.parent / backlink[8:]).resolve(strict=True) != admin.resolve()):
            raise ValueError("工作树登记与目录不一致")
        candidates.append((marker.parent, new.removeprefix("ref:refs/heads/")))
    if not candidates and existing:
        return None
    if len(candidates) != 1 or existing:
        raise ValueError("无法唯一核实新工作树和分支")
    return candidates[0]


def confirm(target: Path, branch: str) -> bool:
    """Each transaction needs an interactive Yes. Never accept a flag or cached consent."""
    if sys.platform != "win32" or not str(target).isprintable() or not branch.isprintable():
        return False
    # Pass user-visible text as data, never as part of a PowerShell command.
    body = (f"仅允许本次在中台新建一个工作树？\n\n目录  {target}\n分支或提交  {branch}"
            "\n\n请核对完整路径和任务。选择否或两分钟内未确认就取消。")
    if len(body) > 800:
        return False
    exe = Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    result = subprocess.run(
        [str(exe), "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command",
         "$ErrorActionPreference='Stop'; $ui=New-Object -ComObject WScript.Shell; "
         "$answer=$ui.Popup($env:OPS_WORKTREE_MESSAGE,120,'Ops Platform V2',292); "
         "if ($answer -eq 6) {exit 0} else {exit 1}"],
        env={**os.environ, "OPS_WORKTREE_MESSAGE": body}, stdin=subprocess.DEVNULL,
        timeout=130, check=False,
    )
    return result.returncode == 0


def check(common: Path, changes: list[str], ask=confirm) -> None:
    heads = []
    for row in changes:
        old, new, name = row.split(" ", 2)
        if name == "HEAD" and re.fullmatch(r"0{40}|0{64}", old):
            heads.append(new)
    if not heads:
        return
    if len(heads) != 1 or not re.fullmatch(r"ref:refs/heads/[^ \r\n]+|[a-f0-9]{40}|[a-f0-9]{64}", heads[0]):
        raise ValueError("无法核对新工作树的分支或提交")
    request = pending(common, heads[0])
    if request is None:
        return
    if not ask(*request) or request != pending(common, heads[0]):
        raise ValueError("本次新建未获本人同意，或确认期间目标有变")


if __name__ == "__main__":
    try:
        lines = (raw.rstrip(b"\r\n") for raw in sys.stdin.buffer)
        rows = [line.decode("utf-8") for line in lines if line.endswith(b" HEAD")]
        check(Path(sys.argv[1]).resolve(strict=True), rows)
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        print(f"拒绝新建中台工作树。{exc}。请复用已有工作树，或核对目标后由本人逐次确认。", file=sys.stderr)
        sys.exit(1)
