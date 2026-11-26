"""Local employee transport for a task-scoped Biore evidence package."""
from hashlib import sha256
from io import BytesIO
import json
from zipfile import BadZipFile, ZipFile
from zlib import error as CompressionError

from .archive_sources import checked_id, read_saved_result
from .core_files import FileArchiveError
from .file_archive import ArchiveFile, MAX_FILE_BYTES, MAX_PHASE_BYTES, TaskFileArchive
from .platform import digest


HANDOFF_PATH = "/api/p4/v1/tasks/{task_id}/biore-archive-handoff"
PLAN_RECORD_FIELDS = frozenset(("id", "created_at", "plan_sha256", "engine_version", "boundary"))


def read_entry(package, name, limit):
    entry = package.getinfo(name)
    if entry.is_dir() or not 0 <= entry.file_size <= limit:
        raise FileArchiveError("FILE_SIZE_LIMIT")
    with package.open(entry) as source:
        content = source.read(limit + 1)
    if len(content) != entry.file_size or len(content) > limit:
        raise FileArchiveError("ARCHIVE_PACKAGE_INVALID")
    return content


def unpack_package(task, run, content, *, verify_report=False):
    with ZipFile(BytesIO(content)) as package:
        names = package.namelist()
        if "journal.json" in names or len(set(names)) != len(names):
            raise FileArchiveError("ARCHIVE_PACKAGE_INVALID")
        bundled_run = json.loads(read_entry(package, "run.json", MAX_FILE_BYTES))
        plan = json.loads(read_entry(package, "plan.json", MAX_FILE_BYTES))
        metadata = json.loads(read_entry(package, "artifacts.json", MAX_FILE_BYTES))
        if (any(bundled_run.get(k) != run[k] for k in ("id", "plan_id", "plan_sha256", "status"))
                or bundled_run["finalization"]["stage"] != "complete"
                or bundled_run["report"]["conclusion"] != run["report"]["conclusion"]
                or (verify_report and bundled_run["report"] != run["report"])
                or plan["id"] != run["plan_id"] or plan["plan_sha256"] != run["plan_sha256"]):
            raise FileArchiveError("ARCHIVE_RESULT_BINDING_MISMATCH")
        if digest({k: v for k, v in plan.items() if k not in PLAN_RECORD_FIELDS}) != task["standard_sha256"]:
            raise FileArchiveError("ARCHIVE_STANDARD_MISMATCH")
        sources = {item["id"]: item for item in metadata}
        if len(sources) != len(metadata):
            raise FileArchiveError("ARCHIVE_DUPLICATE_FILE_ROLE")
        files = []
        remaining = MAX_PHASE_BYTES
        for artifact_id in dict.fromkeys(plan["artifact_ids"]):
            item = sources[checked_id(artifact_id)]
            original = read_entry(package, "objects/" + artifact_id, min(MAX_FILE_BYTES, remaining))
            if item["size"] != len(original) or sha256(original).hexdigest() != artifact_id:
                raise FileArchiveError("ARCHIVE_SOURCE_CHANGED")
            name, mime = item["name"], item["media_type"]
            if (not isinstance(name, str) or not 1 <= len(name) <= 255
                    or any(c in name for c in ("/", "\\", "\n", "\r", "\0"))
                    or not isinstance(mime, str) or not 1 <= len(mime) <= 128
                    or any(c in mime for c in ("\n", "\r", "\0"))):
                raise FileArchiveError("ARCHIVE_FILE_METADATA_INVALID")
            files.append(ArchiveFile(artifact_id, "frozen_plan_source", name, mime, original))
            remaining -= len(original)
    run_id = checked_id(run["id"])
    output = ArchiveFile(run_id, "audit_package", f"biore-evidence-{run_id}.zip", "application/zip", content)
    return files, output


def receive_biore_package(store, task, content):
    try:
        run = read_saved_result(store, task)["details"]["run"]
        if run["finalization"]["stage"] != "complete":
            raise FileArchiveError("ARCHIVE_LOCAL_RUN_NOT_FINAL")
        inputs, output = unpack_package(task, run, content)
    except FileArchiveError:
        raise
    except (BadZipFile, CompressionError, KeyError, TypeError, ValueError,
            OSError, RuntimeError, AttributeError) as error:
        raise FileArchiveError("ARCHIVE_PACKAGE_INVALID") from error
    return TaskFileArchive(store).stage_biore_handoff(task, run["plan_id"], run["id"], inputs, output)


def submit_biore_package(store, task, client, export):
    tid = task["task_id"]
    query = """SELECT result_sha256, package_sha256, content
               FROM biore_handoff_packages WHERE task_id=?"""
    with store.lock:
        row = store.db.execute(query, (tid,)).fetchone()
    if row is None:
        content = export()
        with store.lock, store.db as db:
            db.execute(
                """INSERT OR IGNORE INTO biore_handoff_packages
                   (task_id, result_sha256, package_sha256, content) VALUES (?, ?, ?, ?)""",
                (tid, task["result_sha256"], sha256(content).hexdigest(), content),
            )
            row = db.execute(query, (tid,)).fetchone()
    result_sha256, package_sha256, content = row
    if result_sha256 != task["result_sha256"]:
        raise FileArchiveError("ARCHIVE_RESULT_BINDING_MISMATCH")
    if content is None:
        response = client.get(f"/api/p4/v1/tasks/{tid}")
        response.raise_for_status()
        archive = response.json()["file_archive"]
    else:
        response = client.put(
            HANDOFF_PATH.format(task_id=tid), content=content,
            headers={"Content-Type": "application/zip", "X-P4-Archive-Sha256": package_sha256,
                     "X-P4-Execution-Id": task["execution_id"]},
        )
        response.raise_for_status()
        archive = response.json()
    output = archive["output"]["files"]
    if (archive["inputs"]["state"] not in ("PENDING", "VERIFIED") or not archive["inputs"]["files"]
            or archive["output"]["state"] not in ("PENDING", "VERIFIED")
            or len(output) != 1 or output[0]["sha256"] != package_sha256):
        raise FileArchiveError("ARCHIVE_HANDOFF_UNCONFIRMED")
    with store.lock, store.db as db:
        db.execute("UPDATE biore_handoff_packages SET content=NULL WHERE task_id=? AND package_sha256=?",
                   (tid, package_sha256))
    return archive
