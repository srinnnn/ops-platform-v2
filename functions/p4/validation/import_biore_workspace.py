"""Validate a stopped Bioré workspace snapshot and optionally import Core-backed tasks."""

from argparse import ArgumentParser
import json
from pathlib import Path
import re
import sqlite3

from fastapi import HTTPException
import httpx

from p4.core_files import FileArchiveError, ServiceFileReceipt, file_path, file_scope
from p4.core_service_files import configured_service_transport
from p4.file_archive import FILE_FIELDS, PHASES
from p4.platform import digest
from p4.validation.inventory_biore_workspace import biore_tasks, open_workspace, web_schema_initialized
from p4.web_workspace import CoreWorkspace, configured_workspace, workspace_summary


def task_payload(db, task):
    if task.get("workspace_storage") != "core":
        raise ValueError("LEGACY_FILES_REQUIRE_ARCHIVE_TRANSFER")
    task = {key: value for key, value in task.items() if key != "revision"}
    task_id, employee = task["task_id"], task["employee_id"]
    payload = {"task": task}
    source_ref = f"task:{task_id}"
    manifest_ref = task.get("input_manifest_ref")
    if manifest_ref:
        manifest = db.execute(
            "SELECT id,standard,plan FROM web_manifests WHERE owner=? AND upload_id=? AND id=?",
            (employee, source_ref, manifest_ref),
        ).fetchone()
        if not manifest:
            raise ValueError("LEGACY_FROZEN_PREVIEW_MISSING")
    else:
        manifest = db.execute(
            "SELECT id,standard,plan FROM web_manifests WHERE owner=? AND upload_id=? ORDER BY rowid DESC LIMIT 1",
            (employee, source_ref),
        ).fetchone()
    if manifest:
        reference, raw_standard, raw_plan = manifest
        standard, plan = json.loads(raw_standard), json.loads(raw_plan)
        if reference != digest([source_ref, standard["sha256"]]) or digest(plan) != standard["sha256"]:
            raise ValueError("LEGACY_PREVIEW_INTEGRITY_ERROR")
        payload["preview"] = {"input_manifest_ref": reference, "standard": standard, "plan": plan}

    result = db.execute("SELECT result_id,body,receipt FROM web_results WHERE task_id=?", (task_id,)).fetchone()
    if result:
        result_id, raw_body, raw_receipt = result
        body, receipt = json.loads(raw_body), json.loads(raw_receipt)
        if receipt != {
            "task_id": task_id, "result_id": result_id,
            "execution_id": task["execution_id"], "result_sha256": digest(body),
        } or receipt["result_sha256"] != task["result_sha256"]:
            raise ValueError("LEGACY_RESULT_INTEGRITY_ERROR")
        payload["result"] = {"body": body, "receipt": receipt}

    if any(db.execute(f"SELECT 1 FROM {table} WHERE task_id=?", (task_id,)).fetchone()
           for table in ("biore_handoff_packages", "biore_archive_jobs")):
        raise ValueError("LEGACY_ARCHIVE_JOB_REQUIRES_DRAIN")
    phases = db.execute(
        "SELECT phase,local_ref,staged FROM task_file_archive WHERE task_id=?", (task_id,)
    ).fetchall()
    archive = {}
    for phase, local_ref, staged in phases:
        if phase not in PHASES:
            raise ValueError("LEGACY_ARCHIVE_PHASE_INVALID")
        rows = db.execute(
            f"SELECT {FILE_FIELDS},content IS NOT NULL FROM task_archive_files WHERE task_id=? AND phase=?",
            (task_id, phase),
        ).fetchall()
        if not rows and not staged:
            continue
        if len(rows) != 1 or not staged or not rows[0][-2] or rows[0][-1]:
            raise ValueError("LEGACY_ARCHIVE_REQUIRES_TRANSFER")
        item = dict(zip(FILE_FIELDS.split(", "), rows[0][:-1]))
        file_path(item["file_id"])
        archive[phase] = {"state": "VERIFIED", "local_ref": local_ref, "error": None, "files": [item]}
    if archive:
        payload["archive"] = archive
    original = archive.get("inputs", {}).get("files", [{}])[0]
    if original.get("file_id") != task["source"].get("file_id"):
        raise ValueError("LEGACY_ORIGINAL_RECEIPT_MISMATCH")
    return payload


def records(db):
    for key, request_hash, task in biore_tasks(db, web_schema_initialized(db)):
        if not isinstance(key, str) or not 1 <= len(key) <= 160 or not re.fullmatch(r"[a-f0-9]{64}", request_hash):
            raise ValueError("LEGACY_TASK_IDEMPOTENCY_INVALID")
        payload = task_payload(db, task)
        yield {
            "task_id": task["task_id"], "employee_id": task["employee_id"],
            "idempotency_key": key, "request_sha256": request_hash,
            **CoreWorkspace.body(payload, workspace_summary(payload)),
        }


def verify_receipts(service, record):
    payload = record["payload"]
    for phase, part in payload.get("archive", {}).items():
        item = part["files"][0]
        receipt = service.receipt(file_scope(payload["task"]), item["operation_id"])
        expected = ServiceFileReceipt(
            item["operation_id"], item["file_id"], item["size"], item["sha256"],
            "original" if phase == "inputs" else "result", item["name"],
        )
        if receipt != expected:
            raise ValueError("LEGACY_CORE_RECEIPT_MISMATCH")


def verify_record(actual, expected):
    if any(actual.get(key) != value for key, value in expected.items()):
        raise ValueError("LEGACY_CORE_TASK_CONFLICT")


def transfer(path, *, workspace=None):
    with open_workspace(path) as db:
        count = sum(1 for _ in records(db))
        if workspace is None:
            return {"eligible": count, "imported": 0, "mode": "plan"}
        for record in records(db):
            verify_receipts(workspace.service, record)
            by_key = workspace.list(record["employee_id"], record["idempotency_key"], 0)
            if any(item["task_id"] != record["task_id"] for item in by_key["items"]):
                raise ValueError("LEGACY_CORE_IDEMPOTENCY_CONFLICT")
            try:
                existing = workspace.get(record["task_id"])
            except HTTPException as error:
                if error.status_code != 404 or error.detail != "TASK_NOT_FOUND":
                    raise
            else:
                verify_record(existing, record)
        for record in records(db):
            reply = workspace.request("POST", json=record)
            reply.raise_for_status()
            verify_record(workspace.read_envelope(reply.json(), record["task_id"]), record)
        return {"eligible": count, "verified_in_core": count, "mode": "apply"}


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path, help="Read-only copy of the stopped workspace")
    parser.add_argument("--apply", action="store_true", help="Write validated state to Core")
    parser.add_argument("--core-origin", help="Authorized Core HTTPS origin required with --apply")
    args = parser.parse_args()
    if args.apply != bool(args.core_origin):
        parser.error("--apply and --core-origin must be provided together")
    service = None
    workspace = None
    try:
        if args.apply:
            service = configured_service_transport({"mode": "biore_web", "biore_archive_core_origin": args.core_origin})
            workspace = configured_workspace(service)
        print(json.dumps(transfer(args.snapshot, workspace=workspace), sort_keys=True))
    except (OSError, sqlite3.Error, FileArchiveError, HTTPException, httpx.HTTPError, ValueError, KeyError, TypeError):
        parser.exit(1, "Workspace import stopped. Check the source tables, archive receipts and Core grants.\n")
    finally:
        if service is not None:
            service.close()


if __name__ == "__main__":
    main()
