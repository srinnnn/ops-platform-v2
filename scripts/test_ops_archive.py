"""Case 16. Exercise soft archival only on synthetic files and mocked check output."""
import json
from pathlib import Path
import stat
import subprocess
import tempfile
import unittest
from ops_session import task_status
from unittest.mock import patch

from ops_archive import archive, archive_due


class ArchiveTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve() / "project"
        self.runner = self.root.parent / "execution.py"
        self.source = self.root / ".srin/tasks/demo/TASK_STATE.md"
        self.source.parent.mkdir(parents=True)
        self.raw = "# 合成任务\r\n".encode()
        self.source.write_bytes(self.raw)
        self.index = self.root / ".srin/MEMORY.md"
        self.index.write_bytes(b"unchanged")
        self.target = self.source.parent / "archive/TASK_STATE.md"
        steps = [dict(id=kind, kind=kind, status="verified", proof={"file": kind}, version="v2")
                 for kind in ("candidate", "deploy", "verify", "delivery")]
        event = dict(at=200, action="verify", step="delivery", version="v2", proof={"file": "delivery"})
        self.state = dict(task="demo", root=str(self.root), mode="sit", updated=200,
                          started=100, steps=steps, events=[event])
        self.report = dict(state=self.state, verified=4, total=4, steps_complete=True,
                           business=dict(status="EVIDENCE_VERIFIED", evidence_ok=True))
        self.now = 200 + 7 * 86400
        self.enter_patches()
        mock = patch("ops_archive.subprocess.run")
        self.run_check = mock.start()
        self.addCleanup(mock.stop)
        self.run_check.side_effect = lambda *a, **kw: subprocess.CompletedProcess(
            [], 0, stdout=json.dumps(self.report).encode())

    def enter_patches(self):
        for item in (patch("ops_archive.RUNNER", self.runner), patch("ops_archive.time.time", return_value=self.now),
                     patch("ops_archive.subprocess.check_call", return_value=0)):
            item.start()
            self.addCleanup(item.stop)

    def call(self):
        return archive(self.root, "demo")

    def test_seven_full_days_then_idempotent_copy_and_original_links(self):
        with patch("ops_archive.time.time", return_value=self.now - 0.1), self.assertRaises(ValueError):
            self.call()
        self.assertFalse(self.target.parent.exists())
        self.assertEqual(self.call(), self.target)
        args, kwargs = self.run_check.call_args
        self.assertEqual(args[0][-4:], [str(self.runner), "check", "--json", "demo"])
        self.assertEqual(kwargs["cwd"], self.root)
        self.assertEqual(self.target.read_bytes(), self.raw)
        self.assertFalse(self.target.stat().st_mode & stat.S_IWUSR)
        self.assertEqual(self.source.read_bytes(), self.raw)
        self.assertEqual(self.index.read_bytes(), b"unchanged")
        self.assertEqual(self.call(), self.target)
        self.source.write_bytes(b"changed after archival")
        with self.assertRaises(ValueError):
            self.call()
        self.assertEqual(self.target.read_bytes(), self.raw)

    def test_reject_mismatch_reopen_local_only_and_stale_proof(self):
        event = self.state["events"][0]
        for record, key, value in (
            (self.state, "task", "other"), (self.state, "root", str(self.root.parent)),
            (self.state, "mode", "local"), (self.report, "steps_complete", False),
            (self.state["steps"][0], "version", "old"), (self.state["steps"][2], "status", "done"),
            (event, "action", "reopen"), (event, "step", "candidate"), (event, "at", 199),
            (event, "proof", {"file": "old"}), (self.report["business"], "evidence_ok", False),
            (self.report["business"], "status", "PENDING"), (self.state, "events", []),
        ):
            with self.subTest(key=key), patch.dict(record, {key: value}), self.assertRaises(ValueError):
                self.call()
        self.assertFalse(self.target.parent.exists())

    def test_refuse_invalid_runner_or_task_and_recheck_after_archival(self):
        with self.assertRaises(ValueError):
            archive(self.root, "../demo")
        with patch("ops_archive.RUNNER", self.root / "execution.py"), self.assertRaises(ValueError):
            self.call()
        self.run_check.assert_not_called()
        self.call()
        self.run_check.side_effect = None
        self.run_check.return_value = subprocess.CompletedProcess([], 1, stdout=b"")
        with self.assertRaises(ValueError):
            self.call()
        self.assertEqual(self.target.read_bytes(), self.raw)

    def test_record_changed_while_check_ran(self):
        def changed(*args, **kwargs):
            self.source.write_bytes(b"reopened")
            return subprocess.CompletedProcess([], 0, stdout=json.dumps(self.report).encode())
        self.run_check.side_effect = changed
        with self.assertRaises(ValueError):
            self.call()
        self.assertFalse(self.target.parent.exists())
        self.assertEqual(self.source.read_bytes(), b"reopened")

    def test_refuse_an_archive_visible_to_git(self):
        with patch("ops_archive.subprocess.check_call", side_effect=subprocess.CalledProcessError(1, "git")), \
                self.assertRaises(subprocess.CalledProcessError):
            self.call()
        self.assertFalse(self.target.exists())

    def test_due_check_limited_to_matching_task_and_actual_business(self):
        self.runner.touch()
        self.source.write_bytes(b"<!-- srin:execution:v1 -->")
        with patch("ops_archive.subprocess.check_output", side_effect=[b"codex/other", b"codex/demo",
                   json.dumps(self.report).encode()]):
            archive_due(self.root)
            self.assertFalse(self.target.exists())
            archive_due(self.root)
            self.assertEqual(self.target.read_bytes(), self.source.read_bytes())

    def test_session_rechecks_close_event_and_original_date(self):
        self.call()
        self.state["binding"] = {"base": "f" * 40}
        self.report.update(invalid=[], risk={"compared": True})
        with patch("ops_session.git", return_value=""), \
                patch("ops_session.subprocess.check_output", return_value=json.dumps(self.report)):
            with patch("ops_session.time.time", return_value=self.now - 1), self.assertRaises(ValueError):
                task_status(self.root, "codex/demo", self.runner)
            self.assertIn("归档", task_status(self.root, "codex/demo", self.runner))
        self.state["events"][-1]["action"] = "reopen"
        with patch("ops_session.git", return_value=""), \
                patch("ops_session.subprocess.check_output", return_value=json.dumps(self.report)), \
                self.assertRaises(ValueError):
            task_status(self.root, "codex/demo", self.runner)
