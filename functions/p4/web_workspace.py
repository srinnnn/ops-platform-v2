"""Remote storage for Bioré web state. P4 still decides every task transition."""

from copy import deepcopy
from datetime import datetime, timedelta, timezone
import hmac
import json
import re
from uuid import uuid4

from fastapi import HTTPException

from .core_files import FileArchiveError
from .core_service_files import configured_workload_secret
from .platform import digest
from .web_authority import APP, BRAND

BASE = f"service-task-workspaces/P4/{APP}/{BRAND}/tasks"
MAX_PAYLOAD_BYTES = 12 * 1024 * 1024
MAX_SUMMARY_BYTES = 128 * 1024
CAS_ATTEMPTS = 5


class RevisionConflict(Exception):
    pass


def configured_workspace(service):
    secret = configured_workload_secret(
        "OPS_P4_BIORE_WORKSPACE_SECRET", "CORE_WORKSPACE_SECRET_MISSING_OR_INVALID",
    )
    if hmac.compare_digest(secret, service.workload_bearer()):
        raise FileArchiveError("CORE_WORKSPACE_SECRET_REUSE")
    return CoreWorkspace(service, workload_bearer=lambda: secret)


class CoreWorkspace:
    def __init__(self, service, *, workload_bearer=None):
        if workload_bearer is None and not service.local_synthetic:
            raise ValueError("CORE_WORKSPACE_CREDENTIAL_REQUIRED")
        self.service = service
        self.workload_bearer = workload_bearer or service.workload_bearer

    def request(self, method, path="", **kwargs):
        bearer = self.workload_bearer()
        if not self.service._valid_bearer(bearer, 8192):
            raise FileArchiveError("CORE_WORKLOAD_CREDENTIAL_UNAVAILABLE")
        response = self.service.http.request(
            method, BASE + path, headers={"Authorization": f"Bearer {bearer}"}, **kwargs,
        )
        if response.status_code == 401:
            # Workload authentication failure is a backend outage, not a
            # reason for Portal to invalidate the employee's browser session.
            raise HTTPException(503, "TASK_WORKSPACE_UNAVAILABLE")
        if response.status_code == 413:
            raise HTTPException(413, "TASK_WORKSPACE_SIZE_LIMIT")
        return response

    @staticmethod
    def task_path(task_id):
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", task_id):
            raise HTTPException(404, "TASK_NOT_FOUND")
        return "/" + task_id

    @staticmethod
    def read_envelope(data, task_id=None, *, detail=True):
        try:
            if (
                not isinstance(data["task_id"], str)
                or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", data["task_id"])
                or (task_id is not None and data["task_id"] != task_id)
                or not isinstance(data["employee_id"], str)
                or not data["employee_id"]
                or not isinstance(data["idempotency_key"], str)
                or not data["idempotency_key"]
                or not re.fullmatch(r"[a-f0-9]{64}", data["request_sha256"])
                or type(data["revision"]) is not int
                or data["revision"] < 1
                or not isinstance(data["summary"], dict)
            ):
                raise ValueError("Invalid envelope")
            if detail:
                task = data["payload"]["task"]
                if (
                    task["employee_id"] != data["employee_id"]
                    or task["task_id"] != data["task_id"]
                    or task["workspace_storage"] != "core"
                    or task["brand_id"] != BRAND
                    or task["application_id"] != APP
                    or task["tool"] != "biore"
                ):
                    raise ValueError("Invalid task binding")
        except (IndexError, KeyError, TypeError, ValueError) as error:
            raise HTTPException(503, "TASK_WORKSPACE_RESPONSE_INVALID") from error
        return data

    @staticmethod
    def body(payload, summary):
        try:
            for value, limit in ((payload, MAX_PAYLOAD_BYTES), (summary, MAX_SUMMARY_BYTES)):
                encoded = json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()
                if len(encoded) > limit:
                    raise HTTPException(413, "TASK_WORKSPACE_SIZE_LIMIT")
        except (TypeError, ValueError) as error:
            raise HTTPException(422, "TASK_WORKSPACE_DATA_INVALID") from error
        return {"payload": payload, "summary": summary}

    def envelope(self, response, task_id=None):
        try:
            data = response.json()
        except ValueError as error:
            raise HTTPException(503, "TASK_WORKSPACE_RESPONSE_INVALID") from error
        return self.read_envelope(data, task_id)

    def get(self, task_id):
        response = self.request("GET", self.task_path(task_id))
        if response.status_code == 404:
            raise HTTPException(404, "TASK_NOT_FOUND")
        response.raise_for_status()
        return self.envelope(response, task_id)

    @staticmethod
    def task(document):
        payload = document["payload"]
        return {**payload["task"], "revision": document["revision"], "_workspace": payload}

    def create(self, owner, key, fields, projection, *, state):
        task = {
            **fields, "task_id": uuid4().hex, "employee_id": owner,
            "state": state, "review_outcome": None, "created_at": datetime.now(timezone.utc).isoformat(),
        }
        request_sha = digest(fields)
        payload = {"task": task}
        response = self.request("POST", json={
            "task_id": task["task_id"], "employee_id": owner,
            "idempotency_key": key, "request_sha256": request_sha,
            **self.body(payload, projection(payload)),
        })
        if response.status_code == 409:
            raise HTTPException(409, "IDEMPOTENCY_CONFLICT")
        response.raise_for_status()
        document = self.envelope(response)
        if (
            document["employee_id"] != owner or document["idempotency_key"] != key
            or document["request_sha256"] != request_sha
        ):
            raise HTTPException(503, "TASK_WORKSPACE_RESPONSE_INVALID")
        return self.task(document)

    def list(self, owner, key, cursor):
        params = {"employee_id": owner, "cursor": cursor}
        if key is not None:
            params["idempotency_key"] = key
        response = self.request("GET", params=params)
        response.raise_for_status()
        try:
            result = response.json()
            items = []
            for item in result["items"]:
                doc = self.read_envelope(item, detail=False)
                summary = doc["summary"]
                if (
                    summary["task_id"] != doc["task_id"]
                    or summary["employee_id"] != owner
                    or doc["employee_id"] != owner
                    or (key is not None and doc["idempotency_key"] != key)
                    or summary["brand_id"] != BRAND
                    or summary["application_id"] != APP
                ):
                    raise ValueError("Invalid summary binding")
                items.append({**summary, "idempotency_key": doc["idempotency_key"]})
            next_cursor = result["next_cursor"]
            if next_cursor is not None and (
                not isinstance(next_cursor, str) or not re.fullmatch(r"[0-9]+", next_cursor)
            ):
                raise ValueError("Invalid cursor")
        except (KeyError, TypeError, ValueError) as error:
            raise HTTPException(503, "TASK_WORKSPACE_RESPONSE_INVALID") from error
        return {"items": items, "next_cursor": next_cursor}

    def put(self, previous, payload, projection):
        summary = projection(payload)
        response = self.request("PUT", self.task_path(previous["task_id"]), json={
            "expected_revision": previous["revision"],
            **self.body(payload, summary),
        })
        if response.status_code == 409 and (
            self.service._error_code(response) == "TASK_WORKSPACE_REVISION_CONFLICT"
        ):
            raise RevisionConflict()
        response.raise_for_status()
        document = self.envelope(response, previous["task_id"])
        if (
            document["revision"] != previous["revision"] + 1
            or document["payload"] != payload
            or document["summary"] != summary
            or any(document[key] != previous[key] for key in ("employee_id", "idempotency_key", "request_sha256"))
        ):
            raise HTTPException(503, "TASK_WORKSPACE_RESPONSE_INVALID")
        return document

    def mutate(self, task_id, transition, projection):
        # Only deterministic state transitions belong here. External operations
        # must use their own stable operation ID outside the CAS retry loop.
        for _ in range(CAS_ATTEMPTS):
            previous = self.get(task_id)
            payload = deepcopy(previous["payload"])
            transition(payload["task"], payload)
            if payload == previous["payload"]:
                return self.task(previous)
            try:
                return self.task(self.put(previous, payload, projection))
            except RevisionConflict:
                continue
        raise HTTPException(409, "TASK_WORKSPACE_REVISION_CONFLICT")


def archive_snapshot(payload):
    saved = payload.get("archive", {})
    if not saved:
        return None
    phases = {
        phase: saved.get(phase, {"state": "NOT_STAGED", "local_ref": None, "error": None, "files": []})
        for phase in ("inputs", "output")
    }
    state = "VERIFIED" if all(value["state"] == "VERIFIED" for value in phases.values()) else "PENDING"
    return {"state": state, **phases}


def record_archive_file(payload, phase, local_ref, item, file_id):
    archived = payload.setdefault("archive", {})
    receipt = {
        "state": "VERIFIED", "local_ref": local_ref,
        "error": None, "files": [{**item, "file_id": file_id}],
    }
    if archived.get(phase, receipt) != receipt:
        raise FileArchiveError("FILE_RECEIPT_MISMATCH")
    archived[phase] = receipt


def review_timing(task, archived):
    delivery = None
    if archived and (task.get("state") == "COMPLETED" or
                     task.get("calculation_owner") == "functions" and task.get("state") == "INCOMPLETE"):
        try:
            start = datetime.fromisoformat(task["delivery_origin_at"].replace("Z", "+00:00"))
            end = datetime.fromisoformat(task["delivered_at"].replace("Z", "+00:00"))
            if start.utcoffset() is not None and end.utcoffset() is not None and end >= start:
                delivery = (end - start) // timedelta(milliseconds=1)
        except (AttributeError, KeyError, TypeError, ValueError):
            pass
    # Device progress does not identify each active attempt or its human-wait intervals.
    return {"executionMs": task.get("calculation_ms"), "deliveryMs": delivery}


def review_response(task, archive, findings):
    def confirmed_id(phase):
        files = archive[phase]["files"] if archive and phase in archive else []
        return files[0]["file_id"] if len(files) == 1 else None

    original, result = confirmed_id("inputs"), confirmed_id("output")
    archived = bool(original and result and original != result and archive["state"] == "VERIFIED")
    archive_state = "ARCHIVED" if archived else "PARTIAL" if original or result else "PENDING"
    return {
        key: task[key]
        for key in ("task_id", "employee_id", "application_id", "brand_id", "shop_id", "review_outcome")
    } | {
        "state": task["state"],
        "execution_state": task["state"],
        "timing": review_timing(task, archived),
        "deliveryFinishedAt": task.get("delivered_at") if archived and task["state"] == "COMPLETED" else None,
        "created_at": task.get("created_at"),
        "execution_id": task.get("execution_id"),
        "plan_id": task.get("plan_id"),
        "run_id": task.get("run_id"),
        "input_manifest_ref": task.get("input_manifest_ref"),
        "standard_sha256": task.get("standard_sha256"),
        "progress": task.get("progress", {}),
        "findings": findings,
        "archive_state": archive_state,
        "file_archive": archive,
        "original_file_id": original,
        "result_file_id": result,
    } | ({"source": task["source"]} if task.get("workspace_storage") == "core" else {}) | (
        {"calculation_owner": "functions", "employee_collection": task.get("pilot") == 1} if task.get("calculation_owner") == "functions" else {})


def workspace_summary(payload):
    summary = review_response(payload["task"], archive_snapshot(payload), [])
    # List callers can identify the original without loading workbook options.
    summary["source"] = {
        field: summary["source"][field]
        for field in ("name", "size", "sha256", "file_id")
        if field in summary["source"]
    }
    task = payload["task"]
    if task.get("calculation_owner") == "functions":
        identity = {k: task[k] for k in ("task_id", "employee_id", "brand_id", "application_id",
                                         "shop_id", "tool", "operation")}
        summary.update(identity, identity=identity, pilot=1, summary_version="p4-review-v2",
                       capture_sha256=task.get("capture_sha256"),
                       executionFinishedAt=task.get("executionFinishedAt"),
                       deliveryFinishedAt=task.get("delivered_at"),
                       collection=task.get("collection", {"state": "NOT_COLLECTED", "complete": None,
                                                          "recordCount": None, "fileCount": None}),
                       review_result=task.get("review_result", {
                           "producer": "FUNCTIONS", "outcome": "UNKNOWN", "complete": False,
                           "standard_sha256": task.get("standard_sha256", ""), "result_sha256": ""}))
    return summary
