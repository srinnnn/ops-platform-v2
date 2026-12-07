import tempfile
import threading
import unittest
from pathlib import Path
from mock_core_http import create_server
from mock_network_flow import MockNetworkFlow


class NetworkFlowTests(unittest.TestCase):
    def test_confirmed_synthetic_flow_and_no_automatic_replay(self):
        with tempfile.TemporaryDirectory() as folder:
            server = create_server()
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            flow = MockNetworkFlow("http://127.0.0.1:%d" % server.server_port, Path(folder) / "flow.db")
            try:
                state = flow.prepare()
                self.assertEqual(state["last_status"], "WAITING_FOR_USER")
                state = flow.decide(True)
                self.assertTrue(state["blocked"])
                self.assertEqual(state["last_status"], "OUTCOME_UNKNOWN")
                self.assertEqual(len(server.core.events), 5)
                self.assertTrue(flow.pump()["blocked"])
            finally:
                flow.close()
                server.shutdown()
                thread.join()
                server.server_close()

    def test_cancel_does_not_execute(self):
        with tempfile.TemporaryDirectory() as folder:
            server = create_server()
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            flow = MockNetworkFlow("http://127.0.0.1:%d" % server.server_port, Path(folder) / "flow.db")
            try:
                flow.prepare()
                self.assertEqual(flow.decide(False)["last_status"], "CANCELLED")
                self.assertEqual(server.core.state, "CANCELLED")
            finally:
                flow.close()
                server.shutdown()
                thread.join()
                server.server_close()
