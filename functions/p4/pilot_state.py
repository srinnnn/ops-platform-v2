"""Replaceable storage for P4 pilots, with Core as the production authority."""

import base64
from copy import deepcopy
from datetime import datetime, timezone
import json
import re
from uuid import uuid4
import zlib

import httpx
from fastapi import HTTPException

from .core_files import FileArchiveError, ServiceFileArchive
from .file_archive import MAX_FILE_BYTES, PHASES, TaskFileArchive, archive_metadata, error_code
from .platform import Store, digest
from .review_input import review_input
from .pilot_schedule import public_schedule_rejection


def stamp():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def review_fact(task, result):
    return {"producer": "FUNCTIONS", "complete": result["complete"], "outcome": result["outcome"],
            "result_sha256": digest(result), "standard_sha256": task["standard_sha256"],
            "capture_sha256": task["capture_sha256"]}


def review_projection(task):
    """Only Functions-written facts form the monitoring contract; absent facts stay unknown."""
    collection = task.get('collection', {'state':'NOT_COLLECTED', 'complete':None,
                                         'recordCount':None, 'fileCount':None})
    if task.get('tool') == 'rapido' and task.get('operation') == 'coupon':
        collection = {key: collection.get(key) for key in ('state','complete','recordCount','fileCount')}
        observed = task.get('collection', {})
        valid = (isinstance(task.get('collector_identity_config'), dict)
                 and observed.get('identity_source') == 'COLLECTOR_OBSERVED'
                 and observed.get('context_kind') == 'MERCHANT_GLOBAL')
        collection.update(identity_source='COLLECTOR_OBSERVED' if valid else 'UNKNOWN',
                          context_kind='MERCHANT_GLOBAL' if valid else 'UNKNOWN',
                          coupon_shop_scope='UNKNOWN', coupon_brand_scope='UNKNOWN')
    return {
        "summary_version": "p4-review-v2",
        "identity": {key: task.get(key) for key in (
            "task_id", "employee_id", "brand_id", "application_id", "shop_id", "tool", "operation")},
        "created_at": task.get("created_at"), "updated_at": task.get("updated_at"),
        "collection": collection,
        "review_result": task.get("review_result", {"producer": "FUNCTIONS", "complete": False,
            "outcome": "UNKNOWN", "result_sha256": None, "standard_sha256": task.get("standard_sha256"),
            "capture_sha256": task.get("capture_sha256")}),
        "timing": task.get("timing", {"executionMs": None, "deliveryMs": None}),
        "executionFinishedAt": task.get("executionFinishedAt"),
        "deliveryFinishedAt": task.get("deliveryFinishedAt"),
    }


def public_task(task, archive):
    if task.get("coupon_review_result"):
        task = {**task, "result": task["coupon_review_result"]}
    state = task["state"]
    if archive["inputs"]["state"] == "VERIFIED" and state == "AWAITING_ORIGINAL" and task.get("preparation_state") != "DRAFT":
        state = "PREPARED"
    if archive["state"] == "VERIFIED" and task.get("result"):
        state = "COMPLETED" if task["result"]["complete"] else "INCOMPLETE"
    if task.get("coupon_review_pending"):
        state = "ARCHIVE_PENDING"
    result = {
        "progress_revision": 0,
        **{k: v for k, v in task.items() if k not in ("no_export_proof", "_browser_job", "_browser_setup_digest", "_preparation_key", "_original_name", "_inspection", "_preparation_results", "_freeze_sha256", "_prepared_input", "_pilot_archive", "_rituals_pdf_parts", "_rituals_pdf_files", "_rituals_index", "_chrome_coupon_binding", "_chrome_coupon_stop", "_chrome_bape_binding", "_chrome_bape_stop", "_chrome_bape_rejection", "_chrome_bape_processing", "_chrome_bape_upload_started", "_chrome_bape_baseline", "bape_not_sent_proof", "bape_not_sent_intent_sha256", "coupon_capture", "_schedule_attempted", "_schedule_rejections", "_schedule_corrections", "schedule_rejection", "_execution_submission")},
        "state": state,
        "file_archive": archive,
        **(review_projection(task) if task.get("tool") in ("rapido", "columbia", "bape", "rituals") else {}),
    }
    if "_chrome_coupon_binding" in task:
        result.update(chrome_rapido_coupon=True, coupon_review_locked="_chrome_coupon_stop" in task,
                      coupon_review_pending="coupon_review_pending" in task)
    if task.get("tool") == "bape" and task.get("export_confirmed") is True:
        result.pop("bape_snapshot_sha256", None)
        if task.get("failure_reason") == "BAPE_EXPORT_REJECTED":
            result.pop("failure_reason", None)
    if task.get("tool") == "rituals":
        result["batch_id"] = task["parameters"]["pdf_confirmation"]["batch_id"]
        if state == "PREPARED" and not task.get("pdf_confirmation_sha256"):
            result["state"] = "AWAITING_ORIGINAL"
    if task.get("_browser_setup_digest"):
        job = task.get("_browser_job") or {}
        result["browser_handoff"] = ("registered" if task.get("execution_id")
                                     and task["execution_id"] == job.get("execution_id") else "pending")
    rejection = public_schedule_rejection(task)
    if rejection is not None:
        result['schedule_rejection'] = rejection
    return result


def archive_snapshot(task):
    phases = {
        phase: task["_pilot_archive"].get(
            phase, {"state": "NOT_STAGED", "local_ref": None, "error": None, "files": []}
        )
        for phase in PHASES
    }
    complete = all(value["state"] == "VERIFIED" for value in phases.values())
    return coupon_archive_snapshot(task, {"state": "VERIFIED" if complete else "PENDING", **phases})


def coupon_archive_snapshot(task, snapshot):
    """Coupon revisions keep the original capture and every committed file immutable."""
    if task.get('tool') != 'rapido' or task.get('operation') != 'coupon':
        return snapshot
    versions = task.get('coupon_review_archives', [])
    if versions:
        snapshot = {**snapshot, 'output': versions[-1],
                    'coupon_history': [snapshot['output'], *versions[:-1]]}
    if task.get('coupon_review_pending') or snapshot['output']['state'] != 'VERIFIED':
        snapshot = {**snapshot, 'state': 'PENDING'}
    return snapshot


def transfer_coupon_review(state, task, files, content):
    """Transfer only the already claimed coupon revision using its durable operation ID."""
    pending = task['coupon_review_pending']
    item = pending['archive']['files'][0]
    if pending['archive']['state'] == 'VERIFIED':
        return task
    failure, file_id = None, None
    try:
        file_id = files.archive(task, {**item, 'upload_key': item['operation_id']}, content)
    except (FileArchiveError, httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
        failure = error_code(exc)
    def record(current):
        saved = current.get('coupon_review_pending')
        if saved is None or saved['request_sha256'] != pending['request_sha256']:
            # Another same-packet request may already have committed this revision.
            if current.get('coupon_review_revision') == pending['revision']:
                return
            raise FileArchiveError('FILE_RECEIPT_MISMATCH')
        archive = saved['archive']
        if archive['files'][0]['operation_id'] != item['operation_id']:
            raise FileArchiveError('FILE_RECEIPT_MISMATCH')
        if file_id is not None:
            if archive['files'][0]['file_id'] not in (None, file_id):
                raise FileArchiveError('FILE_RECEIPT_MISMATCH')
            archive['files'][0]['file_id'] = file_id
            archive['state'] = 'VERIFIED'
        archive['error'] = failure
    return state.mutate(task['task_id'], record)


BROWSER_JOB_FIELDS = ("preparation_id", "preview_sha256", "activity_id", "task_name",
                      "brand", "status", "stage", "read", "total", "expires_at")


def browser_summary(task):
    job = task.get("_browser_job")
    if not job or task.get("tool") != "anf":
        return {}
    summary = {k: job[k] for k in BROWSER_JOB_FIELDS}
    if task.get("preparation_state") == "FROZEN":
        if (task.get("execution_device") != "browser" or not task.get("execution_id")
                or task["execution_id"] != job.get("execution_id")):
            raise HTTPException(503, "TASK_WORKSPACE_RESPONSE_INVALID")
        summary["execution_id"] = job["execution_id"]
    elif task.get("preparation_state") != "DRAFT" or "execution_id" in job:
        raise HTTPException(503, "TASK_WORKSPACE_RESPONSE_INVALID")
    return {"browser_job": summary}



def projection(task):
    public = public_task(task, archive_snapshot(task))
    keys = (
        "brand", "brand_id", "application_id", "shop_id", "tool", "pilot", "task_id",
        "employee_id", "state", "standard_sha256", "execution_id", "progress_revision",
        "review_outcome", "file_archive", "execution_contract", "collection", "review_result",
        "schedule_id", "scheduled_for", "schedule_status", "execution_device", "preparation_state", "prepared_input_sha256",
    )
    if "_chrome_coupon_binding" in task:
        # Core limits each list summary to 128 KiB. Keep each coupon ID once in
        # coupon_checks. Detailed decisions and older files stay on the original task.
        keys += ("chrome_rapido_coupon", "coupon_review_locked", "coupon_review_pending")
        public["file_archive"] = {key: public["file_archive"][key] for key in ("state", "inputs", "output")}
    elif task.get("tool") in ("rapido", "columbia", "bape"):
        keys += ("parameters", "coupon_reviews")
    if task.get("tool") == "rituals":
        keys += ("operation", "batch_id", "capture_sha256", "dispatch_issued_at", "summary_version",
                 "identity", "created_at", "updated_at", "timing", "executionFinishedAt",
                 "deliveryFinishedAt", "result_receipt")
    if task.get("tool") == "bape" and task.get("export_confirmed") is True:
        keys += ("dispatch_issued_at", "export_confirmed")
    if task.get("tool") in ("rapido", "columbia", "bape"):
        keys += ("operation", "capture_sha256", "coupon_checks", "coupon_review_revision",
                 "summary_version", "identity", "created_at", "updated_at",
                 "timing", "executionFinishedAt", "deliveryFinishedAt", "result_receipt")
    summary = {**{key: public[key] for key in keys if key in public}, "review_input": review_input(task), **browser_summary(task)}
    if task.get("tool") == "bape" and task.get("export_confirmed") is True and task.get("failure_reason") == "BAPE_EXPORT_REJECTED":
        summary["failure_reason"] = task["failure_reason"]
    return summary


class LocalPilotState:
    """Legacy disk state for isolated fixture routes."""

    def __init__(self, root, *, enrolled_review_profile=False):
        self.enrolled_review_profile = enrolled_review_profile
        self.store = Store(root)
        self.archive = TaskFileArchive(self.store)

    def close(self):
        self.store.db.close()

    def create(self, owner, key, fields):
        if self.enrolled_review_profile and fields.get("tool") in ("rapido", "columbia", "bape"):
            fields = {**fields, "summary_version": "p4-review-v2"}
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

    def find(self, owner, key, scope):
        with self.store.lock:
            row = self.store.db.execute(
                "SELECT body FROM tasks WHERE owner=? AND key=?", (owner, key)
            ).fetchone()
        if row is None:
            return None
        task = json.loads(row[0])
        if (task['employee_id'] != owner or (task['brand_id'], task['application_id']) != scope):
            raise HTTPException(503, 'TASK_WORKSPACE_RESPONSE_INVALID')
        return task

    def mutate(self, tid, transition):
        with self.store.lock, self.store.db as db:
            db.execute("BEGIN IMMEDIATE")
            old = self.get(tid)
            task = deepcopy(old)
            transition(task)
            if task != old:
                task["updated_at"] = stamp()
                task["revision"] += 1
                db.execute("UPDATE tasks SET body=? WHERE id=?", (json.dumps(task), tid))
            return task

    def snapshot(self, task):
        return coupon_archive_snapshot(task, self.archive.snapshot(task["task_id"]))

    def browser_jobs(self, owner, scope):
        with self.store.lock:
            rows = self.store.db.execute(
                """SELECT id FROM tasks WHERE owner=? AND json_extract(body,'$.brand_id')=?
                   AND json_extract(body,'$.application_id')=? AND json_extract(body,'$.shop_id')=?
                   AND json_extract(body,'$.preparation_state') IN ('DRAFT','FROZEN')
                   AND json_extract(body,'$._browser_job') IS NOT NULL ORDER BY rowid DESC""",
                (owner, scope['brand_id'], scope['application_id'], scope['shop_id']),
            ).fetchall()
            for (tid,) in rows:
                task = self.get(tid)
                if task['employee_id'] != owner or any(task.get(k) != v for k, v in scope.items()):
                    raise HTTPException(503, "TASK_WORKSPACE_RESPONSE_INVALID")
                job = browser_summary(task)['browser_job']
                if task.get('scheduled_for'):
                    job['scheduled_for'] = task['scheduled_for']
                yield job

    def listing(self, owner, brand, app, shops, cursor):
        with self.store.lock:
            rows = self.store.db.execute(
                """SELECT id FROM tasks WHERE owner=? AND json_extract(body,'$.brand_id')=?
                   AND json_extract(body,'$.application_id')=? AND json_extract(body,'$.pilot')=1
                   AND coalesce(json_extract(body,'$.preparation_state'),'') != 'DRAFT'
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


_COUPON_DETAILS = "_chrome_coupon_zlib_v1"


def _coupon_storage(task, *, reading):
    """Keep Core's lease, status and file receipts readable. Only P4 opens the large review details."""
    if ("_chrome_coupon_binding" not in task or task.get("tool") != "rapido"
            or task.get("operation") != "coupon" or task.get("application_id") != "p4-rapido-review"):
        if _COUPON_DETAILS in task:
            raise ValueError("Unexpected coupon details")
        return task

    def convert(row, keys, limit):
        if reading:
            if _COUPON_DETAILS not in row:  # Earlier workspaces have plain JSON.
                return row
            stream = zlib.decompressobj()
            raw = stream.decompress(base64.b64decode(row[_COUPON_DETAILS], validate=True), limit + 1)
            if len(raw) > limit or not stream.eof or stream.unused_data:
                raise ValueError("Invalid coupon data")
            values = json.loads(raw)
            if (not isinstance(values, dict) or not values or not values.keys() <= keys
                    or values.keys() & row.keys() or not all(isinstance(v, dict) for v in values.values())):
                raise ValueError("Invalid coupon fields")
            return {**{k: v for k, v in row.items() if k != _COUPON_DETAILS}, **values}

        values = {k: v for k, v in row.items() if k in keys}
        if not values:
            return row
        # The original engine fingerprints JSON in insertion order, including the coupon fields.
        raw = json.dumps(values, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()
        if len(raw) > limit:
            raise HTTPException(413, "FILE_SIZE_LIMIT")
        packed = base64.b64encode(zlib.compress(raw, level=1)).decode("ascii")
        return {**{k: v for k, v in row.items() if k not in keys}, _COUPON_DETAILS: packed}

    # Original capture and latest decision each fit one archive. A pending decision is a third.
    stored = convert(task, {"coupon_capture", "result", "coupon_reviews", "coupon_review_result"}, 2 * MAX_FILE_BYTES)
    if "coupon_review_pending" in stored:
        pending = convert(stored["coupon_review_pending"], {"result", "reviews"}, MAX_FILE_BYTES)
        stored = {**stored, "coupon_review_pending": pending}
    return stored


class CorePilotState:
    def __init__(self, clients, *, enrolled_review_profile=False):
        self.enrolled_review_profile = enrolled_review_profile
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
            task = _coupon_storage(task, reading=True)
            return {**task, "revision": document["revision"], "_pilot_archive": payload["archive"]}
        except (KeyError, TypeError, ValueError, RecursionError, zlib.error) as exc:
            raise HTTPException(503, "TASK_WORKSPACE_RESPONSE_INVALID") from exc

    @staticmethod
    def _payload(task):
        body = {k: v for k, v in task.items() if k not in ("revision", "_pilot_archive")}
        return {
            "task": _coupon_storage(body, reading=False),
            "archive": task["_pilot_archive"],
        }

    def close(self):
        # The shared process owns the inherited Core HTTP client.
        pass

    def create(self, owner, key, fields):
        if self.enrolled_review_profile and fields.get("tool") in ("rapido", "columbia", "bape"):
            fields = {**fields, "summary_version": "p4-review-v2"}
        if self.enrolled_review_profile and fields.get("tool") == "rituals":
            # The retained PDF handler calls create() only after the operator confirms.
            if not fields.get("parameters", {}).get("pdf_confirmation"):
                raise HTTPException(409, "RITUALS_PDF_CONFIRMATION_REQUIRED")
            fields = {**fields, "operation": "price", "summary_version": "p4-review-v2"}
        scope = fields["brand_id"], fields["application_id"]
        task = {
            **fields, "task_id": uuid4().hex, "employee_id": owner,
            "state": "AWAITING_ORIGINAL", "review_outcome": None, "_pilot_archive": {},
            "created_at": stamp(), "updated_at": None,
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

    def find(self, owner, key, scope):
        client = self.clients[scope]
        result = self._call(lambda: client.list(owner, idempotency_key=key))
        try:
            if result['next_cursor'] is not None or len(result['items']) > 1:
                raise ValueError('Invalid exact lookup')
            if not result['items']:
                return None
            row = result['items'][0]
            if row['employee_id'] != owner or row['idempotency_key'] != key:
                raise ValueError('Invalid owner/key')
            document = self._call(client.get, row['task_id'])
            if document['employee_id'] != owner or document['idempotency_key'] != key:
                raise ValueError('Invalid fetched owner/key')
            return self._task(document, scope, row['task_id'])
        except (KeyError, TypeError, ValueError) as exc:
            raise HTTPException(503, 'TASK_WORKSPACE_RESPONSE_INVALID') from exc

    def mutate(self, tid, transition):
        previous = self.get(tid)
        scope = previous["brand_id"], previous["application_id"]
        for _ in range(5):
            task = deepcopy(previous)
            transition(task)
            if task == previous:
                return previous
            task["updated_at"] = stamp()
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

    def browser_jobs(self, owner, scope):
        # Core lists newest first with a decreasing sequence cursor. Keep
        # drafts out of the employee dispatch listing and never fetch payloads.
        client = self.clients[scope["brand_id"], scope["application_id"]]
        cursor = "0"
        while True:
            result = self._call(client.list, owner, cursor)
            for row in result["items"]:
                view = row["summary"]
                if "browser_job" not in view:
                    continue
                job = view["browser_job"]
                frozen = view.get("preparation_state") == "FROZEN"
                expected = set(BROWSER_JOB_FIELDS) | ({"execution_id"} if frozen else set())
                if (row["employee_id"] != owner or view.get("employee_id") != owner
                        or view.get("task_id") != row["task_id"] or view.get("pilot") != 1
                        or view.get("tool") != "anf" or view.get("preparation_state") not in ("DRAFT","FROZEN")
                        or any(view.get(k) != v for k, v in scope.items())
                        or not isinstance(job, dict) or set(job) != expected
                        or frozen and (view.get("execution_device") != "browser" or not job["execution_id"]
                                       or job["execution_id"] != view.get("execution_id"))
                        or job["brand"] != scope["brand"] or job["preparation_id"] != row["task_id"]):
                    raise HTTPException(503, "TASK_WORKSPACE_RESPONSE_INVALID")
                if frozen and view.get("scheduled_for"):
                    job = {**job, "scheduled_for": view["scheduled_for"]}
                yield job
            following = result["next_cursor"]
            if following is None:
                return
            if int(following) <= 0 or (cursor != "0" and int(following) >= int(cursor)):
                raise HTTPException(503, "TASK_WORKSPACE_RESPONSE_INVALID")
            cursor = following

    def listing(self, owner, brand, app, shops, cursor):
        while True:
            result = self._listing_page(owner, brand, app, shops, cursor)
            if result["items"] or result["next_cursor"] is None:
                return result
            if result["next_cursor"] <= cursor:
                raise HTTPException(503, "TASK_WORKSPACE_RESPONSE_INVALID")
            cursor = result["next_cursor"]

    def _listing_page(self, owner, brand, app, shops, cursor):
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
                if view["shop_id"] in shops and view.get("preparation_state") != "DRAFT":
                    items.append({**view, "revision": document["revision"]})
            cursor = result["next_cursor"]
            if cursor is not None and (not isinstance(cursor, str) or not re.fullmatch(r"[0-9]+", cursor)):
                raise ValueError("Invalid cursor")
        except (KeyError, TypeError, ValueError) as exc:
            raise HTTPException(503, "TASK_WORKSPACE_RESPONSE_INVALID") from exc
        return {"items": items, "next_cursor": None if cursor is None else int(cursor)}

    def stage(self, task, phase, ref, item, files, *, reserve=None):
        role, name, mime, size, fingerprint = archive_metadata(item)
        wanted = {
            "object_id": item.object_id, "role": role, "name": name, "mime": mime,
            "size": size, "sha256": fingerprint,
        }
        operation = str(uuid4())

        def stage(current):
            # A capture reservation and its immutable file operation share one Core revision.
            if reserve is not None:
                reserve(current)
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
            if phase == "output" and current.get("export_confirmed") is True:
                if current.get("_chrome_bape_processing") != task.get("_chrome_bape_processing"):
                    raise FileArchiveError("FILE_RECEIPT_MISMATCH")
                current.pop("_chrome_bape_processing", None)
            if file_id is not None:
                old["file_id"] = file_id
                saved["state"] = "VERIFIED"
                if phase == "output" and current.get("export_confirmed") is True:
                    current["deliveryFinishedAt"] = stamp()
                    current["timing"]["deliveryMs"] = max(0, round(1000 * (
                        datetime.fromisoformat(current["deliveryFinishedAt"].replace("Z", "+00:00"))
                        - datetime.fromisoformat(current["executionFinishedAt"].replace("Z", "+00:00"))
                    ).total_seconds()))
            saved["error"] = failure

        return self.snapshot(self.mutate(task["task_id"], record))

    def retry(self, task, files):
        for phase in PHASES:
            if self.snapshot(task)[phase]["state"] == "PENDING":
                self._finish(task, phase, files)
                task = self.get(task["task_id"], (task["brand_id"], task["application_id"]))
        return self.snapshot(task)
