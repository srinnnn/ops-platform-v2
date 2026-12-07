"""Synthetic-only UI workflow for the loopback Core test service."""
from adapter_contract import ExecutionAdapter, OutcomeUnknown
from execution_engine import SyntheticExecutor


class MockNetworkFlow:
    def __init__(self, origin=None, path=None, *, adapter: ExecutionAdapter = None):
        if adapter is None:
            from network_runtime import MockRuntime
            adapter = MockRuntime(origin, path)
        self.runtime = adapter
        self.executor = SyntheticExecutor()

    def close(self):
        self.runtime.close()

    def status(self):
        return self.runtime.status()

    def pump(self):
        state = self.status()
        if state["blocked"]:
            return state
        if state["pending"]:
            self.runtime.resume()
        state = self.status()
        if state["blocked"]:
            return state
        self.runtime.heartbeat()
        state = self.status()
        if state["last_status"] in ("CLAIMED", "WAITING_FOR_USER") and self.runtime.lease_usable():
            self.runtime.renew()
        return self.status()

    def prepare(self):
        state = self.pump()
        if state["blocked"]:
            return state
        if not state["assignment"]:
            self.runtime.claim()
            state = self.status()
        if state["last_status"] == "CLAIMED":
            if not self.runtime.lease_usable():
                raise OutcomeUnknown("lease unavailable")
            self.runtime.report("WAITING_FOR_USER")
        return self.status()

    def decide(self, confirmed):
        state = self.status()
        if state["last_status"] != "WAITING_FOR_USER" or not self.runtime.lease_usable():
            raise OutcomeUnknown("confirmation or current lease missing")
        if not confirmed:
            self.runtime.report("CANCELLED")
            return self.status()
        # The local engine is invoked only after a confirmed RUNNING receipt.
        result = None
        for status in ("RUNNING", "UPLOAD_PENDING", "VALIDATING", "EXECUTION_COMPLETED"):
            if not self.runtime.lease_usable():
                raise OutcomeUnknown("lease expired")
            self.runtime.report(status, progress=100 if status == "EXECUTION_COMPLETED" else 0,
                                result_ref=result if status == "EXECUTION_COMPLETED" else None)
            if status == "RUNNING":
                try:
                    result = self.executor.execute(self.runtime.local_task())
                except Exception:
                    self.runtime.report("OUTCOME_UNKNOWN", error_code="SYNTHETIC_ERROR")
                    raise
        return self.status()
