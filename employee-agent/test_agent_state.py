import tempfile
import unittest
import subprocess
import sys
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from agent_state import Journal


class JournalTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "journal.db"
        self.j = Journal(self.path)
        self.addCleanup(self.j.close)

    def test_duplicate_and_conflict(self):
        with ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(lambda _: self.j.accept("one", "digest"), range(16)))
        self.assertEqual(sum(results), 1)
        with self.assertRaises(ValueError):
            self.j.accept("one", "other")

    def test_crash_recovery_and_durable_outbox(self):
        self.j.accept("one", "digest")
        self.assertTrue(self.j.transition("one", "WAITING_CONFIRMATION", "RUNNING"))
        self.j.close()
        reopened = Journal(self.path)
        self.addCleanup(reopened.close)
        self.assertEqual([e[2] for e in reopened.pending()], ["WAITING_CONFIRMATION", "RUNNING", "UNKNOWN"])
        self.assertFalse(reopened.transition("one", "RUNNING", "COMPLETED"))
        reopened.acknowledge("one", 1)
        self.assertEqual(len(reopened.pending()), 2)

    def test_second_instance_cannot_recover_live_execution(self):
        self.j.accept("one", "digest")
        self.j.transition("one", "WAITING_CONFIRMATION", "RUNNING")
        with self.assertRaises(RuntimeError):
            Journal(self.path)
        code = "from agent_state import Journal; import sys; Journal(sys.argv[1])"
        other = subprocess.run([sys.executable, "-c", code, str(self.path)], capture_output=True, text=True)
        self.assertNotEqual(other.returncode, 0)
        self.assertIn("another agent instance", other.stderr)

    def test_terminated_process_releases_lock_and_recovers_unknown(self):
        self.j.close()
        code = ("from agent_state import Journal; import os,sys; "
                "j=Journal(sys.argv[1]); j.accept('crash','digest'); "
                "j.transition('crash','WAITING_CONFIRMATION','RUNNING'); os._exit(0)")
        child = subprocess.run([sys.executable, "-c", code, str(self.path)], capture_output=True, text=True)
        self.assertEqual(child.returncode, 0, child.stderr)
        recovered = Journal(self.path)
        self.addCleanup(recovered.close)
        self.assertEqual([row[2] for row in recovered.pending()], ["WAITING_CONFIRMATION", "RUNNING", "UNKNOWN"])
        self.assertFalse(recovered.transition("crash", "RUNNING", "COMPLETED"))

    def test_confirmation_cannot_be_skipped(self):
        self.j.accept("one", "digest")
        with self.assertRaises(ValueError):
            self.j.transition("one", "RECEIVED", "RUNNING")
        self.assertTrue(self.j.transition("one", "WAITING_CONFIRMATION", "CANCELLED"))
        self.assertFalse(self.j.transition("one", "WAITING_CONFIRMATION", "RUNNING"))


if __name__ == "__main__":
    unittest.main()
