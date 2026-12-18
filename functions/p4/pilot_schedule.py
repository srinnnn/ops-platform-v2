"""One-time schedules for new AF/HCO tasks, using Core's existing schedule."""
from datetime import datetime, timezone
import re

import httpx
from fastapi import HTTPException, Request
from pydantic import AwareDatetime, BaseModel, ConfigDict, field_validator

from .collection_schema import EXECUTION_CONTRACT
from .anf_preparation import BrowserSetup, authorize_setup, bind_setup, finish_setup

SCHEDULE_REJECTIONS = {
    401: frozenset({'UNAUTHENTICATED'}),
    403: frozenset({'PERMISSION_DENIED'}),
    422: frozenset({'VALIDATION_ERROR', 'REVIEW_SCHEDULE_OUTSIDE_BINDING',
                    'REVIEW_SCHEDULE_OUTSIDE_ENVELOPE', 'SCHEMA_UNSUPPORTED'}),
}
REJECTION_CODES = frozenset().union(*SCHEDULE_REJECTIONS.values())


def known_schedule_rejection(task):
    """A recorded rejection is only a candidate until Core absence is checked."""
    history = task.get('_schedule_rejections')
    if (task.get('execution_contract') != EXECUTION_CONTRACT or task.get('tool') != 'anf'
            or task.get('brand') not in ('ANF', 'HCO') or task.get('application_id') != 'p4-anf-hco-review'
            or task.get('_schedule_attempted') is not False or task.get('execution_id') is not None or task.get('schedule_id') is not None
            or not isinstance(history, list) or not history or not isinstance(history[-1], dict)):
        return None
    latest = history[-1]
    due = task.get('scheduled_for')
    if latest.get('due_at') != due or not isinstance(latest.get('code'), str) or latest['code'] not in REJECTION_CODES:
        return None
    try:
        # The original persisted offset/instant is returned, never a guessed time.
        if not isinstance(due, str) or ScheduleInput(due_at=due).due_at.tzinfo is None:
            return None
    except (ValueError, TypeError):
        return None
    return {'outcome': 'NOT_APPLIED', 'due_at': due, 'code': latest['code']}


def public_schedule_rejection(task):
    """Expose only the exact bounded result attached by authoritative GET."""
    candidate = known_schedule_rejection(task)
    value = task.get('schedule_rejection')
    return candidate if task.get('state') == 'PREPARED' and value == candidate else None


class ScheduleInput(BaseModel):
    model_config=ConfigDict(extra='forbid')
    due_at: AwareDatetime
    browser_setup: BrowserSetup | None = None

    @field_validator('due_at',mode='before')
    @classmethod
    def iso_time(cls,value):
        if not isinstance(value,str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})',value):
            raise ValueError('SCHEDULE_REQUIRES_ISO_TIMEZONE')
        return value


def no_execution(workspace,request,task):
    """Core returns this 404 only after authorizing the exact active binding."""
    devices=workspace.authority.devices(task['brand_id'],task['application_id'])
    with devices.session(request) as client:
        response=client.get('my-review-executions/'+task['task_id'],params={
            'brand_id':task['brand_id'],'application_id':task['application_id']})
        if response.status_code==404:
            try:
                if response.json()['error']['code']=='RESOURCE_NOT_FOUND':
                    return True
            except (KeyError,ValueError,TypeError):
                pass
            raise HTTPException(503,'SCHEDULE_RECONCILIATION_REQUIRED')
        response.raise_for_status()
        return False


def schedule_receipt(workspace, request, task):
    devices=workspace.authority.devices(task['brand_id'],task['application_id'])
    rows=devices.schedules(request)
    matches=[row for row in rows.values() if row.get('task_id')==task['task_id']]
    if len(matches)>1:
        raise HTTPException(503,'SCHEDULE_RECEIPT_MISMATCH')
    if not matches:
        return None
    receipt=matches[0]
    try:
        due=datetime.fromisoformat(receipt['due_at'].replace('Z','+00:00'))
        wanted=datetime.fromisoformat(task['scheduled_for'].replace('Z','+00:00'))
        if (receipt['brand_id']!=task['brand_id'] or receipt['application_id']!=task['application_id']
                or due.tzinfo is None or due!=wanted or receipt['status'] not in ('SCHEDULED','DISPATCHED','CANCELLED','BLOCKED')
                or task.get('execution_id') not in (None,receipt['execution_id'])
                or task.get('schedule_id') not in (None,receipt['schedule_id'])):
            raise ValueError()
        if any(not isinstance(receipt.get(key),str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}',receipt[key]) for key in ('schedule_id','execution_id')):
            raise ValueError()
    except (KeyError,TypeError,ValueError,AttributeError):
        raise HTTPException(503,'SCHEDULE_RECEIPT_MISMATCH') from None
    return receipt


def projected_schedule(workspace,request,task):
    # Stored/internal metadata cannot carry an old GET decision into a new read.
    task = {key: value for key, value in task.items() if key != 'schedule_rejection'}
    if not task.get('scheduled_for'):
        return task
    # List rows are already public projections and omit private attempt evidence.
    # Re-read the same trusted task instead of inferring rejection from absence.
    source = workspace.require_tool(task['task_id'])
    if any(source.get(key) != task.get(key) for key in ('task_id', 'employee_id', 'brand_id', 'application_id', 'shop_id')):
        raise HTTPException(503, 'SCHEDULE_RECEIPT_MISMATCH')
    if source.get('scheduled_for') != task.get('scheduled_for'):
        return {**task, 'state': 'UNKNOWN'}
    receipt=schedule_receipt(workspace,request,task)
    if receipt is None:
        if task.get('schedule_id'):
            raise HTTPException(503,'SCHEDULE_RECEIPT_MISMATCH')
        rejection = known_schedule_rejection(source)
        if rejection is not None and no_execution(workspace,request,task):
            current = workspace.require_tool(task['task_id'])
            # A retry may have started while the two authority reads ran.
            if known_schedule_rejection(current) == rejection:
                return {**task, 'state': 'PREPARED', 'schedule_rejection': rejection}
        return {**task,'state':'UNKNOWN'}
    result={**task,'schedule_id':receipt['schedule_id'],'execution_id':receipt['execution_id'],'schedule_status':receipt['status']}
    if (task.get('execution_device') == 'browser' and task.get('schedule_status') == 'DISPATCHED'
            and task['state'] in ('CANCELLED', 'INCOMPLETE', 'FAILED')):
        # Once claimed, the browser task and its execution close in one Core transaction.
        # The earlier scheduling receipt cannot reopen the completed execution.
        if receipt['status'] != 'DISPATCHED':
            raise HTTPException(503, 'SCHEDULE_RECEIPT_MISMATCH')
        return result

    coupon = (source.get('tool') == 'rapido' and source.get('operation') == 'coupon'
              and source.get('application_id') == 'p4-rapido-review')
    if (task['state'] in ('AWAITING_ORIGINAL','PREPARED','SCHEDULED','BLOCKED','CANCELLED','UNKNOWN')
            or coupon and task['state'] == 'QUEUED' and receipt['status'] == 'DISPATCHED'):
        result['state']={'DISPATCHED':'QUEUED'}.get(receipt['status'],receipt['status'])
        if receipt['status']=='DISPATCHED':
            devices=workspace.authority.devices(task['brand_id'],task['application_id'])
            with devices.session(request) as client:
                response=client.get('my-review-executions/'+task['task_id'],params={
                    'brand_id':task['brand_id'],'application_id':task['application_id']})
                # Viewing a schedule does not imply permission to execute it.
                if coupon and response.status_code in (403, 404):
                    return {**result, 'state': 'UNKNOWN'}
                response.raise_for_status()
                execution=response.json()
            if (not isinstance(execution,dict) or execution.get('task_id')!=task['task_id']
                    or execution.get('execution_id')!=receipt['execution_id'] or execution.get('source_application')!='ops-p4-review'):
                raise HTTPException(503,'SCHEDULE_RECEIPT_MISMATCH')
            status=execution.get('dispatch_state')
            if status == 'EXPIRED' and coupon:
                result['state'] = status
                return result
            result['state']=status if status in ('QUEUED','CLAIMED','RUNNING','WAITING_FOR_USER','AUTH_EXPIRED',
                'UPLOAD_PENDING','VALIDATING','FAILED','CANCELLED') else 'UNKNOWN'
    return result


def register_pilot_schedules(app,workspace,stamp):
    @app.post('/api/p4/v1/tasks/{tid}/schedule')
    def schedule(request:Request,tid:str,form:ScheduleInput):
        task=workspace.owned(request,tid,'execute')
        setup = form.browser_setup
        authorize_setup(workspace, request, task, setup)
        if task['tool'] == 'rituals':
            raise HTTPException(409, 'RITUALS_IMMEDIATE_DISPATCH_REQUIRED')
        workspace.owned(request,tid,'view')
        if task.get('preparation_state') not in (None, 'FROZEN'):
            raise HTTPException(409,'PREPARATION_NOT_FROZEN')
        if workspace.executions is not None and workspace.executions.handles(task):
            return workspace.executions.submit(request, task, form.due_at)
        if task['tool']!='anf' or task.get('execution_contract')!=EXECUTION_CONTRACT:
            raise HTTPException(409,'REVIEW_SCHEDULE_CONTRACT_REQUIRED')
        due=form.due_at.astimezone(timezone.utc)
        if workspace.state.snapshot(task)['inputs']['state']!='VERIFIED':
            raise HTTPException(409,'ORIGINAL_RECEIPT_REQUIRED')
        previous=task.get('scheduled_for')
        correcting=previous is not None and datetime.fromisoformat(previous.replace('Z','+00:00'))!=due
        if correcting:
            rejected=task.get('_schedule_rejections',[])
            if (task.get('_schedule_attempted') is not False or task.get('execution_id') or task.get('schedule_id')
                    or not rejected or rejected[-1]['due_at']!=previous):
                raise HTTPException(409,'REVIEW_SCHEDULE_CONFLICT')
            if schedule_receipt(workspace,request,task) is not None or not no_execution(workspace,request,task):
                raise HTTPException(409,'REVIEW_SCHEDULE_CONFLICT')
            if due<=datetime.now(timezone.utc):
                raise HTTPException(422,'REVIEW_SCHEDULE_IN_PAST')
        first=[False]
        def reserve(current):
            bind_setup(current, setup, correcting=correcting)
            if current.get('preparation_state') not in (None, 'FROZEN'):
                raise HTTPException(409,'PREPARATION_NOT_FROZEN')
            first[0]=False
            if current.get('scheduled_for') is not None:
                if datetime.fromisoformat(current['scheduled_for'].replace('Z','+00:00'))!=due:
                    if (not correcting or current.get('_schedule_attempted') is not False or current.get('scheduled_for')!=previous
                            or current.get('execution_id') or current.get('schedule_id')):
                        raise HTTPException(409,'REVIEW_SCHEDULE_CONFLICT')
                    correction={'previous_due_at':previous,'rejection_code':current['_schedule_rejections'][-1]['code'],
                                'due_at':due.isoformat(),'recorded_at':stamp()}
                    current['_schedule_corrections']=[*current.get('_schedule_corrections',[]),correction]
                    current['scheduled_for']=due.isoformat()
                if not current.get('_schedule_attempted') and not current.get('execution_id'):
                    first[0]=True
                    current['_schedule_attempted']=True
                return
            if current.get('execution_id') or current.get('dispatch_issued_at'):
                raise HTTPException(409,'TASK_ALREADY_DISPATCHED')
            if due<=datetime.now(timezone.utc):
                raise HTTPException(422,'REVIEW_SCHEDULE_IN_PAST')
            current.update(scheduled_for=due.isoformat(),dispatch_issued_at=stamp(),_schedule_attempted=True)
            first[0]=True
        workspace.authority.bind(request,task)
        task=workspace.state.mutate(tid,reserve)
        receipt=schedule_receipt(workspace,request,task)
        if setup and not task.get('execution_id') and receipt is not None and receipt['status'] in ('SCHEDULED', 'DISPATCHED'):
            # Reconcile a lost P4 write through Core's setup-bound idempotency key.
            receipt = workspace.authority.devices(task['brand_id'],task['application_id']).schedule(request, task, due, setup)
        if receipt is None:
            if not first[0] and setup is None:
                raise HTTPException(503,'SCHEDULE_RECONCILIATION_REQUIRED')
            if not no_execution(workspace,request,task):
                raise HTTPException(409,'TASK_ALREADY_DISPATCHED')
            try:
                devices = workspace.authority.devices(task['brand_id'],task['application_id'])
                receipt = devices.schedule(request, task, due, setup) if setup else devices.schedule(request, task, due)
            except httpx.HTTPStatusError as error:
                # These Core failures roll back before creation; a later authorized
                # attempt may reuse this exact task, due time and envelope.
                try:
                    code=error.response.json()['error']['code']
                except (KeyError,TypeError,ValueError):
                    code=None
                if isinstance(code,str) and code in SCHEDULE_REJECTIONS.get(error.response.status_code,set()):
                    def rejection(current):
                        current['_schedule_attempted']=False
                        current['_schedule_rejections']=[*current.get('_schedule_rejections',[]),
                            {'due_at':current['scheduled_for'],'code':code,'recorded_at':stamp()}]
                    workspace.state.mutate(tid,rejection)
                    raise HTTPException(error.response.status_code,code) from None
                raise HTTPException(503,'SCHEDULE_RECONCILIATION_REQUIRED') from None
        def remember(current):
            if current.get('execution_id') not in (None,receipt['execution_id']) or current.get('schedule_id') not in (None,receipt['schedule_id']):
                raise HTTPException(409,'REVIEW_SCHEDULE_CONFLICT')
            current.update(execution_id=receipt['execution_id'],schedule_id=receipt['schedule_id'],schedule_status=receipt['status'])
            if current['state'] in ('AWAITING_ORIGINAL','PREPARED','SCHEDULED'):
                current['state']={'DISPATCHED':'QUEUED'}.get(receipt['status'],receipt['status'])
            finish_setup(workspace, current, setup)
        task=workspace.state.mutate(tid,remember)
        return workspace.public(projected_schedule(workspace,request,task))
