"""Replay the prepared transaction shape without running worktree add."""
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock

from ops_worktree import check

ZERO = "0" * 40
REF = "ref:refs/heads/codex/feature"
EVENT = f"{ZERO} {REF} HEAD"


class WorktreeGuard(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.common = Path(tmp.name).resolve()
        self.target = self.common / "模拟 目录"
        self.admin = self.common / "worktrees" / "example"
        self.admin.mkdir(parents=True)
        self.target.mkdir()
        (self.admin / "locked").write_text("initializing")
        (self.admin / "HEAD.lock").write_text("ref: refs/heads/codex/feature\n")
        (self.admin / "gitdir").write_text(str(self.target / ".git"), encoding="utf-8")
        (self.target / ".git").write_text(f"gitdir: {self.admin}", encoding="utf-8")

    def test_every_transaction_needs_new_consent(self):
        ask = Mock(side_effect=[True, False])
        check(self.common, [EVENT], ask)
        ask.assert_called_once_with(self.target, "codex/feature")
        with self.assertRaisesRegex(ValueError, "未获本人同意"):
            check(self.common, [EVENT], ask)

    def test_mismatch_never_prompts(self):
        ask = Mock()
        with self.assertRaises(ValueError):
            check(self.common, [EVENT.replace("feature", "other")], ask)
        (self.target / ".git").write_text("gitdir: ..")
        with self.assertRaises(ValueError):
            check(self.common, [EVENT], ask)
        ask.assert_not_called()

    def test_changed_while_waiting(self):
        def change(*_):
            (self.admin / "HEAD.lock").write_text("ref: refs/heads/codex/other")
            return True
        with self.assertRaises(ValueError):
            check(self.common, [EVENT], change)

    def test_detached_declined(self):
        commit = "f" * 40
        (self.admin / "HEAD.lock").write_text(commit)
        with self.assertRaises(ValueError):
            check(self.common, [f"{ZERO} {commit} HEAD"], lambda *_: False)

    def test_normal_updates_are_untouched(self):
        ask = Mock()
        check(self.common, [f"{ZERO} {'a'*40} refs/heads/main",
                            f"{ZERO} {'a'*40} refs/heads/任务　甲",
                            f"{'a'*40} {'b'*40} HEAD", f"{ZERO} {'c'*40} ORIG_HEAD"], ask)
        ask.assert_not_called()

    def test_zero_old_value_on_existing_head(self):
        ask = Mock()
        (self.admin / "HEAD").write_text("ref: refs/heads/previous")
        check(self.common, [EVENT], ask)
        (self.admin / "HEAD.lock").unlink()
        (self.common / "HEAD").write_text("ref: refs/heads/previous")
        (self.common / "HEAD.lock").write_text("ref: refs/heads/codex/feature")
        check(self.common, [EVENT], ask)
        ask.assert_not_called()

    def test_unidentified_transaction_denied(self):
        (self.admin / "HEAD.lock").unlink()
        with self.assertRaises(ValueError):
            check(self.common, [EVENT], lambda *_: True)
