"""Replaceable storage for P4 pilots, with Core as the production authority."""

from copy import deepcopy
import json
import re
from uuid import uuid4

import httpx
from fastapi import HTTPException

from .core_files import FileArchiveError, ServiceFileArchive
from .file_archive import PHASES, TaskFileArchive, archive_metadata, error_code
from .platform import Store, digest


def public_task(task, archive):
    state = task["state"]
    if archive["inputs"]["state"] == "VERIFIED" and state == "AWAITING_ORIGINAL":
        state = "PREPARED"
    if archive["state"] == "VERIFIED" and task.get("result"):
        state = "COMPLETED" if task["result"]["complete"] else "INCOMPLETE"
    return {
        "progress_revision": 0,
        **{k: v for k, v in task.items() if k != "_pilot_archive"},
        "state": state,
        "file_archive": archive,
    }


def archive_snapshot(task):
    phases = {
        phase: task["_pilot_archive"].get(
            phase, {"state": "NOT_STAGED", "local_ref": None, "error": None, "files": []}
        )
        for phase in PHASES
    }
    complete = all(value["state"] == "VERIFIED" for value in phases.values())
    return {"state": "VERIFIED" if complete else "PENDING", **phases}


def projection(task):
    public = public_task(task, archive_snapshot(task))
    keys = (
        "brand", "brand_id", "application_id", "shop_id", "tool", "pilot", "task_id",
        "employee_id", "state", "standard_sha256", "execution_id", "progress_revision",
        "review_outcome", "file_archive",
    )
    return {key: public[key] for key in keys if key in public}


class LocalPilotState:
    """Legacy disk state for isolated fixture routes."""

    def __init__(self, root):
        self.store = Store(root)
        self.archive = TaskFileArchive(self.store)

    def close(self):
        self.store.db.close()

    def create(self, owner, key, fields):
        try:
            task = self.store.create(owner, key, fields, state="AWAITING_ORIGINAL")
        except ValueError as exc:
            raise HTTPException(409, "IDEMPOTENCY_CONFLICT") from exc
        self.archive.begin(task["task_id"])
        return task

    def get(self, tid):
        try:
            return self.store.get(tid)
        except KeyError:
            raise HTTPException(404, "TASK_NOT_FOUND") from None

    def mutate(self, tid, transition):
        with self.store.lock, self.store.db as db:
            db.execute("BEGIN IMMEDIATE")
            old = self.get(tid)
            task = deepcopy(old)
            transition(task)
            if task != old:
                task["revision"] += 1
                db.execute("UPDATE tasks SET body=? WHERE id=?", (json.dumps(task), tid))
            return task

    def snapshot(self, task):
        return self.archive.snapshot(task["task_id"])

    def listing(self, owner, brand, app, shops, cursor):
        with self.store.lock:
            rows = self.store.db.execute(
                """SELECT id FROM tasks WHERE owner=? AND json_extract(body,'$.brand_id')=?
                   AND json_extract(body,'$.application_id')=? AND json_extract(body,'$.pilot')=1
                   AND json_extract(body,'$.shop_id') IN (SELECT value FROM json_each(?))
                   ORDER BY rowid DESC LIMIT 51 OFFSET ?""",
                (owner, brand, app, json.dumps(shops), cursor),
            ).fetchall()
        tasks = [self.get(tid) for (tid,) in rows[:50]]
        return {
            "items": [public_task(task, self.snapshot(task)) for task in tasks],
            "next_cursor": cursor + 50 if len(rows) > 50 else None,
        }

    def stage(self, task, phase, ref, item, files):
        with self.store.lock, self.store.db as db:
            db.execute("BEGIN IMMEDIATE")
            self.archive._stage(db, task["task_id"], phase, ref, [item], exact=True)
        return self.retry(task, files)

    def retry(self, task, files):
        return self.archive.transfer(task, files)


class CorePilotState:
    def __init__(self, clients):
        self.clients = dict(clients)

    @staticmethod
    def _call(operation, *args):
        from platform_task_workspace import WorkspaceError

        try:
            return operation(*args)
        except WorkspaceError as exc:
            status = exc.status_code
            if status in (401, 503):
                raise HTTPException(503, "TASK_WORKSPACE_UNAVAILABLE") from exc
            raise HTTPException(status, exc.code) from exc

    @staticmethod
    def _task(document, scope, tid=None):
        try:
            payload = document["payload"]
            task = payload["task"]
            if (
                (task["brand_id"], task["application_id"]) != scope
                or task["task_id"] != document["task_id"]
                or tid is not None and task["task_id"] != tid
                or task["employee_id"] != document["employee_id"]
                or task["pilot"] != 1
                or not isinstance(payload["archive"], dict)
                or "_pilot_archive" in task
            ):
                raise ValueError("Invalid task scope")
            return {**task, "revision": document["revision"], "_pilot_archive": payload["archive"]}
        except (KeyError, TypeError, ValueError) as exc:
            raise HTTPException(503, "TASK_WORKSPACE_RESPONSE_INVALID") from exc

    @staticmethod
    def _payload(task):
        return {
            "task": {k: v for k, v in task.items() if k not in ("revision", "_pilot_archive")},
            "archive": task["_pilot_archive"],
        }

    def close(self):
        # The shared process owns the inherited Core HTTP client.
        pass

    def create(self, owner, key, fields):
        scope = fields["brand_id"], fields["application_id"]
        task = {
            **fields, "task_id": uuid4().hex, "employee_id": owner,
            "state": "AWAITING_ORIGINAL", "review_outcome": None, "_pilot_archive": {},
        }
        fingerprint = digest(fields)
        try:
            document = self._call(
                self.clients[scope].create, task["task_id"], owner, key, fingerprint,
                self._payload(task), projection(task),
            )
        except HTTPException as exc:
            if exc.status_code == 409:
                raise HTTPException(409, "IDEMPOTENCY_CONFLICT") from exc
            raise
        if (
            document["employee_id"] != owner or document["idempotency_key"] != key
            or document["request_sha256"] != fingerprint
        ):
            raise HTTPException(503, "TASK_WORKSPACE_RESPONSE_INVALID")
        return self._task(document, scope)

    def get(self, tid, scope=None):
        # Existing employee and device URLs contain only the task ID.
        scopes = ((scope, self.clients[scope]),) if scope else self.clients.items()
        found = None
        for candidate, client in scopes:
            try:
                document = self._call(client.get, tid)
            except HTTPException as exc:
                if exc.status_code == 404 and exc.detail == "TASK_WORKSPACE_NOT_FOUND":
                    continue
                raise
            if found is not None:
                raise HTTPException(409, "PILOT_TASK_SCOPE_AMBIGUOUS")
            found = self._task(document, candidate, tid)
        if found is None:
            raise HTTPException(404, "TASK_NOT_FOUND")
        return found

    def mutate(self, tid, transition):
        previous = self.get(tid)
        scope = previous["brand_id"], previous["application_id"]
        for _ in range(5):
            task = deepcopy(previous)
            transition(task)
            if task == previous:
                return previous
            try:
                document = self._call(
                    self.clients[scope].replace, tid, previous["revision"],
                    self._payload(task), projection(task),
                )
            except HTTPException as exc:
                if exc.status_code != 409 or exc.detail != "TASK_WORKSPACE_REVISION_CONFLICT":
                    raise
                previous = self.get(tid, scope)
                continue
            changed = self._task(document, scope, tid)
            if (
                changed["revision"] != previous["revision"] + 1
                or changed["employee_id"] != previous["employee_id"]
                or self._payload(changed) != self._payload(task)
            ):
                raise HTTPException(503, "TASK_WORKSPACE_RESPONSE_INVALID")
            return changed
        raise HTTPException(409, "TASK_WORKSPACE_REVISION_CONFLICT")

    def snapshot(self, task):
        return archive_snapshot(task)

    def listing(self, owner, brand, app, shops, cursor):
        client = self.clients.get((brand, app))
        if not client:
            return {"items": [], "next_cursor": None}
        result = self._call(client.list, owner, str(cursor))
        items = []
        try:
            for document in result["items"]:
                view = document["summary"]
                if (
                    (view["brand_id"], view["application_id"]) != (brand, app)
                    or view["task_id"] != document["task_id"]
                    or view["employee_id"] != owner
                    or document["employee_id"] != owner
                    or view["pilot"] != 1
                ):
                    raise ValueError("Invalid summary scope")
                if view["shop_id"] in shops:
                    items.append({**view, "revision": document["revision"]})
            cursor = result["next_cursor"]
            if cursor is not None and (not isinstance(cursor, str) or not re.fullmatch(r"[0-9]+", cursor)):
                raise ValueError("Invalid cursor")
        except (KeyError, TypeError, ValueError) as exc:
            raise HTTPException(503, "TASK_WORKSPACE_RESPONSE_INVALID") from exc
        return {"items": items, "next_cursor": None if cursor is None else int(cursor)}

    def stage(self, task, phase, ref, item, files):
        role, name, mime, size, fingerprint = archive_metadata(item)
        wanted = {
            "object_id": item.object_id, "role": role, "name": name, "mime": mime,
            "size": size, "sha256": fingerprint,
        }
        operation = str(uuid4())

        def stage(current):
            archive = current["_pilot_archive"]
            pending = archive.get(phase)
            if pending is None or pending["state"] == "NOT_STAGED":
                if pending is not None and pending["local_ref"] not in (None, ref):
                    raise FileArchiveError("STAGED_FILE_CHANGED")
                archive[phase] = {
                    "state": "PENDING", "local_ref": ref, "error": None,
                    "files": [{**wanted, "operation_id": operation, "file_id": None}],
                }
            elif (
                pending["local_ref"] != ref or len(pending["files"]) != 1
                or any(pending["files"][0][key] != value for key, value in wanted.items())
            ):
                raise FileArchiveError("STAGED_FILE_CHANGED")

        current = self.mutate(task["task_id"], stage)
        return self._finish(current, phase, files, item.content)

    def _finish(self, task, phase, files: ServiceFileArchive, content=None):
        snapshot = self.snapshot(task)
        pending = snapshot[phase]
        if pending["state"] != "PENDING":
            return snapshot
        item = pending["files"][0]
        failure = None
        file_id = None
        try:
            file_id = files.recover(task, item) if content is None else files.archive(
                task, {**item, "upload_key": item["operation_id"]}, content,
            )
            if file_id is None:
                failure = "FILE_RESUBMISSION_REQUIRED"
        except (FileArchiveError, httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
            failure = error_code(exc)

        def record(current):
            saved = current["_pilot_archive"][phase]
            old = saved["files"][0]
            if old["operation_id"] != item["operation_id"] or (
                file_id is not None and old["file_id"] not in (None, file_id)
            ):
                raise FileArchiveError("FILE_RECEIPT_MISMATCH")
            if saved["state"] == "VERIFIED":
                return
            if file_id is not None:
                old["file_id"] = file_id
                saved["state"] = "VERIFIED"
            saved["error"] = failure

        return self.snapshot(self.mutate(task["task_id"], record))

    def retry(self, task, files):
        for phase in PHASES:
            if self.snapshot(task)[phase]["state"] == "PENDING":
                self._finish(task, phase, files)
                task = self.get(task["task_id"], (task["brand_id"], task["application_id"]))
        return self.snapshot(task)
