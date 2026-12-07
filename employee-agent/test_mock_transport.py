import tempfile
import unittest
from pathlib import Path
from agent_state import Journal
from mock_transport import MockClient, MockCore


class MockIntegrationTests(unittest.TestCase):
    def test_reconnect_and_deduplication(self):
        with tempfile.TemporaryDirectory() as folder:
            journal = Journal(Path(folder) / "state.db")
            self.addCleanup(journal.close)
            core = MockCore()
            client = MockClient(core, journal)
            task, fresh = client.receive()
            self.assertTrue(fresh)
            self.assertFalse(client.receive()[1])
            self.assertTrue(client.confirm_noop(task))
            core.online = False
            with self.assertRaises(ConnectionError):
                client.flush()
            self.assertEqual(len(journal.pending()), 3)
            core.online = True
            client.flush()
            self.assertEqual(len(core.events), 3)
            self.assertEqual(journal.pending(), [])
            self.assertFalse(client.confirm_noop(task))
            journal.close()

    def test_revoked_and_unknown_task_rejected(self):
        with tempfile.TemporaryDirectory() as folder:
            core = MockCore()
            journal = Journal(Path(folder) / "state.db")
            self.addCleanup(journal.close)
            client = MockClient(core, journal)
            core.authorized = False
            with self.assertRaises(PermissionError):
                client.receive()
            core.authorized = True
            core.assignment["action"] = "arbitrary.command"
            with self.assertRaises(ValueError):
                client.receive()
            journal.close()


if __name__ == "__main__":
    unittest.main()
