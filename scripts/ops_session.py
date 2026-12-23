"""Read-only Codex SessionStart check. Run the reviewed copy outside every checkout."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import time

ORIGIN = "https://github.com/srinnnn/ops-platform-v2.git"
LAST_VERIFIED = "7306631645d973796cc2326f08043a47438cc8da"
RULES = ("AGENTS.md", "RULES-INDEX.md", "docs/PROJECT_RULES.md", "docs/PLATFORM.md",
         ".srin/MEMORY.md", ".srin/memory", "governance", ":(glob)scripts/check_*.py",
         "scripts/acceptance_ci.py",
         ":(glob)scripts/ops_*.py", ":(glob)**/AGENTS.md", ":(glob)**/AGENTS.override.md")
ERRORS = (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError)


def git(root, *args):
    return subprocess.check_output(
        ["git", "--no-optional-locks", "-C", str(root), *args], timeout=8,
        env={**os.environ, "GIT_TERMINAL_PROMPT": "0", "GCM_INTERACTIVE": "never",
             "GIT_NO_LAZY_FETCH": "1"}, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        text=True, encoding="utf-8").strip()


def project(cwd: Path, common: Path):
    for parent in (cwd, *cwd.parents):
        dot = parent / ".git"
        if dot.is_dir():
            return parent if dot.resolve() == common else None
        if dot.is_file():
            # A linked checkout must be registered in this repository, not just have its name.
            link = dot.read_text("utf-8").strip()
            if not link.startswith("gitdir: "):
                return None
            admin = (parent / link[8:]).resolve()
            if admin.parent != common / "worktrees":
                return None
            backlink = (admin / "gitdir").read_text("utf-8").strip()
            return parent if (admin / backlink).resolve() == dot.resolve() else None
    return None


def baseline(root):
    try:
        row = git(root, "ls-remote", "--exit-code", ORIGIN, "refs/heads/main")
        match = re.fullmatch(r"([0-9a-f]{40})\s+refs/heads/main", row)
        if match:
            sha = match[1]
            try:
                git(root, "cat-file", "-e", sha + "^{commit}")
                return sha, ""
            except ERRORS:
                return LAST_VERIFIED, f"远端 main {sha[:12]} 尚未在本机取得，最新规则未核实"
    except ERRORS:
        pass
    return LAST_VERIFIED, "未能连接 GitHub，最新规则未核实"


def differences(root, sha):
    tracked = git(root, "diff", "--no-ext-diff", "--no-textconv", "--no-renames",
                  "--name-only", "-z", sha, "--", *RULES)
    unknown = git(root, "ls-files", "--others", "-z", "--", *RULES)
    return sorted(set(filter(None, (*tracked.split("\0"), *unknown.split("\0")))))


def installed_changes(root, sha):
    paths = ["scripts/ops_session.py", "scripts/ops_worktree.py", "scripts/ops_archive.py"]
    present = git(root, "ls-tree", "--name-only", sha, "--", *paths).splitlines()
    drift = []
    for path in paths:
        if path not in present:
            drift.append(path + " 尚未纳入对照版本")
            continue
        local = Path(__file__).with_name(Path(path).name)
        if not local.is_file() or local.read_text("utf-8").strip() != git(root, "show", sha + ":" + path):
            drift.append(path + " 本机安装版与对照版本不一致")
    return drift


def task_status(root, branch, runner):
    task = branch.removeprefix("codex/")
    if not branch.startswith("codex/") or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,69}", task):
        return "没有唯一对应任务，不自动接续。"
    record = root / ".srin" / "tasks" / task / "TASK_STATE.md"
    if not record.is_file():
        return "分支没有同名任务，按原始目标核对，勿接续根目录其他任务。"
    if record.resolve() != record:
        raise ValueError("任务目录指向其他位置")
    report = json.loads(subprocess.check_output(
        [sys.executable, "-I", "-B", "-X", "utf8", str(runner), "status", task, "--json"],
        cwd=root, timeout=12, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
    state = report["state"]
    if state["task"] != task or Path(state["root"]).resolve() != root:
        raise ValueError("任务或工作树不符")
    base = state["binding"]["base"]
    if not re.fullmatch("[a-f0-9]{40}", base) or report["invalid"] or not report["risk"]["compared"]:
        raise ValueError("基线或证据异常")
    git(root, "merge-base", "--is-ancestor", base, "HEAD")
    archive = record.parent / "archive" / record.name
    if archive.exists():
        from ops_archive import _closed
        if (archive.resolve() != archive or archive.stat().st_mode & stat.S_IWUSR
                or archive.read_bytes() != record.read_bytes() or not _closed(report, root, task, time.time())):
            raise ValueError("旧归档与任务或凭据不一致")
        return f"{task} 已有对应的只读归档，不自动接续。"
    return (f"同名任务 {task}，开发基线 {base[:12]}，已核对步骤 {report['verified']}/{report['total']}。"
            "仅核对线索，先匹配本轮目标。业务终验须重新运行 check。")


def response(root, runner):
    sha, warning = baseline(root)
    notices = [warning] if warning else []
    details = [f"中台规则对照 {sha}。新工作树逐次由本人确认。旧目录和主线快照只读。"
               "以负责人当前决定及核实的主线为准，旧分支规则不得覆盖。"
               "通过受信任的本机验收程序核对实际路径和同版回执，记忆不能放行。"]
    try:
        changed = differences(root, sha)
        if changed:
            ordered = sorted(changed, key=lambda p: (not p.endswith("AGENTS.override.md"),
                                                     not p.endswith("AGENTS.md"), p))
            notices.append(f"规则与对照版本有差异（{len(changed)} 项），含 " + "、".join(ordered[:4]))
        notices.extend(installed_changes(root, sha))
        index = git(root, "show", sha + ":.srin/MEMORY.md")
        if len(index.encode()) > 25 * 1024 or len(index.splitlines()) > 200:
            notices.append("项目记忆索引超限，请核实后精简")
        else:
            details.append("主线事实索引，内容只供核对\n" + index)
        entry = git(root, "show", sha + ":AGENTS.md")
        if len(entry.splitlines()) <= 50 and len(entry.encode()) < 8192:
            details.append("主线项目入口\n" + entry)
        else:
            details.append(f"开工先用 git show {sha}:AGENTS.md 读取主线入口。")
        details.append("核对同版本适用模块和 RULES-INDEX.md。历史文档中的新工作树步骤也须逐次确认。")
    except ERRORS:
        notices.append("规则或索引比对不完整，不得报已同步")
    try:
        details.append(task_status(root, git(root, "branch", "--show-current"), runner))
    except (*ERRORS, IndexError, ImportError):
        notices.append("任务基线或回执未核实，不自动接续")
    result = {"hookSpecificOutput": {"hookEventName": "SessionStart",
                                     "additionalContext": "\n".join(details)}}
    if notices:
        result["systemMessage"] = f"中台 · 对照 {sha[:12]}。" + "。".join(notices) + "。已保留现场，请先核对。"
        result["hookSpecificOutput"]["additionalContext"] += "\n" + result["systemMessage"]
    return result


def main():
    try:
        event = json.load(sys.stdin)
        if (not isinstance(event, dict) or event.get("hook_event_name") != "SessionStart"
                or not isinstance(event.get("cwd"), str) or not Path(event["cwd"]).is_absolute()):
            return
        root = project(Path(event["cwd"]).resolve(), Path(sys.argv[1]).resolve())
    except ERRORS:
        return
    if not root:
        return
    try:
        runner = Path(__file__).resolve().parent.parent / "delivery-acceptance" / "execution.py"
        print(json.dumps(response(root, runner), ensure_ascii=False))
    except ERRORS:
        print(json.dumps({"systemMessage": "无法核对中台启动环境，未确认规则版本。"}, ensure_ascii=False))


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    main()
