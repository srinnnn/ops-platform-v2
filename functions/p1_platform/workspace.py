"""The authoritative record for a P1 single-day run and its Core references."""

from copy import deepcopy
from datetime import datetime, timedelta, timezone
from time import monotonic_ns
from fastapi import HTTPException

from platform_task_workspace import WorkspaceError


def report_timing(run, delivered):
    duration = None
    try:
        start = datetime.fromisoformat(run["created_at"])
        end = datetime.fromisoformat(delivered)
        if start.utcoffset() is not None and end.utcoffset() is not None and end >= start:
            duration = (end - start) // timedelta(milliseconds=1)
    except (TypeError, KeyError, ValueError):
        pass
    return {"executionMs": run.get("compute_ms") if run.get("compute_attempts") == 1 else None,
            "deliveryMs": duration}


def timed_compute(function, *args):
    start = monotonic_ns()
    result = function(*args)
    return result, (monotonic_ns() - start) // 1_000_000, datetime.now(timezone.utc).isoformat()


def begin_compute(payload):
    run = payload["run"]
    run["compute_attempts"] = run.get("compute_attempts", 0) + 1


class DailyWorkspaces:
    def __init__(self, client):
        self.client = client

    @staticmethod
    def _call(call, *args, **kwargs):
        try:
            return call(*args, **kwargs)
        except WorkspaceError as exc:
            status = exc.status_code if exc.status_code in {403, 404, 409, 413, 422} else 503
            raise HTTPException(status, exc.code if status != 503 else "P1_WORKSPACE_UNAVAILABLE") from exc

    def _summary(self, payload):
        run = payload["run"]
        delivered = run.get("finished_at") if run.get("state") == "FAILED" else run.get("delivered_at")
        timing = report_timing(run, delivered)
        return {field: run.get(field) for field in
                ("job_id", "owner_id", "created_at", "state", "report_date")} | {
            "task_id": run["job_id"], "brand_id": self.client.brand_id,
            "application_id": self.client.application_id, "timing": timing,
            "executionFinishedAt": run.get("compute_finished_at") if timing["executionMs"] is not None else None,
            "deliveryFinishedAt": delivered if timing["deliveryMs"] is not None else None,
        }

    def create(self, owner, key, fingerprint, run):
        payload = {"run": run, "files": {}, "work": {}}
        result = self._call(self.client.create, run["job_id"], owner, key,
                            fingerprint, payload, self._summary(payload))
        if (
            result["employee_id"] != owner or result["idempotency_key"] != key
            or result["request_sha256"] != fingerprint
        ):
            raise HTTPException(503, "P1_WORKSPACE_RESPONSE_INVALID")
        return self._check(result, owner)

    def _check(self, result, owner):
        if result["employee_id"] != owner:
            raise HTTPException(404, "RESOURCE_NOT_FOUND")
        run = result.get("payload", {}).get("run")
        if not isinstance(run, dict) or run.get("job_id") != result["task_id"] or run.get("owner_id") != owner:
            raise HTTPException(503, "P1_WORKSPACE_RESPONSE_INVALID")
        return result

    def get(self, task_id, owner):
        return self._check(self._call(self.client.get, task_id), owner)

    def list(self, owner):
        page = self._call(self.client.list, owner, "0")
        return [
            self.get(row["task_id"], owner)
            for row in page["items"][:20]
            if row["employee_id"] == owner
        ]

    def change(self, task_id, owner, transition):
        for _ in range(5):
            document = self.get(task_id, owner)
            previous = document["payload"]
            payload = deepcopy(previous)
            transition(payload)
            if payload == previous:
                return document
            try:
                result = self.client.replace(task_id, document["revision"], payload, self._summary(payload))
            except WorkspaceError as exc:
                if exc.code == "TASK_WORKSPACE_REVISION_CONFLICT":
                    continue
                status = exc.status_code if exc.status_code in {403, 404, 409, 413, 422} else 503
                raise HTTPException(status, exc.code if status != 503 else "P1_WORKSPACE_UNAVAILABLE") from exc
            return self._check(result, owner)
        raise HTTPException(409, "TASK_WORKSPACE_REVISION_CONFLICT")

    def file(self, task_id, owner, kind):
        return self.get(task_id, owner)["payload"]["files"].get(kind)

    def record_file(self, task_id, owner, kind, receipt, previous):
        def save(payload):
            files = payload["files"]
            existing = files.get(kind)
            if existing == receipt:
                return
            if existing != previous:
                raise HTTPException(409, "P1_FILE_VERSION_CHANGED")
            files[kind] = receipt
            if kind == "report-text":
                payload["run"]["delivered_at"] = datetime.now(timezone.utc).isoformat()

        self.change(task_id, owner, save)
