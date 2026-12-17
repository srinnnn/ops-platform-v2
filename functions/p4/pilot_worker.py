"""Run authorized pilot assignments on the employee's paired device."""

from __future__ import annotations

from datetime import datetime, timezone
from contextlib import ExitStack
import hashlib
import io
import json
import logging
import os
import re
from pathlib import Path
from time import perf_counter, sleep
from urllib.parse import urlsplit
from uuid import uuid4
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

import httpx

from .core_files import APP as BIORE_APP, BRAND as BIORE_BRAND, read_bytes
from .file_archive import MAX_FILE_BYTES, original_file_limit
from .core_files import digest
from .core_files import https_origin
from .web_device_worker import ExecutionReconciliationRequired, Worker, persist, portable_stop_context, stop_execution_context
from .core_files import _id, _json

LOG = logging.getLogger(__name__)
AF_HCO_REVIEW_PROTOCOL = "AF_HCO_REVIEW_V1"
ANF_COLLECTION_PROTOCOL = "ANF_COLLECTION_V1"
NESPRESSO_APP = "p4-nespresso-price-review"
RITUALS_APP = "rituals-price-audit"
RITUALS_BRAND = "6fda585d42e1e842fcdc26a34888c3be"


class AapeWorker(Worker):
    def __init__(self, *args, config, **kwargs):
        super().__init__(*args, **kwargs)
        self.local = None  # Only a live, task-bound runtime may install a loopback client.
        self.config = config

    def record_stop_proof(self, pending, assignment):
        if self.local is None and not pending.get("stop_proof") and not pending.get("stop_proof_receipt"):
            from private_data import ensure_private_data_dir
            from .bape_stop_protocol import AapeCollectionReceiptState, configured_signer
            # The browser may already have closed and signed before the journal write.
            # Confirm this exact lease and output without starting another collector.
            current = self.read_back_result(assignment, pending["report"])
            if current != pending["verified_output"] or pending.get("stop_proof_missing"):
                raise ExecutionReconciliationRequired("AAPE_STOP_PROOF_UNCONFIRMED")
            try:
                context = current["stop_context"]
                root = Path(self.config["P4_AAPE_COLLECTOR_ROOT"]).absolute()
                ensure_private_data_dir(root, allow_create=False)
                signer = configured_signer(self.config["P4_AAPE_STOP_SIGNER_JSON"], context["store_id"],
                                           self.config["P4_LOCAL_TOOL_BEARER"])
                proof = AapeCollectionReceiptState.read_closed(root / "stop-receipts", signer, context,
                                                              current["dispatch_issued_at"])
            except (KeyError, OSError, RuntimeError, TypeError, ValueError, RecursionError):
                raise ExecutionReconciliationRequired("AAPE_STOP_PROOF_UNCONFIRMED") from None
            pending["stop_proof"] = proof
            persist(self.journal, pending)
        return super().record_stop_proof(pending, assignment)


class BrandCollectorWorker(Worker):
    """Read back Functions facts and immutable archive, never the old local verdict."""
    def __init__(self, *args, collector_control=None, **kwargs):
        self.collector_control = collector_control
        self.rituals_closed = None
        super().__init__(*args, **kwargs)
        runner = self.runner
        def run_once(remote, local, assignment, *, verify_lease):
            pending = json.loads(self.journal.read_text('utf-8'))
            if pending.get('brand_collector_started'):
                raise ExecutionReconciliationRequired('BRAND_CAPTURE_RECONCILIATION_REQUIRED')
            verify_lease()
            persist(self.journal, {**pending, 'brand_collector_started': True})
            report = runner(remote, local, assignment, verify_lease=verify_lease)
            if self.rituals_closed:
                report['rituals_closed'] = self.rituals_closed
            return report
        self.runner = run_once

    def save_rituals_shutdown(self, bridge):
        pending = json.loads(self.journal.read_text('utf-8'))
        if pending['assignment'] != bridge.assignment:
            raise ExecutionReconciliationRequired('RITUALS_ASSIGNMENT_CHANGED')
        self.rituals_closed = self.collector_control.rituals_shutdown(
            bridge.assignment, self.rid, self.gen, snapshot=bridge.snapshot())
        persist(self.journal, {**pending, 'rituals_closed': self.rituals_closed})

    def resume_rituals(self, pending, saved):
        from .rituals_device import RitualsDevice
        assignment = pending['assignment']
        self.check_task(assignment)
        try:
            self.rituals_closed = self.collector_control.rituals_shutdown(
                assignment, self.rid, self.gen, saved=saved)
        except (KeyError, TypeError, ValueError):
            raise ExecutionReconciliationRequired('RITUALS_SHUTDOWN_UNCONFIRMED') from None
        if 'report' in pending:
            return

        def check_lease():
            # Check the original lease without issuing a new claim.
            lease = dict(resource_id=self.rid, resource_generation=self.gen, lease_id=assignment['lease_id'],
                         fencing_token=assignment['fencing_token'], task_id=self.task_id,
                         brand_id=self.scope[0], application_id=self.scope[1])
            eid = _id(assignment['execution_id'])
            value = _json(self.core.post('executions/' + eid + '/lease-checks', json=lease))
            if any(value.get(k) != v for k, v in {**lease, 'execution_id': eid}.items()):
                raise ExecutionReconciliationRequired('RITUALS_READBACK_LEASE_MISMATCH')

        snapshot = self.rituals_closed['snapshot']
        if self.scope[1] == NESPRESSO_APP:
            from .nespresso_device import NespressoDevice
            bridge = NespressoDevice(self.remote, assignment, verify_lease=check_lease)
            check_lease()
            if snapshot == {"stage": "BEFORE_CAPTURE"}:
                # Only a signed, closed pre-upload attempt may restart collection.
                pending.pop('brand_collector_started')
                del pending['rituals_closed']
                self.rituals_closed = None
                persist(self.journal, pending)
                return
            bridge.resume_packet(snapshot, self.collector_control.crypt)
        elif self.scope[1] == BIORE_APP:
            from .biore_device import BioreDevice
            if snapshot == {'stage': 'BEFORE_CAPTURE'}:
                check_lease()
                del pending['brand_collector_started'], pending['rituals_closed']
                self.rituals_closed = None
                persist(self.journal, pending)
                return
            bridge = BioreDevice(self.remote, assignment, verify_lease=check_lease, crypt=self.collector_control.crypt)
            bridge.restore(snapshot)
        else:
            bridge = RitualsDevice(self.remote, assignment, verify_lease=check_lease)
            bridge.restore(snapshot)
        pending['report'] = {**bridge.report(), 'rituals_closed': self.rituals_closed}
        del pending['rituals_closed']
        persist(self.journal, pending)

    def step(self):
        pending = json.loads(self.journal.read_text('utf-8')) if self.journal.exists() else {}
        self.check_resume(pending)
        if self.scope[1] in (RITUALS_APP, BIORE_APP, NESPRESSO_APP):
            saved = pending.get('report', pending).get('rituals_closed')
            if saved:
                self.resume_rituals(pending, saved)
        if pending.get('brand_collector_started') and 'report' not in pending:
            raise ExecutionReconciliationRequired('BRAND_CAPTURE_RECONCILIATION_REQUIRED')
        return super().step()

    def read_back_result(self, assignment, report):
        from .brand_capture_bridge import APPS
        tool = {RITUALS_APP: 'rituals', BIORE_APP: 'biore', NESPRESSO_APP: 'nespresso'}.get(self.scope[1])
        if not tool:
            tool = next(k for k, value in APPS.items() if value == self.scope[1])
        base = '/api/p4/v2' if tool == 'biore' else '/api/p4/v1/' + tool
        response = self.remote.get(
            f"{base}/tasks/{_id(assignment['task_id'])}/collector-result",
            headers=self.lease_headers(assignment))
        if response.status_code == 409:
            raise ExecutionReconciliationRequired('RESULT_READBACK_LEASE_UNCONFIRMED')
        task = _json(response)
        try:
            if tool in ('rituals', 'nespresso', 'biore'):
                if tool == 'nespresso':
                    from .nespresso_device import check_scope
                elif tool == 'biore':
                    from .biore_device import check_scope
                else:
                    from .rituals_device import check_scope
                check_scope(task, assignment)
                if self.rituals_closed:
                    snapshot = self.rituals_closed['snapshot']
                    if any(task.get(key) != snapshot[key] for key in ('standard_sha256', 'capture_sha256')):
                        raise ValueError()
                    report = {key: value for key, value in report.items() if key != 'rituals_closed'}
            fact, result = task['review_result'], task['result']
            archive = task['file_archive']
            files = archive['output']['files']
            if (task['task_id'], task['execution_id'], task['brand_id'], task['application_id'], task['tool']) != (
                    assignment['task_id'], assignment['execution_id'], *self.scope, tool):
                raise ValueError()
            sha = digest(result)
            if (fact.get('producer') != 'FUNCTIONS' or fact.get('result_sha256') != sha or
                    fact.get('standard_sha256') != task['standard_sha256'] or
                    fact.get('capture_sha256') != task['capture_sha256'] or
                    not re.fullmatch('[a-f0-9]{64}', task['standard_sha256']) or
                    not re.fullmatch('[a-f0-9]{64}', task['capture_sha256']) or
                    fact.get('outcome') != result['outcome'] or fact.get('complete') != result['complete'] or
                    task.get('state') not in ('COMPLETED', 'INCOMPLETE') or
                    report != {'result_id': task['task_id'], 'result_sha256': sha} or
                    archive['state'] != 'VERIFIED' or archive['output']['state'] != 'VERIFIED' or
                    len(files) != 1 or not isinstance(files[0]['sha256'], str) or
                    not re.fullmatch('[a-f0-9]{64}', files[0]['sha256']) or type(files[0]['size']) is not int or files[0]['size'] <= 0):
                raise ValueError()
            output = {'file_id': _id(files[0]['file_id']), 'sha256': files[0]['sha256'], 'size': files[0]['size']}
            if self.collector_control is not None:
                from .collector_stop_receipts import collector_run_id
                output['stop_context'] = {**stop_execution_context(assignment, task, self.rid, self.gen),
                                          'local_run_id': collector_run_id(task['task_id'], sha, output)}
                output['result_sha256'] = sha
            return output
        except (KeyError, ValueError, TypeError, IndexError):
            raise ExecutionReconciliationRequired('BRAND_RESULT_READBACK_UNCONFIRMED') from None

    def record_stop_proof(self, pending, assignment):
        if self.collector_control is None:
            return super().record_stop_proof(pending, assignment)
        verified = pending['verified_output']
        artifact = {key: verified[key] for key in ('file_id', 'sha256', 'size')}
        proof = self.collector_control.proof(verified['stop_context'], artifact, verified['result_sha256'])
        if pending.get('stop_proof') is not None and pending['stop_proof'] != proof:
            raise ExecutionReconciliationRequired('STOP_PROOF_BINDING_MISMATCH')
        if pending.get('stop_proof_receipt'):
            return
        if 'stop_proof' not in pending:
            pending['stop_proof'] = proof
            persist(self.journal, pending)
        proof = pending['stop_proof']
        base = '/api/p4/v2' if self.scope[1] == BIORE_APP else '/api/p4/v1'
        response = self.remote.post(base + '/tasks/' + assignment['task_id'] + '/stop-proof',
                                    json=proof, headers=self.lease_headers(assignment))
        if response.status_code in (409, 422):
            raise ExecutionReconciliationRequired('STOP_PROOF_BINDING_UNCONFIRMED')
        confirmed = _json(response)
        if confirmed != {'task_id': assignment['task_id'], 'execution_id': assignment['execution_id'],
                         'proof_sha256': digest(proof), 'state': 'RECORDED'}:
            raise ExecutionReconciliationRequired('STOP_PROOF_RECEIPT_UNCONFIRMED')
        pending['stop_proof_receipt'] = confirmed
        persist(self.journal, pending)


def run_brand_assignment(remote, assignment, *, tool, verify_lease, channel, launch_url,
                         launch=None, wait=sleep, timeout=None, on_quiesced=None, on_rituals_shutdown=None):
    import time
    import threading
    import webbrowser
    from .brand_capture_bridge import BrandCaptureBridge
    from .collector_transport import CollectorSession
    check_lease = verify_lease
    lease_lock = threading.RLock()
    def verify_lease():
        # Both the polling thread and native RPC thread use Core's revisioned lease.
        with lease_lock:
            check_lease()
    if tool == 'rituals':
        from .rituals_device import EXTENSION_ID, RitualsDevice
        if launch_url != f'chrome-extension://{EXTENSION_ID}/collector.html':
            raise ValueError('RITUALS_LAUNCH_MISMATCH')
        bridge = RitualsDevice(remote, assignment, verify_lease=verify_lease)
        # Allow approval/login plus the ten-minute catalogue freshness window.
        timeout = min(timeout, 780) if timeout is not None else 780
    else:
        bridge = BrandCaptureBridge(remote, assignment, tool, verify_lease=verify_lease)
    context = bridge.context()
    parsed = urlsplit(launch_url)
    if (parsed.scheme != 'chrome-extension' or not parsed.netloc or
            any(c not in 'abcdefghijklmnop' for c in parsed.netloc) or len(parsed.netloc) != 32 or
            parsed.path != '/collector.html' or parsed.query or parsed.fragment):
        raise ValueError('COLLECTOR_LAUNCH_URL_REQUIRED')
    with CollectorSession(bridge, channel) as session:
        verify_lease()
        if not (launch or webbrowser.open)(launch_url + '?p4_task=' + bridge.tid):
            raise ValueError('COLLECTOR_LAUNCH_UNCONFIRMED')
        # The existing task grant and verify_lease own the lifetime; coupon review
        # may legitimately take longer than a generic ten-minute browser timeout.
        deadline = time.monotonic() + timeout if timeout is not None else float('inf')
        finish_deadline = None
        while time.monotonic() < deadline:
            with session.lock:
                if tool == 'rituals':
                    if bridge.stage in ('INTERRUPTED', 'UNKNOWN'):
                        raise ExecutionReconciliationRequired('RITUALS_CAPTURE_INTERRUPTED')
                    if bridge.stage in ('RECEIVED', 'AWAIT_RECEIPT'):
                        # A missing final native acknowledgement cannot trigger another POST.
                        finish_deadline = finish_deadline or time.monotonic() + 5
                        if session.consumed or time.monotonic() >= finish_deadline:
                            break
                received = session.last_task is not None and session.consumed and not session.downloads
            if finish_deadline is None:
                verify_lease()
            if received:
                task = bridge.result()
                archive = task.get('file_archive') or {}
                checks = task.get('coupon_checks') or {}
                coupon_ids = context.get('coupon_ids') or []
                reviewed = (bool(coupon_ids) and set(checks) == set(coupon_ids) and
                            all(value in ('passed', 'problem') for value in checks.values()))
                if (task.get('result') is not None and archive.get('state') == 'VERIFIED' and
                        (context.get('operation') != 'coupon' or tool != 'rapido' or
                         reviewed)):
                    report = {'result_id': bridge.tid, 'result_sha256': digest(task['result'])}
                    break
            wait(1)
        else:
            if tool != 'rituals' or bridge.stage not in ('RECEIVED', 'AWAIT_RECEIPT'):
                raise ExecutionReconciliationRequired('BRAND_CAPTURE_OUTCOME_UNKNOWN')
    if on_quiesced is not None:
        on_quiesced(bridge.tid, assignment['execution_id'], session.stop_facts)
    if tool == 'rituals':
        if on_rituals_shutdown:
            on_rituals_shutdown(bridge)
        return bridge.report(wait)
    return report


def run_anf_assignment(remote, local, assignment, *, verify_lease, journal, portable=False, wait=sleep):
    tid, eid = _id(assignment["task_id"]), _id(assignment["execution_id"])
    path = f"/api/p4/v1/tasks/{tid}"
    headers = {
        "X-P4-Anf-Protocol": "ANF_COLLECTION_V1",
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
    if "run_id" not in saved:
        if any(key in saved for key in ("start_attempted", "review_id")):
            raise ExecutionReconciliationRequired("ANF_LEGACY_RUN_RECONCILIATION_REQUIRED")
        saved["run_id"] = uuid4().hex
        persist(journal, saved)
    run_id = saved["run_id"]
    form = {
        **{key: task[key] for key in ("task_id", "execution_id", "brand", "brand_id", "shop_id")},
        "run_id": run_id, "p4_execution": proof_context,
    }
    listing = task.get("operation") == "anf_activity_list"
    if listing:
        if assignment.get("task_type") != "anf_activity_list":
            raise ValueError("ANF_ACTIVITY_LIST_ASSIGNMENT_MISMATCH")
    else:
        if assignment.get("task_type") == "anf_activity_list":
            raise ValueError("ANF_ACTIVITY_LIST_ASSIGNMENT_MISMATCH")
        form.update(activity_id=task["parameters"]["activity_id"], source=task["parameters"].get("product_source", "DATA_QUERY"))
    verify_lease()
    progress("RUNNING")
    reply = _json(local.post("/api/p4-activity-list-collections" if listing else "/api/p4-collections", json=form))
    if reply != {"run_id": run_id}:
        raise ValueError("ANF_COLLECTION_BINDING_MISMATCH")
    while True:
        verify_lease()
        response = local.get("/api/p4-collections/" + run_id)
        if response.status_code == 409:
            progress("UNKNOWN")
            raise ExecutionReconciliationRequired("ANF_COLLECTION_NOT_CONFIRMED")
        data = _json(response)
        if data.get("run_id") != run_id or data.get("state") not in {"COLLECTING", "COLLECTED"}:
            raise ValueError("ANF_COLLECTION_BINDING_MISMATCH")
        if data["state"] == "COLLECTED":
            break
        wait(2)
    verify_lease()
    response = remote.post(path + ("/anf-activity-list-collection" if listing else "/anf-collection"),
                           headers=headers, json=data["collection"])
    if response.status_code in (413, 422):
        progress("UNKNOWN")
        raise ExecutionReconciliationRequired("ANF_COLLECTION_REJECTED")
    receipt = _json(response)
    if ((receipt.get("task_id"), receipt.get("execution_id"), receipt.get("result_id")) != (tid, eid, run_id)
            or not isinstance(receipt.get("result_sha256"), str) or len(receipt["result_sha256"]) != 64):
        raise ValueError("RESULT_RECEIPT_MISMATCH")
    return receipt


def run_af_hco_review_assignment(remote, local, assignment, *, verify_lease, journal, portable=False, wait=sleep, prepare_signer=None):
    from .anf_archive import AnfArchive
    from .tools.anf.anf.prepared_input import prepared_binding, validate_prepared_input
    from .collection_schema import Collection, EXECUTION_CONTRACT
    from .review_result_schema import result_projection
    tid, eid = _id(assignment["task_id"]), _id(assignment["execution_id"])
    path = f"/api/p4/v1/tasks/{tid}"
    headers = {
        "X-P4-Anf-Protocol": AF_HCO_REVIEW_PROTOCOL,
        "X-P4-Execution-Id": eid,
        "X-P4-Lease-Id": _id(assignment["lease_id"]),
        "X-P4-Fencing-Token": str(assignment["fencing_token"]),
    }
    verify_lease()
    input_started = perf_counter()
    input_response = remote.get(path + "/input", headers=headers)
    input_http_seconds = perf_counter() - input_started
    task = _json(input_response)
    if (
        task.get("execution_contract") != EXECUTION_CONTRACT
        or task.get("operation") != "activity_review"
        or assignment.get("task_type") != "review"
        or task.get("application_id") != "p4-anf-hco-review"
        or task.get("shop_id") != {"ANF": "ANF0S01", "HCO": "HCO0S01"}.get(task.get("brand"))
        or assignment["payload_ref"] != tid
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
        if prepare_signer is not None:
            verify_lease()
            prepare_signer(dict(proof_context))
            verify_lease()
        capability = local.get("/api/p4-stop-receipts/capabilities")
        if not capability.is_success:
            raise ExecutionReconciliationRequired("ANF_STOP_PROOF_CAPABILITY_UNAVAILABLE")
        scopes = _json(capability).get("scopes")
        exact_scope = {"brand_id": task["brand_id"], "store_id": task["shop_id"]}
        if not isinstance(scopes, list) or exact_scope not in scopes:
            raise ExecutionReconciliationRequired("ANF_STOP_PROOF_CAPABILITY_UNAVAILABLE")

    def progress(status, collection=None):
        if task.get("result_receipt") or (task.get("progress_status") == status and (collection is None or task.get('collection') == collection)):
            return
        form = {"revision": task.get("progress_revision", 0) + 1, "status": status}
        if collection is not None:
            form['collection'] = Collection.model_validate(collection).model_dump()
        if _json(remote.post(path + "/progress", headers=headers, json=form)) != form:
            raise ValueError("PROGRESS_RECEIPT_MISMATCH")
        task.update(progress_revision=form["revision"], progress_status=status)
        if collection is not None:
            task['collection'] = form['collection']

    saved = json.loads(journal.read_bytes()) if journal.is_file() else {"execution_id": eid}
    if saved["execution_id"] != eid:
        raise ValueError("ANF_EXECUTION_RECONCILIATION_REQUIRED")
    saved.setdefault('preparation_timings', {}).update(
        input_http_seconds=round(input_http_seconds, 6), input_response_bytes=len(input_response.content))
    persist(journal, saved)
    params = dict(task["parameters"])
    if 'prepared_input_sha256' in task and params.get('workbook_id') is not None:
        raise ValueError('ANF_PREPARED_LOCAL_REFERENCE_FORBIDDEN')
    workbook = params.pop("workbook_id", None) or saved.get("workbook_id")
    if saved.get('review_id') and task.get('execution_contract') == EXECUTION_CONTRACT:
        # A restarted local service retains review records but not its in-memory
        # workbook registry. Publish the interruption before consulting that registry.
        recovered = _json(local.get('/api/reviews/' + _id(saved['review_id'])))
        if recovered.get('state') == 'INTERRUPTED' and recovered.get('collection') is not None:
            request = recovered.get('request') or {}
            if (recovered.get('review_id') != saved['review_id'] or recovered.get('brand') != task['brand']
                    or recovered.get('file_sha256') != task['standard_sha256']
                    or request.get('activity_id') != params.get('activity_id')
                    or request.get('sheets') != params.get('sheets')):
                raise ExecutionReconciliationRequired('ANF_INTERRUPTED_SCOPE_MISMATCH')
            verify_lease()
            progress('UNKNOWN', recovered['collection'])
            raise ExecutionReconciliationRequired('ANF_EXECUTION_INTERRUPTED')
    if not workbook:
        if 'prepared_input_sha256' in task:
            started = perf_counter()
            response = remote.get(path + '/input/prepared', headers=headers)
            saved['preparation_timings']['prepared_http_seconds'] = round(perf_counter() - started, 6)
            saved['preparation_timings']['prepared_response_bytes'] = len(response.content)
            started = perf_counter()
            prepared = _json(response)
            validate_prepared_input(prepared, task)
            saved['preparation_timings']['prepared_decode_validate_seconds'] = round(perf_counter() - started, 6)
            persist(journal, saved)
            verify_lease()
            started = perf_counter()
            imported = _json(local.post('/api/prepared-workbooks', json={
                'prepared_input': prepared,
                'task': {**prepared_binding(task), 'prepared_input_sha256': task['prepared_input_sha256']}}))
            saved['preparation_timings']['local_prepared_import_seconds'] = round(perf_counter() - started, 6)
            if imported.get('prepared_input_sha256') != task['prepared_input_sha256']:
                raise ValueError('ANF_PREPARED_INPUT_CHANGED')
        else:
            item = task["file_archive"]["inputs"]["files"][0]
            started = perf_counter()
            with remote.stream("GET", path + "/input/content", headers=headers) as res:
                content = read_bytes(res, original_file_limit(task))
            saved['preparation_timings']['original_http_seconds'] = round(perf_counter() - started, 6)
            saved['preparation_timings']['original_response_bytes'] = len(content)
            if hashlib.sha256(content).hexdigest() != task["standard_sha256"]:
                raise ValueError("ANF_INPUT_CHANGED")
            verify_lease()
            started = perf_counter()
            imported = _json(local.post("/api/workbooks", files={"file": (item["name"], content)}))
            saved['preparation_timings']['local_original_import_seconds'] = round(perf_counter() - started, 6)
        if imported["sha256"] != task["standard_sha256"]:
            raise ValueError("ANF_LOCAL_INPUT_CHANGED")
        workbook = saved["workbook_id"] = _id(imported["workbook_id"])
        persist(journal, saved)
    standard = _json(local.get("/api/p4-standards/" + _id(workbook)))
    if standard.get("standard_sha256") != task["standard_sha256"]:
        raise ValueError("ANF_LOCAL_INPUT_CHANGED")
    if 'prepared_input_sha256' in task and standard.get('prepared_input_sha256') != task['prepared_input_sha256']:
        raise ValueError('ANF_PREPARED_INPUT_CHANGED')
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
        if task.get('execution_contract') == EXECUTION_CONTRACT and review.get('collection') is not None:
            collection = review['collection']
            status = ('AUTH_EXPIRED' if collection['state'] == 'WAITING_LOGIN' else
                      'UNKNOWN' if collection['state'] in {'FAILED', 'UNKNOWN', 'INCOMPLETE'} else 'RUNNING')
            progress(status, collection)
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
    details = {"review": summary, "output_sha256": sha, "output_size": len(data),
               "review_result": result_projection(review)}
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


def anf_review_online(local):
    """Probe the P4 contract, never the retained P1 daily-report service."""
    response = local.get('/api/review-capabilities')
    if not response.is_success:
        return False
    try:
        payload = response.json()
    except ValueError:
        return False
    return (isinstance(payload, dict)
            and type(payload.get('contract_version')) is int
            and payload['contract_version'] == 1
            and payload.get('application_id') == 'p4-anf-hco-review'
            and payload.get('brands') == ['ANF', 'HCO']
            and payload.get('checks') == ['product_scope', 'activity_label_conflicts'])


def serve_pilot_device(root, local_origin, stop, *, config=None, task_id=None, expires_at=None, collector_control=None, collector_launch=None, prepare_signer=None, notify=None):
    env = os.environ if config is None else config
    origin = https_origin(env["P4_DEVICE_ORIGIN"])
    brand, app = env["P4_DEVICE_BRAND_ID"], env["P4_DEVICE_APPLICATION_ID"]
    tool = {"p4-anf-hco-review": "anf", "p4-bape-price-verification": "bape",
            "p4-aape-price-verification": "aape",
            "p4-rapido-review": "rapido", "p4-columbia-review": "columbia", RITUALS_APP: "rituals",
            BIORE_APP: "biore", NESPRESSO_APP: "nespresso"}[app]
    if tool == "nespresso":
        from .collector_stop_receipts import nespresso_scope
        if brand != nespresso_scope()[0] or not re.fullmatch("[a-f0-9]{32}", task_id or "") or not callable(collector_launch):
            raise ValueError("NESPRESSO_SCOPE_MISMATCH")
    if tool == "biore" and (brand != BIORE_BRAND or not re.fullmatch("[0-9a-f]{32}", task_id or "")
                            or not callable(collector_launch)):
        raise ValueError("BIORE_SCOPE_MISMATCH")
    if tool == "rituals" and (brand != RITUALS_BRAND or not re.fullmatch("[0-9a-f]{32}", task_id or "")):
        raise ValueError("RITUALS_SCOPE_MISMATCH")
    protocol = env.get("P4_ANF_PROTOCOL", ANF_COLLECTION_PROTOCOL)
    if protocol not in (ANF_COLLECTION_PROTOCOL, AF_HCO_REVIEW_PROTOCOL):
        raise ValueError("INVALID_ANF_WORKER_PROTOCOL")
    new_review = tool == "anf" and protocol == AF_HCO_REVIEW_PROTOCOL
    if new_review and task_id is None:
        raise ValueError("AF_HCO_PORTABLE_TASK_REQUIRED")
    rid, gen = _id(env["P4_RESOURCE_ID"]), int(env["P4_RESOURCE_GENERATION"])
    collector = tool in ('rapido', 'columbia', 'rituals', 'biore', 'nespresso')
    if collector and task_id is None:
        raise ValueError('COLLECTOR_TASK_SCOPED_GRANT_REQUIRED')
    if collector and collector_control is None:
        raise ValueError('COLLECTOR_STOP_CONTROL_REQUIRED')
    internal_bape = tool in ('bape', 'aape')
    if tool == 'aape':
        from .aape_scope import registration
        if brand != registration()[0] or not re.fullmatch('[a-f0-9]{32}', task_id or ''):
            raise ValueError('AAPE_SCOPE_MISMATCH')
    local_origin = 'http://127.0.0.1' if collector or internal_bape else loopback_tool_origin(local_origin)
    if task_id is not None:
        _id(task_id)
    if (task_id is None) != (expires_at is None):
        raise ValueError("PORTABLE_TASK_SCOPE_REQUIRED")

    def seconds_left():
        return (expires_at - datetime.now(timezone.utc)).total_seconds() if expires_at else float("inf")

    bearer = env["P4_DEVICE_BEARER"]
    token = '' if collector else env["P4_LOCAL_TOOL_BEARER"]
    if not bearer or (not collector and not token):
        raise ValueError("DEVICE_CONFIG_REQUIRED")
    if internal_bape and (not env.get(f'P4_{tool.upper()}_COLLECTOR_ROOT') or not env.get(f'P4_{tool.upper()}_STOP_SIGNER_JSON')):
        raise ValueError('BAPE_CLIENT_CONFIGURATION_REQUIRED')
    if internal_bape and task_id is None:
        raise ValueError('BAPE_TASK_SCOPED_GRANT_REQUIRED')
    root = Path(root) / digest([brand, app, rid, gen])
    root.mkdir(parents=True, exist_ok=True)
    with (
        ExitStack() as local_runtime,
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
                **({"X-P4-Anf-Protocol": protocol} if tool == "anf" else {}),
            },
            trust_env=False,
            timeout=30,
        ) as remote,
        httpx.Client(
            base_url=local_origin, headers={"Authorization": "Bearer " + token}, trust_env=False, timeout=30
        ) as local,
    ):
        bape_local = None
        bape_scope = None

        def run(remote, local, a, *, verify_lease):
            nonlocal bape_local, bape_scope
            check_lease = verify_lease

            def verify_lease():
                if stop.is_set() or seconds_left() <= 0:
                    raise RuntimeError("PILOT_DEVICE_STOPPING")
                check_lease()

            if tool == 'nespresso':
                from .nespresso_device import collect
                report = collect(remote, a, verify_lease, collector_launch, collector_control.rpc_stopped,
                                 worker.save_rituals_shutdown, crypt=collector_control.crypt)
                verify_lease()
                worker.read_back_result(a, report)
                return report
            if tool == 'biore':
                from .biore_device import BioreDevice, BioreReadInterrupted, BioreArchivePending
                def shutdown(bridge):
                    worker.save_rituals_shutdown(bridge)
                bridge = BioreDevice(remote, a, verify_lease=verify_lease, crypt=collector_control.crypt)
                try:
                    return bridge.collect(collector_launch, shutdown)
                except (BioreReadInterrupted, BioreArchivePending):
                    raise
                except Exception as error:
                    raise ExecutionReconciliationRequired('BIORE_CAPTURE_INTERRUPTED') from error
            if collector:
                if tool != 'rituals':
                    verify_lease()
                    current = _json(remote.get('/api/p4/v1/tasks/' + _id(a['task_id']) + '/input',
                                               headers=Worker.lease_headers(a)))
                    portable_stop_context(remote, a, current)
                report = run_brand_assignment(
                    remote, a, tool=tool, verify_lease=verify_lease,
                    channel=env['P4_COLLECTOR_CHANNEL'], launch_url=env['P4_COLLECTOR_LAUNCH_URL'],
                    launch=collector_launch, on_quiesced=collector_control.rpc_stopped if collector_control is not None else None,
                    **({'on_rituals_shutdown': worker.save_rituals_shutdown} if tool == 'rituals' else {}))
                verify_lease()
                worker.read_back_result(a, report)
                return report

            if tool == "anf":
                runner = run_af_hco_review_assignment if new_review else run_anf_assignment
                return runner(
                    remote,
                    local,
                    a,
                    verify_lease=verify_lease,
                    journal=root / ("review-" + _id(a["execution_id"]) + ".json"),
                    portable=task_id is not None,
                    **({"prepare_signer": prepare_signer} if new_review else {}),
                )
            from .bape_employee import run_aape_assignment, run_bape_assignment
            from .bape_client_runtime import AapeClientRuntime, BapeClientRuntime, serve_bape_client
            from .bape_stop_protocol import configured_signer
            from .web_device_worker import stop_execution_context
            from private_data import ensure_private_data_dir

            verify_lease()
            task = _json(remote.get(f"/api/p4/v1/tasks/{_id(a['task_id'])}/input", headers=Worker.lease_headers(a)))
            if (task.get('task_id'), task.get('execution_id'), task.get('brand_id'),
                    task.get('application_id'), task.get('tool')) != (
                    a['task_id'], a['execution_id'], brand, app, tool):
                raise ValueError('BAPE_INPUT_SCOPE_MISMATCH')
            scope = (portable_stop_context(remote, a, task) if task_id is not None else
                     stop_execution_context(a, task, rid, gen))
            if bape_local is None:
                private_root = Path(env[f'P4_{tool.upper()}_COLLECTOR_ROOT']).absolute()
                def verify_private_root():
                    ensure_private_data_dir(private_root, allow_create=False)
                verify_private_root()
                contract = json.loads((private_root / 'catalog-export-contract.json').read_text(encoding='utf-8'))
                if (contract.get('brand_code'), contract.get('store_id')) != (tool.upper(), task['shop_id']):
                    raise ValueError('BAPE_CLIENT_STORE_MISMATCH')
                signer = configured_signer(env[f'P4_{tool.upper()}_STOP_SIGNER_JSON'], task['shop_id'], token)
                if tool == 'aape' and ((task.get('brand'), task.get('operation'), task.get('shop_id'),
                        task.get('store_name'), task.get('contract_version')) !=
                        ('AAPE', 'price_review', registration()[1], contract['store_name'], contract['version'])):
                    raise ExecutionReconciliationRequired('AAPE_CLIENT_STORE_MISMATCH')
                runtime_type = AapeClientRuntime if tool == 'aape' else BapeClientRuntime
                runtime = runtime_type(private_root, scope, contract['store_name'], signer,
                                       verify_private_root=verify_private_root,
                                       **({'contract_version': task['contract_version']} if tool == 'aape' else {}))
                origin = local_runtime.enter_context(serve_bape_client(runtime, token))
                bape_local = local_runtime.enter_context(httpx.Client(base_url=origin,
                    headers={'Authorization':'Bearer ' + token}, trust_env=False, timeout=60))
                bape_scope = scope
                worker.local = bape_local
            elif bape_scope != scope:
                raise ExecutionReconciliationRequired('BAPE_CLIENT_TASK_SCOPE_MISMATCH')
            if tool == 'aape':
                return run_aape_assignment(remote, bape_local, a, verify_lease=verify_lease, notify=notify)
            return run_bape_assignment(remote, bape_local, a, verify_lease=verify_lease, portable=task_id is not None, notify=notify)

        worker_type = BrandCollectorWorker if collector else Worker
        options = {'collector_control': collector_control} if collector else {}
        if tool == 'aape':
            worker_type, options = AapeWorker, {'config': env}
        worker = worker_type(
            core,
            remote,
            local,
            rid,
            gen,
            root / "assignment.json",
            scope=(brand, app),
            task_id=task_id,
            runtime_version=(config or {}).get("P4_AGENT_VERSION", "1.0.0"),
            runner=run,
            online=(lambda local: True) if collector or internal_bape else anf_review_online if new_review else lambda local: local.get(
                "/api/p4-collections/capabilities" if tool == "anf" else "/api/v1/brands/BAPE/prices/status"
            ).is_success,
            **options,
        )
        read_retried = False
        worker.resume_execution_id = env.get("P4_RESUME_EXECUTION_ID")
        while not stop.is_set() and seconds_left() > 0:
            try:
                finished = worker.step()
                if task_id is not None and finished:
                    if collector_control is not None:
                        collector_control.completed()
                    return
            except ExecutionReconciliationRequired as exc:
                if tool == 'biore' and worker.rituals_closed and worker.journal.is_file():
                    from .biore_device import BioreReadInterrupted, BioreArchivePending
                    if isinstance(exc, BioreArchivePending):
                        stop.wait(max(0, min(5, seconds_left())))
                        continue
                    if isinstance(exc, BioreReadInterrupted) and not read_retried:
                        read_retried = True
                        continue  # Recheck the signed shutdown and lease before reopening the browser.
                if tool in ('rituals', 'nespresso') and worker.rituals_closed and worker.journal.is_file():
                    from .rituals_device import RitualsArchivePending
                    if isinstance(exc, RitualsArchivePending):
                        # Re-enter through resume_rituals, which verifies the signed
                        # shutdown and checks the original lease before every read.
                        stop.wait(max(0, min(3, seconds_left())))
                        continue
                if task_id is not None:
                    LOG.warning("P4 task requires reconciliation. Local execution has stopped.")
                    raise ExecutionReconciliationRequired("PILOT_TASK_RECONCILIATION_REQUIRED") from None
                LOG.warning("Pilot task deferred (ExecutionReconciliationRequired)")
            except httpx.HTTPStatusError as exc:
                if task_id is not None and exc.response.status_code in {401, 403, 410}:
                    LOG.warning("P4 task authorization is unavailable. Local execution has stopped.")
                    raise ExecutionReconciliationRequired("PILOT_TASK_AUTHORIZATION_UNAVAILABLE") from None
                LOG.warning("Pilot task deferred (%s)", type(exc).__name__)
            except (OSError, httpx.HTTPError, ValueError, RuntimeError, KeyError) as exc:
                LOG.warning("Pilot task deferred (%s)", type(exc).__name__)
            stop.wait(max(0, min(5, seconds_left())))
        if task_id is not None:
            raise ExecutionReconciliationRequired("PILOT_TASK_NOT_COMPLETED")


def main():
    import argparse
    import signal
    import threading

    parser = argparse.ArgumentParser(description="Serve a Core-leased P4 review on this employee device")
    parser.add_argument("--root", type=Path, required=True, help="Device-owned durable journal directory")
    parser.add_argument(
        "--local-origin", help="Loopback origin of the installed review tool (ANF/BAPE only)"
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
