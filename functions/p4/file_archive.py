"""Local synthetic task archive ledger. Task revisions belong to the Agent."""
from dataclasses import dataclass
from hashlib import sha256
from uuid import uuid4

import httpx

from .core_files import FileArchiveError


PHASES = ("inputs", "output")
MAX_FILE_BYTES = 10 * 1024**2
MAX_PHASE_BYTES = 50 * 1024**2
AF_HCO_SOURCE_FILE_BYTES = 20 * 1024**2
AF_HCO_SOURCE_EXPANDED_BYTES = 128 * 1024**2


def original_file_limit(scope):
    if (scope.get("application_id") == "p4-anf-hco-review"
            and scope.get("brand_id") in (
                "e4df136a99874a164cf5910e8f8921c9", "ac21743329a6a4f80f7be4438c19c5ef")
            and scope.get("module_id", "P4") == "P4"):
        return AF_HCO_SOURCE_FILE_BYTES
    return MAX_FILE_BYTES

SCHEMA = """
CREATE TABLE IF NOT EXISTS task_file_archive (
    task_id TEXT NOT NULL, phase TEXT NOT NULL, local_ref TEXT,
    staged INTEGER NOT NULL DEFAULT 0, error TEXT,
    PRIMARY KEY (task_id, phase)
);
CREATE TABLE IF NOT EXISTS task_archive_files (
    task_id TEXT NOT NULL, phase TEXT NOT NULL, object_id TEXT NOT NULL,
    name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL,
    sha256 TEXT NOT NULL, operation_id TEXT NOT NULL, upload_key TEXT NOT NULL,
    content BLOB, file_id TEXT, role TEXT NOT NULL DEFAULT 'evidence',
    PRIMARY KEY (task_id, phase, object_id)
);
CREATE TABLE IF NOT EXISTS biore_handoff_packages (
    task_id TEXT PRIMARY KEY, result_sha256 TEXT NOT NULL,
    package_sha256 TEXT NOT NULL, content BLOB
);
CREATE TABLE IF NOT EXISTS biore_archive_jobs (
    task_id TEXT PRIMARY KEY,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at REAL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS biore_archive_jobs_due ON biore_archive_jobs(next_attempt_at, task_id);
"""
FILE_FIELDS = "object_id, role, name, mime, size, sha256, operation_id, file_id"


def initialize_archive(db):
    db.executescript(SCHEMA)
    db.execute("BEGIN IMMEDIATE")
    with db:
        columns = {row[1] for row in db.execute("PRAGMA table_info(task_archive_files)")}
        if "role" not in columns:
            db.execute("ALTER TABLE task_archive_files ADD COLUMN role TEXT NOT NULL DEFAULT 'evidence'")
            db.execute("UPDATE task_archive_files SET role=CASE phase WHEN 'inputs' THEN 'frozen_plan_source' ELSE 'audit_package' END")


@dataclass(frozen=True)
class ArchiveFile:
    object_id: str
    role: str
    name: str
    mime: str
    content: bytes


def archive_metadata(item):
    return item.role, item.name, item.mime, len(item.content), sha256(item.content).hexdigest()


def error_code(error):
    if isinstance(error, FileArchiveError):
        return str(error)
    if isinstance(error, httpx.HTTPStatusError):
        return f"FILE_HTTP_{error.response.status_code}"
    if isinstance(error, httpx.TransportError):
        return "FILE_REQUEST_UNCONFIRMED"
    return "FILE_RESPONSE_INVALID"


class TaskFileArchive:
    def __init__(self, store):
        self.store = store

    def begin(self, task_id, plan_id=None):
        with self.store.lock, self.store.db as db:
            self._begin(db, task_id, plan_id)

    def _begin(self, db, task_id, plan_id):
        db.executemany(
            "INSERT OR IGNORE INTO task_file_archive (task_id, phase, local_ref) VALUES (?, ?, ?)",
            [(task_id, "inputs", plan_id), (task_id, "output", None)],
        )
        if plan_id is None:
            return
        db.execute("UPDATE task_file_archive SET local_ref=? WHERE task_id=? AND phase='inputs' AND local_ref IS NULL",
                   (plan_id, task_id))
        actual = db.execute(
            "SELECT local_ref FROM task_file_archive WHERE task_id=? AND phase='inputs'", (task_id,),
        ).fetchone()[0]
        if actual != plan_id:
            raise FileArchiveError("ARCHIVE_PLAN_BINDING_MISMATCH")

    def record_error(self, task_id, phase, error):
        with self.store.lock, self.store.db as db:
            db.execute("UPDATE task_file_archive SET error=? WHERE task_id=? AND phase=?",
                       (error_code(error), task_id, phase))

    def stage(self, task_id, phase, local_ref, files, *, seal=True, allow_empty=False):
        with self.store.lock, self.store.db as db:
            self._stage(db, task_id, phase, local_ref, files, seal=seal, allow_empty=allow_empty)

    def stage_biore_handoff(self, task, plan_id, run_id, inputs, output):
        task_id = task["task_id"]
        with self.store.lock, self.store.db as db:
            db.execute("BEGIN IMMEDIATE")
            current = self.store.get(task_id)
            if current["revision"] != task["revision"]:
                raise FileArchiveError("ARCHIVE_TASK_CHANGED")
            self._begin(db, task_id, plan_id)
            self._stage(db, task_id, "inputs", plan_id, inputs, exact=True)
            self._stage(db, task_id, "output", run_id, [output], exact=True)
            db.execute(
                """INSERT OR IGNORE INTO biore_archive_jobs (task_id)
                   SELECT ? WHERE EXISTS (
                       SELECT 1 FROM task_archive_files WHERE task_id=? AND file_id IS NULL
                   )""", (task_id, task_id),
            )
        return self.snapshot(task_id)

    def record_core_file(self, db, task_id, phase, local_ref, item, file_id):
        """Record a verified Core receipt without persisting the file bytes."""
        self._begin(db, task_id, None)
        values = (
            item["object_id"], item["role"], item["name"], item["mime"], item["size"],
            item["sha256"], item["operation_id"], file_id,
        )
        existing = db.execute(
            f"SELECT {FILE_FIELDS} FROM task_archive_files WHERE task_id=? AND phase=?",
            (task_id, phase),
        ).fetchall()
        if existing:
            if existing != [values]:
                raise FileArchiveError("FILE_RECEIPT_MISMATCH")
            return
        db.execute(
            """INSERT INTO task_archive_files
               (task_id, phase, object_id, role, name, mime, size, sha256, operation_id, upload_key, file_id)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (task_id, phase, *values[:-1], item["operation_id"], file_id),
        )
        db.execute(
            "UPDATE task_file_archive SET local_ref=?, staged=1, error=NULL WHERE task_id=? AND phase=?",
            (local_ref, task_id, phase),
        )

    def _stage(self, db, task_id, phase, local_ref, files, *, seal=True, allow_empty=False, exact=False):
        object_ids = {item.object_id for item in files}
        if len(object_ids) != len(files):
            raise FileArchiveError("ARCHIVE_DUPLICATE_FILE_ROLE")
        limit = original_file_limit(self.store.get(task_id)) if phase == "inputs" else MAX_FILE_BYTES
        if any(len(item.content) > limit for item in files):
            raise FileArchiveError("FILE_SIZE_LIMIT")
        updated = db.execute(
            """UPDATE task_file_archive SET staged=?, local_ref=?, error=NULL
               WHERE task_id=? AND phase=? AND staged=0 AND (local_ref IS NULL OR local_ref=?)""",
            (int(seal), local_ref, task_id, phase, local_ref),
        )
        if not updated.rowcount:
            existing = db.execute(
                "SELECT staged, local_ref FROM task_file_archive WHERE task_id=? AND phase=?",
                (task_id, phase),
            ).fetchone()
            if existing != (1, local_ref):
                raise FileArchiveError("ARCHIVE_ALREADY_STAGED_OR_WRONG_SCOPE")
            if not exact:
                return
        saved = {
            row[0]: row[1:] for row in db.execute(
                """SELECT object_id, role, name, mime, size, sha256 FROM task_archive_files
                   WHERE task_id=? AND phase=?""", (task_id, phase),
            )
        }
        if exact and (saved.keys() - object_ids or not updated.rowcount and len(saved) != len(files)):
            raise FileArchiveError("STAGED_FILE_CHANGED")
        for item in files:
            metadata = archive_metadata(item)
            if item.object_id in saved:
                if saved[item.object_id] != metadata:
                    raise FileArchiveError("STAGED_FILE_CHANGED")
                continue
            db.execute(
                """INSERT INTO task_archive_files
                   (task_id, phase, object_id, role, name, mime, size, sha256, operation_id, upload_key, content)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (task_id, phase, item.object_id, *metadata, str(uuid4()), uuid4().hex, item.content),
            )
        count, size = db.execute(
            "SELECT count(*), coalesce(sum(size), 0) FROM task_archive_files WHERE task_id=? AND phase=?",
            (task_id, phase),
        ).fetchone()
        if not count and not allow_empty:
            raise FileArchiveError("ARCHIVE_REQUIRED_FILES_MISSING")
        if size > MAX_PHASE_BYTES:
            raise FileArchiveError("FILE_PHASE_SIZE_LIMIT")

    def snapshot(self, task_id):
        with self.store.lock:
            db = self.store.db
            phases = db.execute(
                "SELECT phase, local_ref, staged, error FROM task_file_archive WHERE task_id=?", (task_id,),
            ).fetchall()
            if not phases:
                return None
            result = {}
            for phase, local_ref, staged, error in phases:
                files = db.execute(
                    f"SELECT {FILE_FIELDS} FROM task_archive_files WHERE task_id=? AND phase=? ORDER BY object_id",
                    (task_id, phase),
                )
                items = [dict(zip(FILE_FIELDS.split(", "), row)) for row in files]
                status = "NOT_STAGED"
                if staged:
                    status = "VERIFIED" if all(item["file_id"] for item in items) else "PENDING"
                if status == "VERIFIED":
                    error = None
                result[phase] = {"state": status, "local_ref": local_ref, "error": error, "files": items}
            return {"state": "VERIFIED" if all(result.get(phase, {}).get("state") == "VERIFIED" for phase in PHASES) else "PENDING",
                    **result}

    def transfer(self, task, files):
        task_id = task["task_id"]
        snapshot = self.snapshot(task_id)
        if snapshot is None:
            raise FileArchiveError("ARCHIVE_NOT_CONFIGURED_FOR_TASK")
        for phase in PHASES:
            if snapshot[phase]["state"] != "PENDING":
                continue
            for item in snapshot[phase]["files"]:
                if item["file_id"]:
                    continue
                where = (task_id, phase, item["object_id"])
                with self.store.lock:
                    key, content = self.store.db.execute(
                        "SELECT upload_key, content FROM task_archive_files WHERE task_id=? AND phase=? AND object_id=?",
                        where,
                    ).fetchone()
                if content is None:  # Already verified by another local process.
                    continue
                try:
                    file_id = files.archive(task, {**item, "upload_key": key}, content)
                except (FileArchiveError, httpx.HTTPError, ValueError, KeyError, TypeError) as error:
                    self.record_error(task_id, phase, error)
                    break
                with self.store.lock, self.store.db as db:
                    db.execute(
                        """UPDATE task_archive_files SET file_id=?, content=NULL
                           WHERE task_id=? AND phase=? AND object_id=? AND file_id IS NULL""",
                        (file_id, *where),
                    )
        return self.snapshot(task_id)
