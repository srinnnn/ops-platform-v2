"""Read-only activation, offline behavior and task boundary, with no Git checkouts."""
import json
from io import StringIO
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import ops_session as session


class SessionTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.runner = self.root.parent / "execution.py"
        self.common = self.root / ".git"
        self.common.mkdir()

    def test_match_repo_and_linked_directory_only(self):
        self.assertEqual(session.project(self.root / "a", self.common), self.root)
        other = self.root / "unrelated"
        (other / ".git").mkdir(parents=True)
        self.assertIsNone(session.project(other, self.common))
        marker = self.root / "linked" / ".git"
        marker.parent.mkdir()
        admin = self.common / "worktrees" / "test"
        admin.mkdir(parents=True)
        marker.write_text(f"gitdir: {admin}", encoding="utf-8")
        (admin / "gitdir").write_text(str(marker), encoding="utf-8")
        self.assertEqual(session.project(marker.parent, self.common), marker.parent)
        (admin / "gitdir").write_text("wrong", encoding="utf-8")
        self.assertIsNone(session.project(marker.parent, self.common))

    def test_warn_both_user_and_agent_without_blocking(self):
        sha = "a" * 40
        for changes, warning in [("AGENTS.md", ""), ("AGENTS.override.md", ""),
                                 ("scripts/ops_session.py", ""), ("", "未核实")]:
            with self.subTest(change=changes), patch.object(session, "git", return_value="主线内容"), \
                    patch.object(session, "baseline", return_value=(sha, warning)), \
                    patch.object(session, "differences", return_value=[changes] if changes else []):
                result = session.response(self.root, self.runner)
                self.assertTrue(result.get("continue", True))
                self.assertIn(changes or warning, result["systemMessage"])
                context = result["hookSpecificOutput"]["additionalContext"]
                self.assertIn(result["systemMessage"], context)
                self.assertIn(sha, context)
                self.assertIn("主线内容", context)

    def test_no_remote_or_unknown_commit_cannot_report_synced(self):
        failure = subprocess.TimeoutExpired(["git"], 1)
        with patch.object(session, "git", side_effect=failure):
            self.assertIn("未核实", session.baseline(self.root)[1])
        with patch.object(session, "git", side_effect=["a"*40 + "\trefs/heads/main", failure]):
            self.assertIn("未核实", session.baseline(self.root)[1])

    def test_tracked_and_untracked(self):
        with patch.object(session, "git", side_effect=["AGENTS.md\0", "AGENTS.override.md\0"]) as git:
            self.assertEqual(session.differences(self.root, "a"*40), ["AGENTS.md", "AGENTS.override.md"])
            self.assertIn("--others", git.call_args.args)
            self.assertIn(":(glob)scripts/check_*.py", git.call_args.args)
            self.assertIn("scripts/acceptance_ci.py", git.call_args.args)

    def test_external_checker_drift(self):
        paths = "scripts/ops_session.py\nscripts/ops_worktree.py\nscripts/ops_archive.py"
        with patch.object(session, "git", side_effect=[paths, "changed", "changed", "changed"]):
            drift = session.installed_changes(self.root, "a"*40)
            self.assertEqual(len(drift), 3)
            self.assertTrue(all("不一致" in item for item in drift))

    def test_malformed_or_unrelated_event_has_no_output(self):
        for event in (None, {}, {"hook_event_name": "SessionStart", "cwd": None},
                      {"hook_event_name": "SessionStart", "cwd": str(self.root.parent)}):
            with patch("sys.stdin", StringIO(json.dumps(event))), patch("sys.stdout", new_callable=StringIO) as out, \
                    patch("sys.argv", ["session", str(self.common)]):
                session.main()
                self.assertEqual(out.getvalue(), "")

    def test_wrong_task_or_invalid_evidence(self):
        record = self.root / ".srin/tasks/demo/TASK_STATE.md"
        record.parent.mkdir(parents=True)
        record.write_text("VERIFIED 100%")
        self.assertIn("没有同名任务", session.task_status(self.root, "codex/other", self.runner))
        state = dict(root=str(self.root), task="demo", binding={"base": "f" * 40})
        report = dict(state=state, verified=0, total=2, risk={"compared": True}, invalid=[])
        for key, value in [("root", "/other"), ("task", "other")]:
            with patch.dict(state, {key: value}), patch.object(
                    subprocess, "check_output", return_value=json.dumps(report)), self.assertRaises(ValueError):
                session.task_status(self.root, "codex/demo", self.runner)
        with patch.dict(report, invalid=["deploy"]), patch.object(
                subprocess, "check_output", return_value=json.dumps(report)), self.assertRaises(ValueError):
            session.task_status(self.root, "codex/demo", self.runner)
        with patch.object(subprocess, "check_output", return_value=json.dumps(report)):
            self.assertIn("0/2", session.task_status(self.root, "codex/demo", self.runner))
