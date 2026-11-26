"""Common validation and collection for task-bound archive sources."""
from hashlib import sha256
import json
import re

import httpx

from .core_files import FileArchiveError, read_bytes
from .file_archive import ArchiveFile, MAX_FILE_BYTES, MAX_PHASE_BYTES, TaskFileArchive
from .platform import digest


ARCHIVE_ERRORS = (FileArchiveError, httpx.HTTPError, OSError, KeyError, TypeError, ValueError)


def checked_id(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,160}", value):
        raise FileArchiveError("INVALID_LOCAL_ARCHIVE_ID")
    return value


def read_saved_result(store, task):
    tid = checked_id(task["task_id"])
    if task.get("local_result") != tid + ".result.json":
        raise FileArchiveError("ARCHIVE_RESULT_BINDING_MISMATCH")
    result = json.loads((store.root / task["local_result"]).read_bytes())
    if (digest(result) != task["result_sha256"]
            or any(result[k] != task[k] for k in ("task_id", "tool", "standard_sha256"))):
        raise FileArchiveError("ARCHIVE_RESULT_BINDING_MISMATCH")
    return result


class HttpFileArchive:
    def __init__(self, store, local, files, local_ref):
        self.store = store
        self.ledger = TaskFileArchive(store)
        self.local = local
        self.files = files
        self.local_ref = checked_id(local_ref)

    def read_manifest(self, path, **kwargs):
        response = self.local.get(path, **kwargs)
        response.raise_for_status()
        return response.json()

    def download_files(self, path, items, ensure_lease=lambda: None, **kwargs):
        files = []
        remaining = MAX_PHASE_BYTES
        for item in items:
            ensure_lease()
            oid = checked_id(item["id"])
            size = item["size"]
            if type(size) is not int or not 0 <= size <= min(MAX_FILE_BYTES, remaining):
                raise FileArchiveError("FILE_SIZE_LIMIT")
            with self.local.stream("GET", f"{path}/{oid}", **kwargs) as response:
                content = read_bytes(response, size)
            if len(content) != size or sha256(content).hexdigest() != item["sha256"]:
                raise FileArchiveError("ARCHIVE_SOURCE_CHANGED")
            files.append(ArchiveFile(oid, item["role"], item["name"], item["media_type"], content))
            remaining -= size
        return files

    def prepare(self, task, ensure_lease=lambda: None):
        tid = task["task_id"]
        self.ledger.begin(tid, self.local_ref)
        if self.ledger.snapshot(tid)["inputs"]["state"] != "NOT_STAGED":
            return
        try:
            self.files.require_owner(task)
            files = self.inputs(task, ensure_lease)
            ensure_lease()
            self.ledger.stage(tid, "inputs", self.local_ref, files, allow_empty=self.allow_empty_inputs)
        except ARCHIVE_ERRORS as error:
            self.ledger.record_error(tid, "inputs", error)

    def finalize(self, task):
        tid = task["task_id"]
        archive = self.ledger.snapshot(tid)
        if archive is None or archive["inputs"]["local_ref"] != self.local_ref:
            raise FileArchiveError("ARCHIVE_PLAN_BINDING_MISMATCH")
        if task["state"] in ("COMPLETED", "UNKNOWN") and archive["output"]["state"] == "NOT_STAGED":
            try:
                self.files.require_owner(task)
                result = read_saved_result(self.store, task)
                run_id, files = self.outputs(task, result["details"])
                self.ledger.stage(tid, "output", run_id, files)
            except ARCHIVE_ERRORS as error:
                self.ledger.record_error(tid, "output", error)
        return self.ledger.transfer(task, self.files)
