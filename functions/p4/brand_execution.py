"""Explicit execution of the existing scoped tasks, using Core's existing queue."""
import asyncio
from datetime import datetime, timezone
import re
from subprocess import SubprocessError
from uuid import uuid4

import httpx
from fastapi import HTTPException
from starlette.concurrency import run_in_threadpool

from .chrome_bape import EXPORT_REJECTED, REJECTION
from .pilot_state import CorePilotState

OFFLINE = frozenset({'legacy', 'direct', 'membership', 'fixed-price', 'fixed-price-custom'})
REJECTIONS = frozenset({'UNAUTHENTICATED', 'PERMISSION_DENIED', 'VALIDATION_ERROR',
                       'REVIEW_SCHEDULE_OUTSIDE_BINDING', 'REVIEW_SCHEDULE_OUTSIDE_ENVELOPE', 'SCHEMA_UNSUPPORTED'})
ID = re.compile(r'[A-Za-z0-9_-]{1,128}')
STATES = frozenset({'QUEUED', 'SCHEDULED', 'CLAIMED', 'RUNNING', 'WAITING_FOR_USER', 'AUTH_EXPIRED',
                    'UPLOAD_PENDING', 'VALIDATING', 'EXECUTION_COMPLETED', 'FAILED', 'CANCELLED',
                    'CANCEL_REQUESTED', 'BLOCKED', 'EXPIRED', 'OUTCOME_UNKNOWN'})


def brand_task(workspace, task):
    return (workspace.enrolled_review_profile and task.get('summary_version') == 'p4-review-v2'
            and task.get('tool') in ('bape', 'rapido', 'columbia', 'rituals'))


def offline(task):
    return task.get('tool') == 'columbia' and task.get('operation') in OFFLINE


def instant(value):
    if not isinstance(value, str):
        raise ValueError('AWARE_TIME_REQUIRED')
    result = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if result.tzinfo is None:
        raise ValueError('AWARE_TIME_REQUIRED')
    return result


class ReviewExecutions:
    def __init__(self, app):
        self.app, self.ws = app, app.state.pilot
        self.pending = {}
        self.poll_keys = {}
        self.stopping = asyncio.Event()

    def handles(self, task):
        return brand_task(self.ws, task)

    offline = staticmethod(offline)

    def client(self, task):
        client = getattr(self.ws.state, 'clients', {}).get((task['brand_id'], task['application_id']))
        if client is None:
            raise HTTPException(503, 'TASK_WORKSPACE_EXECUTION_REQUIRED')
        return client

    def devices(self, task):
        return self.ws.authority.devices(task['brand_id'], task['application_id'])

    def checked(self, task, value):
        if (not isinstance(value, dict) or value.get('task_id') != task['task_id']
                or value.get('source_application') != 'ops-p4-review'
                or not isinstance(value.get('execution_id'), str) or not ID.fullmatch(value['execution_id'])
                or type(value.get('revision')) is not int or value['revision'] < 1
                or not isinstance(value.get('dispatch_state'), str) or value['dispatch_state'] not in STATES
                or offline(task) and (type(value.get('workspace_revision')) is not int or value['workspace_revision'] < 1)
                or task.get('execution_id') not in (None, value['execution_id'])):
            raise HTTPException(503, 'EXECUTION_RECEIPT_UNCONFIRMED')
        return value

    def read(self, request, task):
        if offline(task):
            value = CorePilotState._call(self.devices(task).service_execution, self.client(task), task['task_id'])
        else:
            value = self.devices(task).read_execution(request, task)
        return self.checked(task, value) if value is not None else None

    def project(self, request, task, *, summary=False):
        if task['tool'] == 'rituals':
            from .rituals_enrollment import employee_view
            return employee_view(self, request, task)
        catalog = task['tool'] == 'bape' and task.get('export_confirmed') is True
        result = dict(task) if summary else self.ws.public(task)
        coupon = result.get("chrome_rapido_coupon") is True
        if coupon and result["state"] in ("COMPLETED", "INCOMPLETE"):
            result["state"] = "UNKNOWN"
        rejected = catalog and task.get("failure_reason") == EXPORT_REJECTED
        if rejected:
            # P4 records the proof before Core signs off. A lost reply is not a final receipt.
            result.pop("failure_reason", None)
            result["state"] = "UNKNOWN"
        if catalog:
            # Employee projections stay separate from leased readback and the stored Core facts.
            archive = result['file_archive']
            result['file_archive'] = {**archive, 'output': {'state': archive['output']['state'], 'files': []}}
            for key in ('result', 'review_result', 'review_outcome', 'result_receipt'):
                result.pop(key, None)
            if result['state'] in ('COMPLETED', 'INCOMPLETE'):
                result['state'] = 'UNKNOWN'
            if summary and not task.get('dispatch_issued_at'):
                return result
        attempt = task.get('_execution_submission')
        if not catalog and not coupon and attempt is None and task.get('execution_id'):
            return result  # Historical tasks retain their original representation.
        try:
            value = self.read(request, task)
        except (HTTPException, httpx.HTTPError):
            if coupon or attempt is not None or catalog and task.get('execution_id'):
                result['state'] = 'UNKNOWN'
            return result
        if value is None:
            if coupon or catalog and (summary or task.get('execution_id') or task.get('result_receipt')):
                result['state'] = 'UNKNOWN'
                return result
            code = 'NOT_SUBMITTED' if attempt is None else attempt.get('rejection_code') if attempt.get('attempted') is False else None
            if code == 'NOT_SUBMITTED' or code in REJECTIONS:
                if self.ws.state.snapshot(task)['inputs']['state'] != 'VERIFIED' or task.get('review_started'):
                    return result
                rejection = {'outcome': 'NOT_APPLIED', 'code': code}
                if task.get('scheduled_for'):
                    rejection['due_at'] = task['scheduled_for']
                result.update(state='PREPARED', execution_rejection=rejection)
                if 'due_at' in rejection:
                    result['schedule_rejection'] = rejection
            elif attempt is not None:
                result['state'] = 'UNKNOWN'
            return result
        result.update(execution_id=value['execution_id'], execution_state=value['dispatch_state'])
        if task.get('scheduled_for'):
            if offline(task):
                schedule_id = value.get('schedule_id')
            else:
                from .pilot_schedule import schedule_receipt
                receipt = schedule_receipt(self.ws, request, task)
                schedule_id = receipt.get('schedule_id') if receipt else None
                if receipt is None or receipt['execution_id'] != value['execution_id']:
                    raise HTTPException(503, 'SCHEDULE_RECEIPT_MISMATCH')
            if not isinstance(schedule_id, str) or not ID.fullmatch(schedule_id):
                raise HTTPException(503, 'SCHEDULE_RECEIPT_MISMATCH')
            result.update(schedule_id=schedule_id, schedule_status=value['dispatch_state'])
        state = value['dispatch_state']
        if rejected:
            reason = value.get("bape_rejection_reason")
            if (state == "FAILED" and task.get("state") == "FAILED"
                    and task.get("execution_id") == value["execution_id"]
                    and value.get("closure_state") == "RECEIVED" and value.get("error_code") == EXPORT_REJECTED
                    and "result_ref" in value and value["result_ref"] is None
                    and reason in ("INVENTORY_CHANGED", "CAPTURE_REJECTED")
                    and (summary or (task.get(REJECTION) or {}).get("reason") == reason)):
                result.update(state="FAILED", failure_reason=EXPORT_REJECTED, bape_rejection_reason=reason)
            return result
        if task['tool'] == 'bape' and state == 'RUNNING':
            if task.get('no_export_proof'):
                state = 'UNKNOWN'
            elif task.get('state') in ('WAITING_FOR_USER', 'AUTH_EXPIRED', 'UNKNOWN'):
                state = task['state']
        result['state'] = {'EXECUTION_COMPLETED': 'COMPLETED', 'OUTCOME_UNKNOWN': 'UNKNOWN'}.get(state, state)
        if coupon:
            from .rituals_enrollment import confirmed_result
            if state == "EXECUTION_COMPLETED":
                if not result.get("coupon_review_locked") or not confirmed_result(result, value, summary=summary):
                    result["state"] = "UNKNOWN"
                else:
                    result["closure_state"] = "RECEIVED"
            elif state == "RUNNING" and (result.get("coupon_review_pending") or
                    result.get("coupon_checks") and result["file_archive"]["output"]["state"] != "VERIFIED"):
                result["state"] = "ARCHIVE_PENDING"
        if catalog:
            from .rituals_enrollment import confirmed_result
            if state == 'EXECUTION_COMPLETED':
                if (not task.get('dispatch_issued_at') or
                        not confirmed_result({**task, 'file_archive': archive}, value, summary=summary)):
                    result['state'] = 'UNKNOWN'
                    return result
                result.update(state='COMPLETED' if task['review_result']['complete'] else 'INCOMPLETE',
                              review_outcome=task['review_outcome'], file_archive=archive)
                if not summary:
                    result.update(result=task['result'], review_result=task['review_result'],
                                  result_receipt=task['result_receipt'])
            elif state in ('CLAIMED', 'RUNNING', 'UPLOAD_PENDING', 'VALIDATING'):
                if task.get('result_receipt'):
                    result['state'] = 'VALIDATING' if archive['state'] == 'VERIFIED' else 'ARCHIVE_PENDING'
                elif state in ('CLAIMED', 'RUNNING') and task['state'] in ('WAITING_FOR_USER', 'AUTH_EXPIRED'):
                    result['state'] = task['state']
        return result

    def submit(self, request, task, due=None):
        self.ws.owned(request, task['task_id'], 'view')
        self.ws.owned(request, task['task_id'], 'file.upload')
        self.ws.authority.bind(request, task)
        if self.ws.state.snapshot(task)['inputs']['state'] != 'VERIFIED':
            raise HTTPException(409, 'ORIGINAL_RECEIPT_REQUIRED')
        wanted = due.astimezone(timezone.utc).isoformat() if due is not None else None
        first = [False]
        def reserve(current):
            first[0] = False
            previous = current.get('_execution_submission')
            if previous is not None and previous.get('attempted') is not False:
                if previous.get('due_at') != wanted:
                    raise HTTPException(409, 'REVIEW_SCHEDULE_CONFLICT')
                return
            if current.get('execution_id') or current.get('review_started'):
                raise HTTPException(409, 'REVIEW_ALREADY_STARTED')
            if due is not None and due <= datetime.now(timezone.utc):
                raise HTTPException(422, 'REVIEW_SCHEDULE_IN_PAST')
            first[0] = True
            current.update(state='UNKNOWN', dispatch_issued_at=datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z'),
                           _execution_submission={'attempted': True, 'due_at': wanted, 'key': current['task_id']})
            if wanted is None:
                current.pop('scheduled_for', None)
            else:
                current['scheduled_for'] = wanted
        # Probe before recording a mutation attempt: a denied/failed read has not submitted work.
        # A definite rejection may be retried only after a fresh authoritative absence.
        previous = task.get('_execution_submission')
        existing = self.read(request, task)
        if previous is not None and previous.get('attempted') is not False:
            return self.project(request, task)
        if existing is not None:
            return self.project(request, task)
        task = self.ws.state.mutate(task['task_id'], reserve)
        if existing is None and first[0]:
            try:
                devices = self.devices(task)
                if offline(task):
                    body = {'expected_revision': task['revision']}
                    if wanted is not None:
                        body['due_at'] = wanted
                    CorePilotState._call(lambda: devices.service_execution(self.client(task), task['task_id'],
                                         body=body, key=task['_execution_submission']['key']))
                elif due is not None:
                    devices.schedule(request, task, due)
                else:
                    devices.dispatch(request, task)
            except (HTTPException, httpx.HTTPStatusError) as error:
                code = error.detail if isinstance(error, HTTPException) else None
                if isinstance(error, httpx.HTTPStatusError):
                    try:
                        code = error.response.json()['error']['code']
                    except (ValueError, KeyError, TypeError):
                        pass
                if isinstance(code, str) and code in REJECTIONS:
                    def rejected(current):
                        item = current.get('_execution_submission')
                        if item and item['key'] == task['_execution_submission']['key'] and not current.get('execution_id'):
                            item.update(attempted=False, rejection_code=code)
                    self.ws.state.mutate(task['task_id'], rejected)
                raise
            existing = self.read(request, task)
        if existing is not None:
            def remember(current):
                if current.get('execution_id') not in (None, existing['execution_id']):
                    raise HTTPException(409, 'DISPATCH_CONFLICT')
                current.update(execution_id=existing['execution_id'], state=existing['dispatch_state'])
                if existing.get('schedule_id'):
                    current['schedule_id'] = existing['schedule_id']
            task = self.ws.state.mutate(task['task_id'], remember)
        return self.project(request, task)

    def _finish(self, scope, claim):
        tid = claim['task_id']
        task = self.ws.require_tool(tid, 'columbia')
        if not brand_task(self.ws, task) or not offline(task):
            raise HTTPException(503, 'SERVICE_EXECUTION_SCOPE_MISMATCH')
        if instant(claim['lease_expires_at']) <= datetime.now(timezone.utc):
            self.pending.pop(scope, None)
            return
        if task.get('execution_id') not in (None, claim['execution_id']):
            raise HTTPException(503, 'SERVICE_EXECUTION_SCOPE_MISMATCH')
        devices, client = self.devices(task), self.client(task)
        current = self.checked(task, CorePilotState._call(devices.service_execution, client, tid))
        if current['dispatch_state'] != 'RUNNING':
            self.pending.pop(scope, None)
            return
        if any(current.get(key) != claim[key] for key in ('lease_id', 'fencing_token', 'revision')):
            raise HTTPException(503, 'SERVICE_EXECUTION_LEASE_MISMATCH')
        task = self.ws.changes(tid, {'execution_id': claim['execution_id']}, immutable=['execution_id'])
        reports = claim.get('_report')
        if reports is None:
            try:
                frozen, files = self.app.state.brand_reviews.load(task)
                self.app.state.brand_reviews.evaluate(task, frozen, files, None)
            except (HTTPException, ValueError, KeyError, TypeError, OSError, RuntimeError, SubprocessError, httpx.HTTPError):
                # The original durable review_started claim prevents recomputation.
                pass
            task = self.ws.require_tool(tid, 'columbia')
            archive = self.ws.state.snapshot(task)
            fact = task.get('review_result', {})
            if task.get('result') and archive['output']['state'] != 'VERIFIED':
                return  # Retry only the original archive, never the calculation.
            reports = {k: claim[k] for k in ('execution_id', 'lease_id', 'fencing_token')}
            reports['expected_revision'] = claim['revision']
            if fact.get('complete') is True and archive['state'] == 'VERIFIED' and len(archive['output']['files']) == 1:
                reports.update(status='EXECUTION_COMPLETED', result_ref=archive['output']['files'][0]['file_id'])
            else:
                reports.update(status='FAILED', error_code='REVIEW_RESULT_INCOMPLETE')
            claim['_report'] = reports
        current = self.checked(task, CorePilotState._call(devices.service_execution, client, tid))
        expected_state = reports['status']
        if (current['dispatch_state'] == expected_state
                and current.get('result_ref') == reports.get('result_ref')
                and current.get('error_code') == reports.get('error_code')):
            self.pending.pop(scope, None)
            return
        if current['dispatch_state'] != 'RUNNING':
            self.pending.pop(scope, None)
            return
        confirmed = self.checked(task, CorePilotState._call(
            devices.report_service_execution, client, tid, reports, 'report-' + claim['execution_id']))
        if (confirmed['dispatch_state'] != reports['status'] or confirmed['revision'] != claim['revision'] + 1
                or confirmed.get('result_ref') != reports.get('result_ref')
                or confirmed.get('error_code') != reports.get('error_code')):
            raise HTTPException(503, 'EXECUTION_REPORT_UNCONFIRMED')
        self.pending.pop(scope, None)

    def step(self):
        for scope, client in getattr(self.ws.state, 'clients', {}).items():
            if scope[1] != 'p4-columbia-review':
                continue
            if scope in self.pending:
                self._finish(scope, self.pending[scope])
                continue
            key = self.poll_keys.setdefault(scope, uuid4().hex)
            devices = self.ws.authority.devices(*scope)
            value = CorePilotState._call(devices.claim_service_execution, client, key)
            if not isinstance(value, dict) or 'execution' not in value:
                raise HTTPException(503, 'EXECUTION_RECEIPT_UNCONFIRMED')
            claim = value['execution']
            if claim is None:
                self.poll_keys[scope] = uuid4().hex
                continue
            if (not isinstance(claim, dict) or any(not isinstance(claim.get(k), str) or not ID.fullmatch(claim[k])
                    for k in ('task_id', 'execution_id', 'lease_id'))
                    or type(claim.get('fencing_token')) is not int or claim['fencing_token'] < 1
                    or type(claim.get('revision')) is not int or claim['revision'] < 1):
                raise HTTPException(503, 'EXECUTION_RECEIPT_UNCONFIRMED')
            instant(claim['lease_expires_at'])
            self.pending[scope] = claim
            self.poll_keys[scope] = uuid4().hex
            self._finish(scope, claim)

    async def run(self):
        while not self.stopping.is_set():
            try:
                await run_in_threadpool(self.step)
            except (HTTPException, ValueError, KeyError, TypeError, OSError, RuntimeError, SubprocessError, httpx.HTTPError):
                pass  # Same unknown claim/report key is retained; no new calculation.
            try:
                await asyncio.wait_for(self.stopping.wait(), timeout=1)
            except TimeoutError:
                pass
