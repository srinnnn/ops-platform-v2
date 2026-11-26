"""Run authorized pilot assignments on the employee's paired device."""

from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import io
import json
import logging
import os
from pathlib import Path
from time import sleep
from urllib.parse import urlsplit
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

import httpx

from .anf_archive import AnfArchive
from .core_files import read_bytes
from .file_archive import MAX_FILE_BYTES
from .platform import digest
from .web_authority import https_origin
from .web_device_worker import ExecutionReconciliationRequired, Worker, persist, portable_stop_context
from .web_employee import _id, _json

LOG = logging.getLogger(__name__)


def run_anf_assignment(remote, local, assignment, *, verify_lease, journal, portable=False, wait=sleep):
    tid, eid = _id(assignment["task_id"]), _id(assignment["execution_id"])
    path = f"/api/p4/v1/tasks/{tid}"
    headers = {
        "X-P4-Execution-Id": eid,
        "X-P4-Lease-Id": _id(assignment["lease_id"]),
        "X-P4-Fencing-Token": str(assignment["fencing_token"]),
    }
    verify_lease()
    task = _json(remote.get(path + "/input", headers=headers))
    if (
        assignment["payload_ref"] != tid
        or task["task_id"] != tid
        or task["execution_id"] != eid
        or task["tool"] != "anf"
        or task["brand"] not in ("ANF", "HCO")
        or any(assignment[k] != task[k] for k in ("brand_id", "application_id"))
        or assignment.get("execution_target") != "EMPLOYEE_AGENT"
    ):
        raise ValueError("ANF_TASK_BINDING_MISMATCH")
    proof_context = None
    if portable:
        proof_context = portable_stop_context(remote, assignment, task)
        capability = local.get("/api/p4-stop-receipts/capabilities")
        if not capability.is_success:
            raise ExecutionReconciliationRequired("ANF_STOP_PROOF_CAPABILITY_UNAVAILABLE")
        scopes = _json(capability).get("scopes")
        exact_scope = {"brand_id": task["brand_id"], "store_id": task["shop_id"]}
        if not isinstance(scopes, list) or exact_scope not in scopes:
            raise ExecutionReconciliationRequired("ANF_STOP_PROOF_CAPABILITY_UNAVAILABLE")

    def progress(status):
        if task.get("result_receipt") or task.get("progress_status") == status:
            return
        form = {"revision": task.get("progress_revision", 0) + 1, "status": status}
        if _json(remote.post(path + "/progress", headers=headers, json=form)) != form:
            raise ValueError("PROGRESS_RECEIPT_MISMATCH")
        task.update(progress_revision=form["revision"], progress_status=status)

    saved = json.loads(journal.read_bytes()) if journal.is_file() else {"execution_id": eid}
    if saved["execution_id"] != eid:
        raise ValueError("ANF_EXECUTION_RECONCILIATION_REQUIRED")
    params = dict(task["parameters"])
    workbook = params.pop("workbook_id", None) or saved.get("workbook_id")
    if not workbook:
        item = task["file_archive"]["inputs"]["files"][0]
        with remote.stream("GET", path + "/input/content", headers=headers) as res:
            content = read_bytes(res, MAX_FILE_BYTES)
        if hashlib.sha256(content).hexdigest() != task["standard_sha256"]:
            raise ValueError("ANF_INPUT_CHANGED")
        verify_lease()
        imported = _json(local.post("/api/workbooks", files={"file": (item["name"], content)}))
        if imported["sha256"] != task["standard_sha256"]:
            raise ValueError("ANF_LOCAL_INPUT_CHANGED")
        workbook = saved["workbook_id"] = _id(imported["workbook_id"])
        persist(journal, saved)
    standard = _json(local.get("/api/p4-standards/" + _id(workbook)))
    if standard.get("standard_sha256") != task["standard_sha256"]:
        raise ValueError("ANF_LOCAL_INPUT_CHANGED")
    plan = {**params, "workbook_id": workbook, "brand": task["brand"]}
    if not saved.get("review_id"):
        if saved.get("start_attempted"):
            # A lost start response cannot safely create a second review.
            progress("UNKNOWN")
            raise ValueError("ANF_START_RECONCILIATION_REQUIRED")
        verify_lease()
        progress("RUNNING")
        saved["start_attempted"] = True
        persist(journal, saved)
        start_body = {**plan, "p4_execution": proof_context} if proof_context is not None else plan
        review = _json(local.post("/api/reviews", json=start_body))
        saved["review_id"] = _id(review["review_id"])
        persist(journal, saved)
    rid = saved["review_id"]
    while True:
        verify_lease()
        review = _json(local.get("/api/reviews/" + rid))
        if review["state"] not in {"RUNNING", "PREPARED", "PENDING", "QUEUED"}:
            break
        wait(2)
    settings = {
        "local_standard_id": workbook,
        "archive_scope": {k: task[k] for k in ("brand", "brand_id", "application_id", "shop_id")},
        "request": plan,
    }
    archive = AnfArchive(None, local, None, settings)
    _, files = archive.outputs(task, review)
    # Stable ZIP metadata makes an interrupted archive retry byte-identical.
    output = io.BytesIO()
    with ZipFile(output, "w") as bundle:
        for file in sorted(files, key=lambda f: f.object_id):
            info = ZipInfo(_id(file.object_id) + ".json")
            info.compress_type = ZIP_DEFLATED
            bundle.writestr(info, file.content)
    data = output.getvalue()
    if len(data) > MAX_FILE_BYTES:
        raise ValueError("ANF_OUTPUT_EXCEEDS_CORE_LIMIT")
    sha = hashlib.sha256(data).hexdigest()
    summary = {
        k: review.get(k)
        for k in ("review_id", "brand", "request", "file_sha256", "state", "log_failed", "archive_status")
    }
    summary.update(
        errors=bool(review.get("errors")),
        product_check={"status": review["product_check"]["status"]},
        conflict_check={"status": review["conflict_check"]["status"]},
    )
    details = {"review": summary, "output_sha256": sha, "output_size": len(data)}
    verify_lease()
    receipt = _json(
        remote.post(path + "/results", headers=headers, json={"result_id": rid, "details": details})
    )
    if (
        receipt.get("task_id"),
        receipt.get("execution_id"),
        receipt.get("result_id"),
        receipt.get("result_sha256"),
    ) != (tid, eid, rid, digest(details)):
        raise ValueError("RESULT_RECEIPT_MISMATCH")
    verify_lease()
    uploaded = _json(
        remote.put(
            path + "/archive/output",
            content=data,
            headers={
                **headers,
                "X-P4-Filename": "review.zip",
                "X-P4-SHA256": sha,
                "Content-Type": "application/zip",
            },
        )
    )
    if uploaded["state"] != "VERIFIED" or uploaded["output"]["files"][0]["sha256"] != sha:
        raise ValueError("ANF_OUTPUT_RECEIPT_UNCONFIRMED")
    return receipt


def loopback_tool_origin(value):
    parsed = urlsplit(value)
    if (
        parsed.scheme != "http"
        or parsed.hostname not in {"127.0.0.1", "::1"}
        or parsed.port is None
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path not in ("", "/")
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError("LOOPBACK_TOOL_REQUIRED")
    return value.rstrip("/")


def serve_pilot_device(root, local_origin, stop, *, config=None, task_id=None, expires_at=None):
    env = os.environ if config is None else config
    origin = https_origin(env["P4_DEVICE_ORIGIN"])
    brand, app = env["P4_DEVICE_BRAND_ID"], env["P4_DEVICE_APPLICATION_ID"]
    tool = {"p4-anf-hco-review": "anf", "p4-bape-price-verification": "bape"}[app]
    rid, gen = _id(env["P4_RESOURCE_ID"]), int(env["P4_RESOURCE_GENERATION"])
    local_origin = loopback_tool_origin(local_origin)
    if task_id is not None:
        _id(task_id)
    if (task_id is None) != (expires_at is None):
        raise ValueError("PORTABLE_TASK_SCOPE_REQUIRED")

    def seconds_left():
        return (expires_at - datetime.now(timezone.utc)).total_seconds() if expires_at else float("inf")

    bearer = env["P4_DEVICE_BEARER"]
    token = env["P4_LOCAL_TOOL_BEARER"]
    if not bearer or not token:
        raise ValueError("DEVICE_CONFIG_REQUIRED")
    root = Path(root) / digest([brand, app, rid, gen])
    root.mkdir(parents=True, exist_ok=True)
    with (
        httpx.Client(
            base_url=origin + "/api/core/v1/automation/",
            headers={"Authorization": "Bearer " + bearer},
            trust_env=False,
            timeout=10,
        ) as core,
        httpx.Client(
            base_url=origin,
            headers={
                "Authorization": "Bearer " + bearer,
                "X-P4-Resource-Id": rid,
                "X-P4-Resource-Generation": str(gen),
            },
            trust_env=False,
            timeout=30,
        ) as remote,
        httpx.Client(
            base_url=local_origin, headers={"Authorization": "Bearer " + token}, trust_env=False, timeout=30
        ) as local,
    ):

        def run(remote, local, a, *, verify_lease):
            check_lease = verify_lease

            def verify_lease():
                if stop.is_set() or seconds_left() <= 0:
                    raise RuntimeError("PILOT_DEVICE_STOPPING")
                check_lease()

            if tool == "anf":
                return run_anf_assignment(
                    remote,
                    local,
                    a,
                    verify_lease=verify_lease,
                    journal=root / ("review-" + _id(a["execution_id"]) + ".json"),
                    portable=task_id is not None,
                )
            from .bape_employee import run_bape_assignment

            return run_bape_assignment(remote, local, a, verify_lease=verify_lease, portable=task_id is not None)

        worker = Worker(
            core,
            remote,
            local,
            rid,
            gen,
            root / "assignment.json",
            scope=(brand, app),
            task_id=task_id,
            runner=run,
            online=lambda local: local.get(
                "/api/daily-capabilities" if tool == "anf" else "/api/v1/brands/BAPE/prices/status"
            ).is_success,
        )
        while not stop.is_set() and seconds_left() > 0:
            try:
                finished = worker.step()
                if task_id is not None and finished:
                    return
            except ExecutionReconciliationRequired:
                if task_id is not None:
                    LOG.warning("P4 task requires reconciliation. Local execution has stopped.")
                    return
                LOG.warning("Pilot task deferred (ExecutionReconciliationRequired)")
            except httpx.HTTPStatusError as exc:
                if task_id is not None and exc.response.status_code in {401, 403, 410}:
                    LOG.warning("P4 task authorization is unavailable. Local execution has stopped.")
                    return
                LOG.warning("Pilot task deferred (%s)", type(exc).__name__)
            except (OSError, httpx.HTTPError, ValueError, RuntimeError, KeyError) as exc:
                LOG.warning("Pilot task deferred (%s)", type(exc).__name__)
            stop.wait(max(0, min(5, seconds_left())))


def main():
    import argparse
    import signal
    import threading

    parser = argparse.ArgumentParser(description="Serve a Core-leased P4 review on this employee device")
    parser.add_argument("--root", type=Path, required=True, help="Device-owned durable journal directory")
    parser.add_argument(
        "--local-origin", required=True, help="Loopback origin of the installed review tool"
    )
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO)
    stop = threading.Event()

    def request_stop(*_):
        stop.set()

    signal.signal(signal.SIGINT, request_stop)
    signal.signal(signal.SIGTERM, request_stop)
    serve_pilot_device(args.root, args.local_origin, stop)


if __name__ == "__main__":
    main()
