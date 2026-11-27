"""Inspect a stopped P4 pilot SQLite snapshot and restore its verified metadata."""

from argparse import ArgumentParser
from collections import Counter
from contextlib import closing
from dataclasses import dataclass
from hashlib import file_digest
import json
from pathlib import Path
import re
import sqlite3

from fastapi import HTTPException

from .core_files import FileArchiveError, ServiceFileArchive
from .file_archive import FILE_FIELDS, PHASES
from .pilot_state import CorePilotState, projection


@dataclass(frozen=True)
class LegacyTask:
    key: str
    request_sha256: str
    task: dict


def read_snapshot(database, expected_sha256):
    """Read metadata only. The caller must supply a stopped consistent copy."""
    path = Path(database).resolve(strict=True)
    if not path.is_file() or any(Path(str(path) + suffix).exists() for suffix in ("-wal", "-shm", "-journal")):
        raise ValueError("PILOT_SNAPSHOT_NOT_QUIESCENT")
    if not re.fullmatch(r"[a-f0-9]{64}", expected_sha256):
        raise ValueError("PILOT_SNAPSHOT_HASH_INVALID")

    def check_bytes():
        with path.open("rb") as source:
            if file_digest(source, "sha256").hexdigest() != expected_sha256:
                raise ValueError("PILOT_SNAPSHOT_HASH_MISMATCH")

    check_bytes()
    records = []
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
        for tid, owner, key, fingerprint, body in db.execute(
            "SELECT id,owner,key,request_hash,body FROM tasks WHERE json_extract(body,'$.pilot')=1 ORDER BY id"
        ):
            task = json.loads(body)
            if (
                (task.get("task_id"), task.get("employee_id")) != (tid, owner)
                or type(task.get("revision")) is not int or task["revision"] < 1
                or any(not isinstance(task.get(field), str) or not task[field]
                       for field in ("brand", "brand_id", "application_id", "shop_id", "tool", "state"))
                or not re.fullmatch(r"[a-f0-9]{64}", fingerprint) or not key
            ):
                raise ValueError("INVALID_LEGACY_PILOT_TASK")
            archive = {}
            for phase, ref, staged, error in db.execute(
                "SELECT phase,local_ref,staged,error FROM task_file_archive WHERE task_id=?", (tid,)
            ):
                files = [
                    dict(zip(FILE_FIELDS.split(", "), row))
                    for row in db.execute(
                        f"SELECT {FILE_FIELDS} FROM task_archive_files WHERE task_id=? AND phase=?", (tid, phase)
                    )
                ]
                if phase not in PHASES or staged not in (0, 1) or len(files) != staged:
                    raise ValueError("INVALID_LEGACY_PILOT_ARCHIVE")
                state = ("VERIFIED" if files[0]["file_id"] else "PENDING") if staged else "NOT_STAGED"
                archive[phase] = {"state": state, "local_ref": ref, "files": files, "error": error}
            task["legacy_revision"] = task.pop("revision")
            task["_pilot_archive"] = archive
            records.append(LegacyTask(key, fingerprint, task))
    check_bytes()
    return records


def restore_task(record, state: CorePilotState, files: ServiceFileArchive, allowed_shops):
    """Restore one explicitly enrolled task. Existing mismatched state is preserved."""
    task = record.task
    scope = task["brand_id"], task["application_id"]
    expected = allowed_shops.get((*scope, task["shop_id"]))
    if expected != (task["tool"], task["brand"]) or scope not in state.clients:
        raise ValueError("LEGACY_PILOT_SCOPE_NOT_ENROLLED")
    for archive in task["_pilot_archive"].values():
        if not archive["files"]:
            continue
        item = archive["files"][0]
        if item["file_id"] and files.recover(task, item) != item["file_id"]:
            raise FileArchiveError("LEGACY_CORE_RECEIPT_NOT_CONFIRMED")
    payload = state._payload(task)
    tid = task["task_id"]
    doc = state._call(
        state.clients[scope].create, tid, task["employee_id"], record.key,
        record.request_sha256, payload, projection(task),
    )
    if doc["task_id"] != tid or doc["payload"] != payload:
        raise HTTPException(409, "LEGACY_PILOT_IMPORT_CONFLICT")
    return state._task(doc, scope, tid)


def main():
    parser = ArgumentParser(description="Read-only inventory of a stopped P4 SQLite snapshot")
    parser.add_argument("snapshot")
    parser.add_argument("--sha256", required=True)
    args = parser.parse_args()
    records = read_snapshot(args.snapshot, args.sha256)
    scopes = Counter((row.task["brand_id"], row.task["application_id"]) for row in records)
    archive = Counter(item["state"] for row in records for item in row.task["_pilot_archive"].values())
    print(json.dumps({
        "snapshot_sha256": args.sha256,
        "tasks": len(records),
        "scopes": [{"brand_id": brand, "application_id": app, "count": total}
                   for (brand, app), total in sorted(scopes.items())],
        "archive_phases": dict(sorted(archive.items())),
    }))


if __name__ == "__main__":
    main()
