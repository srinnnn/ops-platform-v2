import unittest
from execution_engine import LocalTask, SyntheticExecutor, UnsupportedTask
from mock_network_flow import MockNetworkFlow


class ExecutorTests(unittest.TestCase):
    def test_accepts_only_synthetic_noop(self):
        executor = SyntheticExecutor()
        self.assertEqual(executor.execute(LocalTask("noop")), "synthetic-result")
        for task in ({}, {"task_type": "synthetic-noop", "payload_ref": "synthetic-payload"}, LocalTask("script"), None):
            with self.assertRaises(UnsupportedTask):
                executor.execute(task)

    def test_workflow_uses_injected_adapter_and_confirmation(self):
        class FakeAdapter:
            def __init__(self):
                self.events = []
            def status(self):
                return {"blocked": False, "pending": None, "last_status": "WAITING_FOR_USER", "assignment": {"foreign_fixture": 42}}
            def lease_usable(self): return True
            def local_task(self): return LocalTask("noop")
            def report(self, status, **kwargs): self.events.append(status)
            def close(self): pass
        adapter = FakeAdapter()
        flow = MockNetworkFlow(adapter=adapter)
        flow.decide(False)
        self.assertEqual(adapter.events, ["CANCELLED"])
        adapter.events.clear()
        flow.decide(True)
        self.assertEqual(adapter.events, ["RUNNING", "UPLOAD_PENDING", "VALIDATING", "EXECUTION_COMPLETED"])

    def test_failure_after_running_reports_unknown(self):
        class FakeAdapter:
            def __init__(self): self.events = []
            def status(self): return {"blocked": False, "pending": None, "last_status": "WAITING_FOR_USER", "assignment": {"task_type": "unsupported"}}
            def lease_usable(self): return True
            def local_task(self): return LocalTask("unsupported")
            def report(self, status, **kwargs): self.events.append(status)
        adapter = FakeAdapter()
        flow = MockNetworkFlow(adapter=adapter)
        with self.assertRaises(UnsupportedTask):
            flow.decide(True)
        self.assertEqual(adapter.events, ["RUNNING", "OUTCOME_UNKNOWN"])
