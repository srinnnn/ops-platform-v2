"""Synthetic, in-process transport. Never use for real authorization."""
import hashlib
import json
from agent_state import Journal


class MockCore:
    """Test double with no network, employees, credentials, or business payloads."""
    def __init__(self):
        self.authorized = True
        self.online = True
        self.events = {}
        self.assignment = {"execution_id": "synthetic-001", "action": "synthetic.noop"}

    def check(self):
        if not self.online:
            raise ConnectionError("mock offline")
        if not self.authorized:
            raise PermissionError("mock authorization revoked")

    def heartbeat(self):
        self.check()
        return {"state": "connected"}

    def claim(self):
        self.check()
        return dict(self.assignment)

    def report(self, event):
        self.check()
        key = (event["execution_id"], event["revision"])
        if key in self.events and self.events[key] != event:
            raise ValueError("event conflict")
        self.events[key] = dict(event)
        return key


class MockClient:
    """The only executable mock action is a no-op requiring confirmation."""
    def __init__(self, core, journal: Journal):
        self.core, self.journal = core, journal

    def receive(self):
        self.core.heartbeat()
        task = self.core.claim()
        if set(task) != {"execution_id", "action"} or task["action"] != "synthetic.noop":
            raise ValueError("unsupported synthetic assignment")
        digest = hashlib.sha256(json.dumps(task, sort_keys=True).encode()).hexdigest()
        fresh = self.journal.accept(task["execution_id"], digest)
        return task["execution_id"], fresh

    def confirm_noop(self, execution_id):
        self.core.check()  # A mock check, not a production authorization boundary.
        if not self.journal.transition(execution_id, "WAITING_CONFIRMATION", "RUNNING"):
            return False
        return self.journal.transition(execution_id, "RUNNING", "COMPLETED")

    def flush(self):
        for execution_id, revision, status in self.journal.pending():
            event = {"execution_id": execution_id, "revision": revision, "status": status}
            if self.core.report(event) == (execution_id, revision):
                self.journal.acknowledge(execution_id, revision)
