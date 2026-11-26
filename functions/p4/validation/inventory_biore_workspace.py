"""Inventory the legacy Bioré web workspace before a storage cutover."""

from argparse import ArgumentParser
from collections import Counter
from contextlib import contextmanager
import json
from pathlib import Path
import sqlite3


BRAND = "f394db42f21dc0b14546113c6bad3224"
APP = "p4-biore-review"
WEB_TABLES = {"web_uploads", "web_manifests", "web_results"}


@contextmanager
def open_workspace(path: Path):
    uri = path.resolve(strict=True).as_uri() + "?mode=ro"
    db = sqlite3.connect(uri, uri=True)
    try:
        db.execute("PRAGMA query_only = ON")
        db.execute("BEGIN")
        yield db
    finally:
        db.close()


def web_schema_initialized(db):
    tables = {name for name, in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
    web_tables = tables & WEB_TABLES
    if web_tables and web_tables != WEB_TABLES:
        raise ValueError("INCOMPLETE_LEGACY_WEB_SCHEMA")
    return bool(web_tables)


def biore_tasks(db, web_initialized):
    for task_id, owner, key, request_hash, raw in db.execute(
        "SELECT id, owner, key, request_hash, body FROM tasks"
    ):
        task = json.loads(raw)
        if (
            task.get("tool") != "biore"
            or task.get("brand_id") != BRAND
            or task.get("application_id") != APP
            or not (task.get("workspace_storage") == "core" or task.get("input_manifest_ref"))
        ):
            continue
        if not web_initialized:
            raise ValueError("MISSING_LEGACY_WEB_SCHEMA")
        if task.get("task_id") != task_id or task.get("employee_id") != owner:
            raise ValueError("LEGACY_TASK_OWNER_OR_ID_MISMATCH")
        yield key, request_hash, task


def inventory(path: Path) -> dict:
    counts = Counter()
    states = Counter()
    with open_workspace(path) as db:
        web_initialized = web_schema_initialized(db)
        for _, _, task in biore_tasks(db, web_initialized):
            task_id, owner = task["task_id"], task["employee_id"]
            counts["tasks"] += 1
            states[task["state"]] += 1
            if task.get("workspace_storage") == "core":
                counts["core_file_mode_tasks"] += 1
            else:
                counts["legacy_file_mode_tasks"] += 1
            manifest = task.get("input_manifest_ref")
            if manifest:
                matched = db.execute(
                    "SELECT 1 FROM web_manifests WHERE id=? AND owner=?", (manifest, owner)
                ).fetchone()
                if not matched:
                    counts["missing_manifests"] += 1

            archived, staged, pending = db.execute(
                """SELECT COUNT(file_id), COUNT(content),
                   COUNT(CASE WHEN file_id IS NULL THEN 1 END)
                   FROM task_archive_files WHERE task_id=?""",
                (task_id,),
            ).fetchone()
            counts["archive_file_receipts"] += archived
            counts["staged_file_payloads"] += staged
            counts["pending_archive_files"] += pending
            counts["stored_results"] += db.execute(
                "SELECT COUNT(*) FROM web_results WHERE task_id=?", (task_id,)
            ).fetchone()[0]
        if web_initialized:
            counts["legacy_upload_payloads"] = db.execute("SELECT COUNT(*) FROM web_uploads").fetchone()[0]
    keys = (
        "tasks", "core_file_mode_tasks", "legacy_file_mode_tasks", "missing_manifests",
        "archive_file_receipts", "staged_file_payloads", "pending_archive_files",
        "stored_results", "legacy_upload_payloads",
    )
    return {
        **{key: counts[key] for key in keys},
        "web_workspace_initialized": web_initialized,
        "task_states": dict(states),
    }


def main() -> None:
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path, help="Path to the legacy SQLite workspace")
    args = parser.parse_args()
    try:
        result = inventory(args.database)
    except (OSError, sqlite3.Error, ValueError, KeyError, TypeError, AttributeError):
        parser.exit(1, "Cannot inventory the legacy Bioré workspace. Check the source schema and integrity.\n")
    print(json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    main()
