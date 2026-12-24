"""AF/HCO workbook preparation and non-official browser comparisons."""
from time import time
from datetime import datetime, timedelta, timezone
from dataclasses import asdict
import re
from hashlib import sha256
from pathlib import Path
from io import BytesIO
from shutil import copyfileobj
from zipfile import BadZipFile, ZipFile
from tempfile import TemporaryDirectory
from typing import Annotated, Literal

from fastapi import HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import UploadFile

from .file_archive import AF_HCO_SOURCE_EXPANDED_BYTES, MAX_FILE_BYTES, original_file_limit
from .platform import digest, canonical
from .stop_proof import strict_json
from .anf_evidence import ReviewEvidence, evaluate_evidence
from .anf_periods import check_periods, preview_periods


class Inspection(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)


ActivityID = Annotated[str, Field(pattern=r'^P[0-9]+$', max_length=80)]
ProductCode = Annotated[str, Field(pattern=r'^[^#\s\p{Cc}][^\s\p{Cc}]*$', max_length=128)]
PageCodes = Annotated[list[ProductCode], Field(min_length=1, max_length=100)]


class BrowserPage(BaseModel, extra='forbid', strict=True):
    number: int = Field(ge=1, le=10000)
    codes: PageCodes


class BrowserCapture(BaseModel, extra='forbid', strict=True):
    evidence: ReviewEvidence | None = None
    brand: Literal['ANF', 'HCO']
    shop_id: Literal['ANF0S01', 'HCO0S01']
    activity_id: ActivityID
    total: int = Field(ge=1, le=100000)
    pages: list[BrowserPage] = Field(min_length=1, max_length=10000)
    first_codes: PageCodes
    last_codes: PageCodes

    def verified_codes(self):
        width = len(self.pages[0].codes)
        if self.first_codes != self.pages[0].codes or self.last_codes != self.pages[-1].codes:
            raise HTTPException(409, 'BROWSER_CAPTURE_INCOMPLETE')
        seen, codes = set(), []
        for number, page in enumerate(self.pages, 1):
            fingerprint = tuple(page.codes)
            if (page.number != number or fingerprint in seen
                    or len(page.codes) != min(width, self.total - len(codes))):
                raise HTTPException(409, 'BROWSER_CAPTURE_INCOMPLETE')
            seen.add(fingerprint)
            codes.extend(page.codes)
        if len(codes) != self.total:
            raise HTTPException(409, 'BROWSER_CAPTURE_INCOMPLETE')
        return codes


class BrowserPreview(BaseModel, extra='forbid', strict=True):
    preparation_id: str = Field(pattern=r'^[A-Za-z0-9_-]{1,128}$')
    preview_sha256: str = Field(pattern=r'^[a-f0-9]{64}$')


class JobBinding(BrowserPreview):
    activity_id: ActivityID


class BrowserComparison(JobBinding):
    capture: BrowserCapture


class CreateJob(JobBinding):
    task_name: str = Field(min_length=1, max_length=90, pattern=r'^[^\p{Cc}]+$')


class RegisterJob(BaseModel, extra='forbid', strict=True):
    preparation_id: str = Field(pattern=r'^[A-Za-z0-9_-]{1,128}$')
    execution_id: str = Field(pattern=r'^[A-Za-z0-9_-]{1,128}$')
    task_name: str = Field(min_length=1, max_length=90, pattern=r'^[^\p{Cc}]+$')


class ClaimedJob(JobBinding):
    claim_id: str = Field(pattern=r'^[a-f0-9]{32}$')


class ProgressJob(ClaimedJob):
    stage: Literal['CHECK_LOGIN', 'LOGIN_REQUIRED', 'SHOP', 'ACTIVITY', 'READ', 'VERIFY', 'FAILED']
    read: int | None = Field(default=None, ge=0, le=100000)
    total: int | None = Field(default=None, ge=0, le=100000)


class FinishJob(ClaimedJob):
    capture: BrowserCapture


JOB_MODELS = dict(register=RegisterJob, create=CreateJob, claim=ClaimedJob, progress=ProgressJob, finish=FinishJob,
                  fail=ProgressJob, cancel=JobBinding, resume=JobBinding)
QUEUE_TIMEOUT = 20 * 60
HEARTBEAT_TIMEOUT = 90
MAX_PREPARATION_BYTES = 12 * 1024**2


def browser_response(data):
    return Response(canonical(data), media_type='application/json', headers={'Cache-Control': 'no-store'})


def job_view(job):
    from .pilot_state import BROWSER_JOB_FIELDS
    view = {k: job[k] for k in BROWSER_JOB_FIELDS if k != 'expires_at'}
    if 'execution_id' in job:
        view['execution_id'] = job['execution_id']
    if job['status'] in ('RUNNING', 'QUEUED') and job['expires_at'] <= time():
        view.update(status='FAILED', stage='FAILED')
    if 'result' in job:
        view['result'] = job['result']
    return view


def compare_capture(scope, body, entry):
    capture = body.capture
    if (scope['brand'] != capture.brand or scope['shop_id'] != capture.shop_id
            or body.activity_id != capture.activity_id):
        raise HTTPException(409, 'BROWSER_CAPTURE_MISMATCH')
    codes = capture.verified_codes()
    # Job pages enumerate SPUs. A repeated code can mask a skipped row even
    # when the count and boundary pages agree. Legacy previews report repeats.
    if isinstance(body, FinishJob) and len(set(codes)) != capture.total:
        raise HTTPException(409, 'BROWSER_CAPTURE_INCOMPLETE')
    sheets = compare_preview(entry, codes)
    result = dict(activity_id=body.activity_id, preview_sha256=body.preview_sha256,
                  total=capture.total, sheets=sheets, label_status='NOT_CHECKED', official=False)
    if capture.evidence is not None:
        if not isinstance(body, FinishJob):
            raise HTTPException(422, 'INVALID_BROWSER_CAPTURE')
        if capture.evidence.scan:
            if capture.evidence.scan[0].shop != capture.shop_id:
                raise HTTPException(409, 'BROWSER_CAPTURE_MISMATCH')
            # A small scan can repeat every target SPU for many storewide promotions.
            # Check that lower bound before serializing the complete task.
            storewide = sum(peer.all_products for peer in capture.evidence.peers)
            if storewide and storewide * len(canonical(codes)) > MAX_PREPARATION_BYTES:
                raise HTTPException(413, 'WORKBOOK_PREPARATION_TOO_LARGE')
        try:
            result['review'] = evaluate_evidence(capture.evidence, body.activity_id, codes)
            rows = entry['parsed']
            if entry['selection'].get('baseline_sheet'):
                rows = rows[:-1]
            if any(any(row.get('periods') or ()) for row in rows):
                result['review']['period_check'] = check_periods(rows, codes, capture.evidence.target)
        except ValueError:
            raise HTTPException(409, 'BROWSER_CAPTURE_MISMATCH') from None
    return result


def transition_job(task, action, body, entry):
    job = task.get('_browser_job')
    binding = dict(preparation_id=body.preparation_id, preview_sha256=body.preview_sha256,
                   activity_id=body.activity_id)
    if job and any(job[k] != v for k, v in binding.items()):
        raise HTTPException(409, 'BROWSER_JOB_CONFLICT')
    if action == 'create':
        if body.task_name != body.task_name.strip():
            raise HTTPException(422, 'INVALID_BROWSER_JOB')
        if job and job['task_name'] != body.task_name:
            raise HTTPException(409, 'BROWSER_JOB_CONFLICT')
        if not job:
            task['_browser_job'] = dict(**binding, brand=task['brand'], task_name=body.task_name,
                                        status='QUEUED', stage='QUEUED', read=0, total=0,
                                        expires_at=int(time()) + QUEUE_TIMEOUT)
        return
    if not job:
        raise HTTPException(404, 'BROWSER_JOB_NOT_FOUND')
    status = job_view(job)['status']
    if action == 'cancel':
        if status == 'CANCELLED':
            return
        if status not in ('QUEUED', 'RUNNING'):
            raise HTTPException(409, 'BROWSER_JOB_NOT_CANCELLABLE')
        job.pop('claim_digest', None)
        job.update(status='CANCELLED', stage='CANCELLED', expires_at=0)
        return
    if action == 'resume':
        if status == 'QUEUED' and job.get('failed_attempts'):
            return
        if status != 'FAILED':
            raise HTTPException(409, 'BROWSER_JOB_NOT_RESUMABLE')
        # Keep the failed attempt private. Its old claim must not be able to
        # reclaim the same preparation after a delayed request arrives.
        job.setdefault('failed_attempts', []).append(dict(
            stage=job['stage'], read=job['read'], total=job['total'],
            claim_digest=job.pop('claim_digest', None), resumed_at=int(time())))
        job.update(status='QUEUED', stage='QUEUED', read=0, total=0,
                   expires_at=int(time()) + QUEUE_TIMEOUT)
        return
    if action == 'claim':
        claim_digest = digest(body.claim_id)
        if status == 'RUNNING' and job['claim_digest'] == claim_digest:
            return
        if status != 'QUEUED' or any(attempt['claim_digest'] == claim_digest
                                    for attempt in job.get('failed_attempts', ())):
            raise HTTPException(409, 'BROWSER_JOB_ALREADY_CLAIMED')
        job.update(status='RUNNING', stage='CHECK_LOGIN', claim_digest=claim_digest, claimed_at=int(time()),
                   expires_at=int(time()) + HEARTBEAT_TIMEOUT)
        return
    if job.get('claim_digest') != digest(body.claim_id):
        raise HTTPException(409, 'BROWSER_JOB_CLAIM_MISMATCH')
    if status == 'COMPLETED' and action == 'finish' and job['capture_digest'] == digest(body.capture.model_dump(exclude_none=True)):
        return
    if job['status'] == 'FAILED' and action == 'fail':
        return
    if status != 'RUNNING':
        raise HTTPException(409, 'BROWSER_JOB_NOT_RUNNING')
    if action == 'finish':
        if job['total'] and body.capture.total != job['total']:
            raise HTTPException(409, 'BROWSER_CAPTURE_MISMATCH')
        evidence = body.capture.evidence
        if evidence and evidence.checked_at:
            local = datetime.fromisoformat(evidence.checked_at).replace(tzinfo=timezone(timedelta(hours=8)))
            started = local.timestamp()
            now = time()
            if (started < job.get('claimed_at', now) - HEARTBEAT_TIMEOUT
                    or started + evidence.elapsed_ms / 1000 > now + HEARTBEAT_TIMEOUT):
                raise HTTPException(409, 'BROWSER_CAPTURE_MISMATCH')
        result = compare_capture(task, body, entry)
        job.update(status='COMPLETED', stage='COMPLETED', total=body.capture.total,
                   read=body.capture.total, capture_digest=digest(body.capture.model_dump(exclude_none=True)),
                   result=strict_json(canonical(result)))
        return
    if ((body.stage == 'FAILED') != (action == 'fail') or
            (body.read is None) != (body.total is None)):
        raise HTTPException(422, 'INVALID_BROWSER_PROGRESS')
    if body.read is not None:
        if (body.read > body.total or body.read < job['read']
                or job['total'] and body.total != job['total']):
            raise HTTPException(409, 'BROWSER_PROGRESS_CONFLICT')
        job.update(read=body.read, total=body.total)
    job['stage'] = body.stage
    if action == 'fail':
        job['status'] = 'FAILED'
    else:
        job['expires_at'] = int(time()) + HEARTBEAT_TIMEOUT



def read_view_parts(data, limit):
    from .bape_routes import validate_source_archive
    expanded = AF_HCO_SOURCE_EXPANDED_BYTES if limit > MAX_FILE_BYTES else 80 * 1024**2
    try:
        validate_source_archive(data, max_bytes=limit, max_expanded_bytes=expanded)
    except HTTPException as err:
        if err.status_code == 422 and err.detail == 'BAPE_INVALID_WORKBOOK':
            raise HTTPException(422, dict(code='INVALID_WORKBOOK', message='请上传可打开的 .xlsx 工作簿。')) from None
        if err.status_code != 413 or limit <= MAX_FILE_BYTES or len(data) > limit:
            raise
        # Excel can cache remote workbooks and pivot rows. Never decompress those
        # parts for the read-only view. Archive and hash the exact upload separately.
        try:
            with ZipFile(BytesIO(data)) as source:
                entries = source.infolist()
                if len(entries) > 2000 or len(set(source.namelist())) != len(entries):
                    raise err
                kept = [item for item in entries if not re.fullmatch(
                    r'xl/(?:externalLinks/externalLink|pivotCache/pivotCacheRecords)[1-9][0-9]*\.xml', item.filename)]
                size = sum(item.file_size for item in kept)
                if size > expanded or sum(item.file_size for item in entries) - size > 64 * 1024**2:
                    raise err
                return [item.filename for item in kept]
        except (BadZipFile, ValueError):
            raise HTTPException(422, dict(code='INVALID_WORKBOOK', message='请上传可打开的 .xlsx 工作簿。')) from None
    return None


def write_read_view(path, data, parts):
    if parts is None:
        path.write_bytes(data)
        return
    try:
        with ZipFile(BytesIO(data)) as source, ZipFile(path, 'w') as view:
            for name in parts:
                with source.open(name) as src, view.open(name, 'w') as dest:
                    copyfileobj(src, dest)
    except (BadZipFile, ValueError, RuntimeError, EOFError):
        raise HTTPException(422, dict(code='INVALID_WORKBOOK', message='无法读取工作簿，请另存为 Excel 工作簿后再上传。')) from None


def preview_digest(task, scope, selection, parsed, header_row=None):
    return digest(dict(task_id=task['task_id'], employee_id=task['employee_id'], scope=scope,
                       standard_sha256=task['standard_sha256'], selection=selection, parsed=parsed,
                       **({'header_row': header_row} if header_row is not None else {}),
                       rule_version='af-hco-review-rules-v1'))


def valid_preview(task, scope, entries, expected):
    if len(entries) != 1:
        return False
    entry = entries[0]
    return preview_digest(task, scope, entry['selection'], entry['parsed'], entry['result'].get('header_row')) == expected


def compare_preview(entry, codes):
    from .tools.anf.anf.domain import compare_products, compare_stage_products

    selection, rows = entry['selection'], entry['parsed']
    baseline = selection.get('baseline_sheet')
    if [row['sheet_name'] for row in rows] != selection['sheets'] + ([baseline] if baseline else []):
        raise HTTPException(409, 'PREVIEW_BINDING_MISMATCH')
    sheets = []
    size = 0
    for row in (rows[:-1] if baseline else rows):
        if baseline:
            result = compare_stage_products(row['sheet_name'], baseline, rows[-1]['codes'],
                                            row['codes'], row['new_codes'], codes)
        else:
            result = compare_products(row['sheet_name'], row['codes'], codes)
        # A large capture can repeat its entire difference list across many sheets.
        # Reject an oversized response as a whole instead of dropping differences.
        size += len(canonical(result))
        if size > 16 * 1024**2:
            raise HTTPException(413, 'BROWSER_COMPARISON_TOO_LARGE')
        sheets.append(result)
    return sheets


def browser_scope(scope):
    from .pilot import AF_HCO_PROFILE_SCOPES
    if (scope['brand_id'], scope['shop_id']) != AF_HCO_PROFILE_SCOPES.get(scope['brand']):
        raise HTTPException(409, 'BROWSER_CAPTURE_MISMATCH')

def checked_entry(workspace, task, owner, scope, ref, *, formal=False):
    from .pilot import af_hco_review_task
    if (not af_hco_review_task(task) or task['employee_id'] != owner
            or task['task_id'] != ref.preparation_id or not task.get('_preparation_key')
            or any(task.get(k) != v for k, v in scope.items())):
        raise HTTPException(404, 'TASK_NOT_FOUND')
    if formal:
        if (task.get('preparation_state') != 'FROZEN' or task.get('execution_device') != 'browser'
                or not task.get('execution_id') or task['parameters'].get('activity_id') != ref.activity_id):
            raise HTTPException(409, 'BROWSER_JOB_CONFLICT')
    elif task.get('preparation_state') != 'DRAFT':
        raise HTTPException(409, 'PREPARATION_ALREADY_FROZEN')
    if workspace.state.snapshot(task)['inputs']['state'] != 'VERIFIED':
        raise HTTPException(409, 'ORIGINAL_RECEIPT_REQUIRED')
    entries = [v for v in task.get('_preparation_results', {}).values()
               if v['result'].get('preview_sha256') == ref.preview_sha256 and v.get('parsed')]
    if not valid_preview(task, scope, entries, ref.preview_sha256):
        raise HTTPException(409, 'PREVIEW_BINDING_MISMATCH')
    return entries[0]

def register_browser(workspace, current, owner, scope, body):
    if (current.get('execution_device') != 'browser' or body.execution_id != current.get('execution_id')
            or current.get('preparation_state') != 'FROZEN' or not current.get('dispatch_issued_at')
            or current.get('scheduled_for') and not current.get('schedule_id')):
        raise HTTPException(409, 'BROWSER_JOB_CONFLICT')
    job = current.get('_browser_job')
    if job and job.get('execution_id') != body.execution_id:
        raise HTTPException(409, 'BROWSER_JOB_CONFLICT')
    if not job and current['state'] not in ('QUEUED', 'SCHEDULED'):
        raise HTTPException(409, 'BROWSER_JOB_CONFLICT')
    previews = current.get('_preparation_results', {})
    if len(previews) != 1:
        raise HTTPException(409, 'PREVIEW_BINDING_MISMATCH')
    binding = CreateJob(preparation_id=body.preparation_id, preview_sha256=next(iter(previews)),
                        activity_id=current['parameters']['activity_id'], task_name=body.task_name)
    entry = checked_entry(workspace, current, owner, scope, binding, formal=True)
    transition_job(current, 'create', binding, entry)
    if not job:
        # Keep the queue alive until the same deadline as CoreReviewDevices.envelope.
        start = current.get('scheduled_for') or current['dispatch_issued_at']
        current['_browser_job'].update(execution_id=body.execution_id,
            expires_at=int(datetime.fromisoformat(start.replace('Z', '+00:00')).timestamp()) + 7200)

class BrowserNotification(BaseModel, extra='forbid', strict=True):
    enabled: Literal[True]
    kind: Literal['person', 'group']
    recipient_id: str = Field(max_length=64)
    include_result: Literal[True] = None
    additional_recipient_ids: list[Annotated[str, Field(max_length=64)]] = Field(default_factory=list, max_length=19)
    remind_at: str = Field(default=None, max_length=64)


class BrowserSetup(BaseModel, extra='forbid', strict=True):
    display_name: str = Field(min_length=1, max_length=90, pattern=r'^[^\p{Cc}]+$')
    notification: BrowserNotification | None


class BrowserDispatch(BaseModel, extra='forbid', strict=True):
    browser_setup: BrowserSetup


def authorize_setup(workspace, request, task, setup):
    if setup is None:
        if task.get('_browser_setup_digest'):
            raise HTTPException(409, 'BROWSER_JOB_CONFLICT')
        if task.get('execution_device') == 'browser' and not task.get('execution_id'):
            raise HTTPException(409, 'BROWSER_SETUP_REQUIRED')
        return
    from .pilot import af_hco_review_task
    if (not af_hco_review_task(task) or task.get('execution_device') != 'browser'
            or task.get('preparation_state') != 'FROZEN' or setup.display_name != setup.display_name.strip()):
        raise HTTPException(409, 'BROWSER_JOB_CONFLICT')
    browser_scope(task)
    for action in ('view', 'file.upload'):
        workspace.owned(request, task['task_id'], action)


def setup_deadline(task):
    start = task.get('scheduled_for') or task['dispatch_issued_at']
    return datetime.fromisoformat(start.replace('Z', '+00:00')).timestamp() + 7200


def expired_setup(workspace, request, task):
    # The deadline alone cannot settle an unknown write. Only an authorized,
    # matching Core receipt (or proven absence) can release a local journal.
    if (not task.get('_browser_setup_digest') or task.get('execution_id') or task.get('_browser_job')
            or task.get('_schedule_attempted') is False or setup_deadline(task) > time()):
        return False
    devices = workspace.authority.devices(task['brand_id'], task['application_id'])
    with devices.session(request) as client:
        response = client.get('my-review-executions/' + task['task_id'], params={
            'brand_id': task['brand_id'], 'application_id': task['application_id']})
        try:
            data = response.json()
            if response.status_code == 404:
                return data['error']['code'] == 'RESOURCE_NOT_FOUND'
            return (response.status_code == 200 and data['task_id'] == task['task_id']
                    and data['source_application'] == 'ops-p4-review'
                    and isinstance(data['execution_id'], str) and bool(data['execution_id'])
                    and data['dispatch_state'] == 'EXPIRED')
        except (KeyError, TypeError, ValueError):
            return False


def bind_setup(task, setup, *, correcting=False):
    previous = task.get('_browser_setup_digest')
    if setup is None:
        if previous:
            raise HTTPException(409, 'BROWSER_JOB_CONFLICT')
        return
    # Match Go encoding/json's HTML and JavaScript escapes in the Core binding.
    encoded = canonical(setup.model_dump(exclude_unset=True))
    for char in '<>&\u2028\u2029':
        encoded = encoded.replace(char.encode(), ('\\u%04x' % ord(char)).encode())
    signature = sha256(encoded).hexdigest()
    if previous and not task.get('execution_id') and not correcting:
        if setup_deadline(task) <= time():
            raise HTTPException(409, 'BROWSER_JOB_EXPIRED')
    if previous != signature and (task.get('dispatch_issued_at') or task.get('execution_id')):
        if not (correcting and previous and not task.get('execution_id') and task.get('_schedule_attempted') is False):
            raise HTTPException(409, 'BROWSER_JOB_CONFLICT')
    task['_browser_setup_digest'] = signature


def finish_setup(workspace, task, setup):
    if setup is None:
        return
    bind_setup(task, setup)
    if task.get('_browser_job') or task['state'] in ('CANCELLED', 'BLOCKED'):
        return
    scope = {k: task[k] for k in ('brand_id', 'application_id', 'brand', 'shop_id')}
    body = RegisterJob(preparation_id=task['task_id'], execution_id=task['execution_id'], task_name=setup.display_name)
    register_browser(workspace, task, task['employee_id'], scope, body)


def inspect_workbook(*args, **kwargs):
    from .tools.anf.anf.workbooks import inspect_workbook as inspect
    return inspect(*args, **kwargs)


def read_selected_sheets(*args, **kwargs):
    from .tools.anf.anf.workbooks import read_selected_sheets as read
    return read(*args, **kwargs)


def register_anf_preparation(app, workspace, Sheet):
    from .tools.anf.anf.domain import ReviewError, compare_stage_products
    from .tools.anf.anf.workbooks import (
        ColumnFilter, SheetFilter, SheetProducts, read_filter_values,
    )

    # Reuse the existing request model to keep filter column semantics identical.
    class FilterValues(Sheet):
        column_index: int = Field(ge=0)

    class Preview(BaseModel):
        model_config = ConfigDict(extra='forbid', strict=True)
        sheets: list[str] = Field(min_length=1, max_length=255)
        baseline_sheet: str | None = None
        filters: list[Sheet] = Field(default_factory=list)

    def scope_for(request, brand_id, application_id, shop_id):
        identities = [workspace.employee(request, brand_id, application_id, shop_id, 'anf', action)
                      for action in ('view', 'execute', 'file.upload')]
        if len(set(identities)) != 1:
            raise HTTPException(403, 'PERMISSION_DENIED')
        row = workspace.scopes[(brand_id, application_id, shop_id)]
        return identities[0], dict(brand_id=brand_id, application_id=application_id,
                                   shop_id=shop_id, brand=row['brand'])

    def query_scope(request, *, lookup=False):
        names = {'brand_id', 'application_id', 'shop_id'}
        if lookup:
            names.add('idempotency_key')
        if len(request.query_params.multi_items()) != len(names) or set(request.query_params) != names:
            raise HTTPException(422, 'INVALID_WORKBOOK_SCOPE')
        if any(not request.query_params[name] or len(request.query_params[name]) > 160 for name in names):
            raise HTTPException(422, 'INVALID_WORKBOOK_SCOPE')
        return scope_for(request, *(request.query_params[name] for name in ('brand_id', 'application_id', 'shop_id')))

    def filter_config(item):
        return SheetFilter(item.sheet_name, tuple(item.price_flags), tuple(
            ColumnFilter(rule.column_index, tuple(rule.values)) for rule in item.columns
        ))

    async def upload(request, operation, persistent=False):
        owner, scope = await run_in_threadpool(query_scope, request)
        max_bytes = original_file_limit(scope)
        raw = bytearray()
        async for chunk in request.stream():
            if len(raw) + len(chunk) > max_bytes + 65536:
                raise HTTPException(413, 'FILE_SIZE_LIMIT')
            raw.extend(chunk)
        sent = False
        async def receive():
            nonlocal sent
            if sent:
                return {'type': 'http.disconnect'}
            sent = True
            return {'type': 'http.request', 'body': bytes(raw), 'more_body': False}
        multipart = Request(request.scope, receive=receive)
        async with multipart.form(max_files=1, max_fields=1) as form:
            if len(form.multi_items()) != 2 or set(form.keys()) != {'selection', 'file'}:
                raise HTTPException(422, 'INVALID_WORKBOOK_FORM')
            file, selection = form['file'], form['selection']
            if not isinstance(file, UploadFile) or not isinstance(selection, str) or len(selection) > 65536:
                raise HTTPException(422, 'INVALID_WORKBOOK_FORM')
            name = file.filename or ''
            if not name.lower().endswith('.xlsx') or len(name) > 180 or any(c in name for c in '/\\') or any(ord(c) < 32 for c in name):
                raise HTTPException(422, 'INVALID_ARTIFACT_NAME')
            data = await file.read(max_bytes + 1)
            if len(data) > max_bytes:
                raise HTTPException(413, 'FILE_SIZE_LIMIT')
            if not data:
                raise HTTPException(422, 'EMPTY_ARTIFACT')
            try:
                selected = {'inspect': Inspection, 'values': FilterValues, 'preview': Preview}[operation].model_validate(strict_json(selection))
            except (ValueError, TypeError, ValidationError, RecursionError):
                raise HTTPException(422, 'INVALID_WORKBOOK_SELECTION') from None
            if persistent:
                return await run_in_threadpool(save_original, request, owner, scope, data, name)
            return await run_in_threadpool(prepare, data, name, scope, selected, operation)

    def read_preparation(path, data, name, scope, selection, operation, capture=None, header_row=None):
        result = dict(scope=scope, standard_sha256=sha256(data).hexdigest(), file_name=name, file_size=len(data))
        if header_row is not None:
            result['header_row'] = header_row
        if operation == 'inspect':
            result['sheets'] = inspect_workbook(path, brand=scope['brand'], header_row=header_row)
        elif operation == 'values':
            result.update(read_filter_values(path, selection.sheet_name, selection.column_index,
                                             scope['brand'], filter_config(selection), header_row=header_row))
        else:
            baseline = selection.baseline_sheet
            if baseline in selection.sheets:
                raise ReviewError('累计基准必须为另一个工作表')
            configs = tuple(filter_config(item) for item in selection.filters)
            names = selection.sheets + ([baseline] if baseline else [])
            parsed = read_selected_sheets(path, names, scope['brand'],
                                          selection.sheets if baseline else None, configs, header_row=header_row)
            if baseline:
                for row in parsed[:-1]:
                    compare_stage_products(row.sheet_name, parsed[-1].sheet_name, parsed[-1].codes,
                                           row.codes, row.new_codes, [])
            result['sheets'] = [dict(sheet_name=row.sheet_name, data_rows=row.data_rows,
                brand_rows=row.brand_rows, periods=preview_periods(row),
                matched_rows=len(row.codes), unique_count=len(set(row.codes)), price_flags=row.price_flags,
                applied_filters=row.applied_filters, is_baseline=row.sheet_name == baseline) for row in parsed]
            result['additive_checked'] = bool(baseline)
            if capture is not None:
                capture.extend(asdict(row) for row in parsed)
        return result

    def prepare(data, name, scope, selection, operation, capture=None, header_row=None):
        parts = read_view_parts(data, original_file_limit(scope))
        failure = None
        try:
            with TemporaryDirectory(prefix='ops-p4-anf-preview-') as folder:
                path = Path(folder) / 'source.xlsx'
                write_read_view(path, data, parts)
                try:
                    result = read_preparation(path, data, name, scope, selection, operation, capture, header_row)
                except ReviewError as error:
                    # Release parser traceback/ZIP readers before Windows removes the source.
                    failure = str(error)
            if failure is not None:
                raise HTTPException(422, dict(code='INVALID_WORKBOOK', message=failure))
            return result
        except OSError:
            raise HTTPException(503, 'WORKBOOK_PREPARATION_UNAVAILABLE') from None

    def preparation_key(request):
        key = request.headers.get('idempotency-key', '')
        if not re.fullmatch(r'[A-Za-z0-9_-]{1,160}', key):
            raise HTTPException(422, 'INVALID_PREPARATION_KEY')
        return key

    def preparation_ref(task):
        return dict(task_id=task['task_id'], key=task['_preparation_key'], employee_id=task['employee_id'],
                    original_state=workspace.state.snapshot(task)['inputs']['state'])

    def preparation_task(request, tid, owner, scope):
        if not isinstance(tid, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', tid):
            raise HTTPException(422, 'INVALID_PREPARATION_ID')
        task = workspace.owned(request, tid, 'execute')
        if (task['employee_id'] != owner or any(task.get(k) != scope[k] for k in scope)
                or not task.get('_preparation_key')):
            raise HTTPException(404, 'TASK_NOT_FOUND')
        return task

    def bounded(task):
        if len(canonical({'task': {k:v for k,v in task.items() if k not in ('revision', '_pilot_archive')},
                          'archive': task.get('_pilot_archive', {})})) > MAX_PREPARATION_BYTES:
            raise HTTPException(413, 'WORKBOOK_PREPARATION_TOO_LARGE')

    def recover_archive(task):
        from .core_files import FileArchiveError, ServiceFileArchive
        files = ServiceFileArchive(workspace.service)
        class ReceiptOnly:
            def recover(self, current, item):
                return files.recover(current, item)
            def archive(self, current, item, content):
                # The local test storage can retain original bytes; recovery still must not upload.
                found = self.recover(current, item)
                if found is None:
                    raise FileArchiveError('FILE_RESUBMISSION_REQUIRED')
                return found
        workspace.state.retry(task, ReceiptOnly())

    def save_original(request, owner, scope, data, name):
        from .file_archive import ArchiveFile
        from .pilot import XLSX
        key = preparation_key(request)
        fingerprint = sha256(data).hexdigest()
        lookup = digest([scope['brand_id'], scope['application_id'], scope['shop_id'], key])
        existing = workspace.state.find(owner, lookup, (scope['brand_id'], scope['application_id']))
        if existing:
            if (existing.get('_preparation_key') != key or existing['shop_id'] != scope['shop_id']
                    or existing['standard_sha256'] != fingerprint or existing.get('_original_name') != name):
                raise HTTPException(409, 'IDEMPOTENCY_CONFLICT')
            phase = workspace.state.snapshot(existing)['inputs']['state']
            if phase == 'NOT_STAGED':
                # The authoritative task proves no archive operation was reserved.
                workspace.authority.bind(request, existing)
                workspace.stage(existing, 'inputs', existing['task_id'],
                                ArchiveFile('original', 'frozen_plan_source', name, XLSX, data))
                existing = workspace.require_tool(existing['task_id'])
            elif phase == 'PENDING':
                # An unknown upload is reconciled through its original operation, never re-uploaded.
                recover_archive(existing)
                existing = workspace.require_tool(existing['task_id'])
            if workspace.state.snapshot(existing)['inputs']['state'] != 'VERIFIED':
                raise HTTPException(503, 'ORIGINAL_RECEIPT_PENDING')
            return {**existing['_inspection'], 'preparation': preparation_ref(existing),
                    **({'browser_job': True} if existing.get('_browser_job') and existing.get('preparation_state') == 'DRAFT' else {})}
        inspection = prepare(data, name, scope, Inspection(), 'inspect')
        fields = dict(**scope, tool='anf', operation='activity_review', standard_sha256=fingerprint,
                      parameters={}, pilot=1, execution_contract='af-hco-review-v1',
                      preparation_state='DRAFT', _preparation_key=key, _original_name=name, _inspection=inspection)
        bounded(fields)
        task = workspace.state.create(owner, lookup, fields)
        workspace.authority.bind(request, task)
        snapshot = workspace.stage(task, 'inputs', task['task_id'],
                                   ArchiveFile('original', 'frozen_plan_source', name, XLSX, data))
        if snapshot['inputs']['state'] != 'VERIFIED':
            raise HTTPException(503, 'ORIGINAL_RECEIPT_PENDING')
        task = workspace.require_tool(task['task_id'])
        return {**task['_inspection'], 'preparation': preparation_ref(task)}

    def original_bytes(task):
        from .core_files import file_scope
        phase = workspace.state.snapshot(task)['inputs']
        if phase['state'] != 'VERIFIED' or len(phase['files']) != 1:
            raise HTTPException(409, 'ORIGINAL_RECEIPT_REQUIRED')
        item = phase['files'][0]
        return workspace.service.read_original(file_scope(task), item['operation_id'],
                    expected_size=item['size'], expected_sha256=task['standard_sha256'])

    async def stored_prepare(request, operation):
        owner, scope = await run_in_threadpool(query_scope, request)
        raw = bytearray()
        async for chunk in request.stream():
            if len(raw)+len(chunk) > 131072:
                raise HTTPException(413, 'WORKBOOK_SELECTION_TOO_LARGE')
            raw.extend(chunk)
        try:
            body = strict_json(raw)
            if not isinstance(body, dict) or set(body) - {'header_row'} != {'preparation_id', 'selection'}:
                raise ValueError()
            header_row = body.get('header_row')
            if 'header_row' in body and (type(header_row) is not int or not 1 <= header_row <= 1048576):
                raise ValueError()
            selected = {'inspect': Inspection, 'values': FilterValues, 'preview': Preview}[operation].model_validate(body['selection'])
        except (ValueError, TypeError, ValidationError, RecursionError):
            raise HTTPException(422, 'INVALID_WORKBOOK_SELECTION') from None
        return await run_in_threadpool(stored_result, request, owner, scope, body['preparation_id'], selected, operation, header_row)

    def stored_result(request, owner, scope, tid, selected, operation, header_row):
        task = preparation_task(request, tid, owner, scope)
        if task.get('preparation_state') != 'DRAFT':
            raise HTTPException(409, 'PREPARATION_ALREADY_FROZEN')
        if operation == 'inspect':
            if task.get('_browser_job'):
                raise HTTPException(409, 'BROWSER_JOB_CONFLICT')
            return prepare(original_bytes(task), task['_original_name'], scope, selected, operation, header_row=header_row)
        signature = digest(dict(operation=operation, selection=selected.model_dump(), standard_sha256=task['standard_sha256'],
                                **({'header_row': header_row} if header_row is not None else {})))
        previous = task.get('_preparation_results', {}).get(signature)
        if previous:
            return previous['result']
        captured = []
        result = prepare(original_bytes(task), task['_original_name'], scope, selected, operation, captured, header_row)
        if operation == 'preview':
            result['preview_sha256'] = preview_digest(task, scope, selected.model_dump(), captured, header_row)
        # Match Core's JSON wire form before its strict committed-payload readback.
        entry = strict_json(canonical(dict(result=result, selection=selected.model_dump(), parsed=captured)))
        def record(current):
            if current.get('preparation_state') != 'DRAFT':
                raise HTTPException(409, 'PREPARATION_ALREADY_FROZEN')
            if current.get('_browser_job'):
                raise HTTPException(409, 'BROWSER_JOB_CONFLICT')
            # Issued previews remain usable by other tabs until this task freezes.
            # A new result over the workspace limit rolls back without erasing old previews.
            results = dict(current.get('_preparation_results', {}))
            if operation == 'values':
                results = {k:v for k,v in results.items() if v.get('parsed')}
            results[signature] = entry
            current['_preparation_results'] = results
            bounded(current)
        workspace.state.mutate(tid, record)
        return result

    def authorized_preview(request, owner, scope, ref):
        browser_scope(scope)
        task = preparation_task(request, ref.preparation_id, owner, scope)
        return checked_entry(workspace, task, owner, scope, ref)

    def job_action(request, allowed):
        headers = request.headers.getlist('x-anf-job')
        if 'x-anf-claim' in request.headers and (request.method != 'GET' or headers != ['get']):
            raise HTTPException(422, 'INVALID_BROWSER_JOB')
        if not headers:
            return None
        if len(headers) != 1 or headers[0] not in allowed:
            raise HTTPException(422, 'INVALID_BROWSER_JOB')
        return headers[0]

    def scheduled_view(request, owner, scope, job, task=None):
        view = job_view(job)
        # A cancelled schedule never dispatched. Its stored job can still be
        # QUEUED after the local execution deadline, so read the receipt first.
        if job['status'] != 'QUEUED' or not (task or job).get('scheduled_for'):
            return view
        from .pilot_schedule import projected_schedule
        if task is None:
            task = preparation_task(request, job['preparation_id'], owner, scope)
        if (task.get('execution_device') != 'browser' or task.get('execution_id') != job.get('execution_id')
                or not task.get('scheduled_for')):
            raise HTTPException(409, 'BROWSER_JOB_CONFLICT')
        current = projected_schedule(workspace, request, task)
        if current['state'] == 'CANCELLED' or current.get('schedule_status') == 'CANCELLED':
            view.update(status='CANCELLED', stage='CANCELLED')
        elif current['state'] in ('BLOCKED', 'FAILED') or current.get('schedule_status') == 'BLOCKED':
            view.update(status='FAILED', stage='FAILED')
        elif (current.get('schedule_status') != 'DISPATCHED' or current['state'] != 'QUEUED'
              or datetime.fromisoformat(task['scheduled_for'].replace('Z', '+00:00')).timestamp() > time()):
            view['scheduled_for'] = task['scheduled_for']
        return view

    def write_job(request, owner, scope, raw, action):
        browser_scope(scope)
        try:
            body = JOB_MODELS[action].model_validate(strict_json(raw))
        except (ValueError, TypeError, RecursionError):
            raise HTTPException(422, 'INVALID_BROWSER_JOB') from None
        preparation_task(request, body.preparation_id, owner, scope)

        def apply(current):
            # Repeat the binding check on every Core revision retry, so a
            # concurrent employee freeze and a browser claim cannot both win.
            if action == 'register':
                register_browser(workspace, current, owner, scope, body)
            else:
                job = current.get('_browser_job') or {}
                formal = bool(job.get('execution_id'))
                if formal:
                    if job['execution_id'] != current.get('execution_id') or action in ('create','resume'):
                        raise HTTPException(409, 'BROWSER_JOB_CONFLICT')
                    if job['status'] == 'QUEUED':
                        # Before dispatch, the schedule cancellation endpoint owns the plan.
                        # Once queued, Core cancels this exact execution with the workspace.
                        gate = scheduled_view(request, owner, scope, job, current)
                        if gate['status'] != 'QUEUED' or 'scheduled_for' in gate:
                            raise HTTPException(409, 'BROWSER_JOB_NOT_DISPATCHED')
                entry = checked_entry(workspace, current, owner, scope, body, formal=formal)
                transition_job(current, action, body, entry)
                if formal:
                    # The capture is complete, but it does not certify all promotion rules.
                    current['state'] = {'COMPLETED': 'INCOMPLETE', 'LOGIN_REQUIRED': 'WAITING_FOR_USER'}.get(
                        job['stage'], job['status'])
                    if current.get('scheduled_for'):
                        current['schedule_status'] = 'DISPATCHED'
            bounded(current)

        task = workspace.state.mutate(body.preparation_id, apply)
        view = scheduled_view(request, owner, scope, task['_browser_job'], task)
        if action == 'claim':
            view['claim_id'] = body.claim_id
        return browser_response(view)

    @app.get('/api/p4/v1/anf/browser-comparisons')
    def authorize_browser_comparison(request: Request, response: Response):
        owner, scope = query_scope(request)
        action = job_action(request, ('get', 'list'))
        if action:
            browser_scope(scope)
            if action == 'list':
                return browser_response({'jobs': [scheduled_view(request, owner, scope, row) for row in workspace.state.browser_jobs(owner, scope)]})
            ids = request.headers.getlist('x-anf-preparation')
            if len(ids) != 1:
                raise HTTPException(422, 'INVALID_PREPARATION_ID')
            task = preparation_task(request, ids[0], owner, scope)
            job = task.get('_browser_job')
            if not job:
                raise HTTPException(404, 'BROWSER_JOB_NOT_FOUND')
            ref = JobBinding(preparation_id=ids[0], preview_sha256=job['preview_sha256'], activity_id=job['activity_id'])
            if job.get('execution_id') != task.get('execution_id'):
                raise HTTPException(409, 'BROWSER_JOB_CONFLICT')
            checked_entry(workspace, task, owner, scope, ref, formal='execution_id' in job)
            view = scheduled_view(request, owner, scope, job, task)
            claims = request.headers.getlist('x-anf-claim')
            if claims and (len(claims) != 1 or not re.fullmatch(r'[a-f0-9]{32}', claims[0])
                           or view['status'] != 'RUNNING' or job.get('claim_digest') != digest(claims[0])):
                raise HTTPException(409, 'BROWSER_JOB_CLAIM_MISMATCH')
            return browser_response(view)
        try:
            tid, = request.headers.getlist('x-anf-preparation')
            preview, = request.headers.getlist('x-anf-preview')
            ref = BrowserPreview(preparation_id=tid, preview_sha256=preview)
        except ValueError:
            raise HTTPException(422, 'INVALID_BROWSER_PREVIEW') from None
        authorized_preview(request, owner, scope, ref)
        response.headers['Cache-Control'] = 'no-store'
        return dict(authorized=True, brand=scope['brand'], **ref.model_dump())

    def browser_comparison(request, owner, scope, raw):
        try:
            body = BrowserComparison.model_validate(strict_json(raw))
        except (ValueError, TypeError, RecursionError):
            raise HTTPException(422, 'INVALID_BROWSER_CAPTURE') from None
        entry = authorized_preview(request, owner, scope, body)
        return browser_response(compare_capture(scope, body, entry))

    @app.post('/api/p4/v1/anf/browser-comparisons')
    async def compare_browser_products(request: Request):
        owner, scope = await run_in_threadpool(query_scope, request)
        raw = bytearray()
        async for chunk in request.stream():
            if len(raw) + len(chunk) > 4 * 1024**2:
                raise HTTPException(413, 'BROWSER_CAPTURE_TOO_LARGE')
            raw.extend(chunk)
        action = job_action(request, JOB_MODELS)
        if action:
            return await run_in_threadpool(write_job, request, owner, scope, raw, action)
        return await run_in_threadpool(browser_comparison, request, owner, scope, raw)

    @app.post('/api/p4/v1/anf/workbook-preparations')
    async def create_preparation(request: Request):
        preparation_key(request)
        return await upload(request, 'inspect', persistent=True)

    @app.get('/api/p4/v1/anf/workbook-preparations')
    def lookup_preparation(request: Request):
        owner, scope = query_scope(request, lookup=True)
        key = request.query_params['idempotency_key']
        task = workspace.state.find(owner, digest([scope['brand_id'], scope['application_id'], scope['shop_id'], key]),
                                    (scope['brand_id'], scope['application_id']))
        if task is None:
            return dict(status='NOT_FOUND', scope=scope, preparation=None, inspection=None, task=None)
        task = preparation_task(request, task['task_id'], owner, scope)
        if workspace.state.snapshot(task)['inputs']['state'] == 'PENDING':
            recover_archive(task)
            task = workspace.require_tool(task['task_id'])
        marker = {'browser_job': True} if task.get('_browser_job') and task.get('preparation_state') == 'DRAFT' else {}
        return dict(status='FOUND', scope=scope, preparation=preparation_ref(task),
                    inspection={**task['_inspection'], 'preparation': preparation_ref(task), **marker},
                    task=workspace.public(task) if task.get('preparation_state') == 'FROZEN' else None, **marker)

    @app.post('/api/p4/v1/anf/workbook-preparations/{tid}/freeze')
    async def freeze_preparation(tid: str, request: Request):
        owner, scope = await run_in_threadpool(query_scope, request)
        key = preparation_key(request)
        raw = bytearray()
        async for chunk in request.stream():
            if len(raw)+len(chunk) > 131072:
                raise HTTPException(413, 'WORKBOOK_SELECTION_TOO_LARGE')
            raw.extend(chunk)
        try:
            body = strict_json(raw)
            if (not isinstance(body, dict) or set(body) - {'parameters','preview_sha256','execution_device'}
                    or not {'parameters','preview_sha256'} <= set(body)
                    or 'execution_device' in body and body['execution_device'] != 'browser'):
                raise ValueError()
            browser = 'execution_device' in body
            if browser:
                browser_scope(scope)
            from .pilot import AnfPlan
            params = AnfPlan.model_validate(body['parameters']).model_dump(exclude_none=True)
            if params.get('workbook_id') is not None or not isinstance(body['preview_sha256'], str):
                raise ValueError()
        except (ValueError, TypeError, ValidationError, RecursionError):
            raise HTTPException(422, 'INVALID_WORKBOOK_SELECTION') from None
        def freeze():
            from .tools.anf.anf.prepared_input import build_prepared_input
            preparation_task(request, tid, owner, scope)
            frozen_hash = digest({**body, 'parameters': params})
            def apply(current):
                if current.get('_browser_job') and current.get('preparation_state') != 'FROZEN':
                    raise HTTPException(409, 'BROWSER_JOB_CONFLICT')
                if current['_preparation_key'] != key:
                    raise HTTPException(409, 'IDEMPOTENCY_CONFLICT')
                if current.get('preparation_state') == 'FROZEN':
                    if current.get('_freeze_sha256') != frozen_hash:
                        raise HTTPException(409, 'PREPARATION_FREEZE_CONFLICT')
                    return
                if workspace.state.snapshot(current)['inputs']['state'] != 'VERIFIED':
                    raise HTTPException(409, 'ORIGINAL_RECEIPT_REQUIRED')
                selection = {k:v for k,v in params.items() if k in ('sheets', 'baseline_sheet', 'filters')}
                selection.setdefault('baseline_sheet', None)
                entries = [v for v in current.get('_preparation_results', {}).values()
                           if v['result'].get('preview_sha256') == body['preview_sha256'] and v['selection'] == selection]
                if not valid_preview(current, scope, entries, body['preview_sha256']):
                    raise HTTPException(409, 'PREVIEW_BINDING_MISMATCH')
                if not browser and any(not row['price_flags'] or any(row.get('periods') or ())
                                       for row in entries[0]['parsed']):
                    raise HTTPException(422, dict(code='INVALID_WORKBOOK_SELECTION',
                        message='不限价格标记或核对促销生效时间时，请选择浏览器插件执行。'))
                parsed = [SheetProducts(row['sheet_name'], row['data_rows'], tuple(row['codes']),
                    tuple(row['new_codes']) if row['new_codes'] is not None else None,
                    tuple(row['price_flags']), tuple(row['applied_filters'])) for row in entries[0]['parsed']]
                current.update(parameters=params, preparation_state='FROZEN', _freeze_sha256=frozen_hash)
                package = build_prepared_input(current, parsed)
                current.update(_prepared_input=package, prepared_input_sha256=package['sha256'])
                if browser:
                    current['execution_device'] = 'browser'
                    current['_preparation_results'] = {body['preview_sha256']: entries[0]}
                else:
                    current.pop('_preparation_results', None)
                bounded(current)
            task = workspace.state.mutate(tid, apply)
            return workspace.public(task)
        return await run_in_threadpool(freeze)

    @app.post('/api/p4/v1/anf/workbook-inspections')
    async def inspections(request: Request):
        if request.headers.get('content-type', '').split(';')[0] == 'application/json':
            return await stored_prepare(request, 'inspect')
        return await upload(request, 'inspect')

    @app.post('/api/p4/v1/anf/workbook-filter-values')
    async def values(request: Request):
        if request.headers.get('content-type', '').split(';')[0] == 'application/json':
            return await stored_prepare(request, 'values')
        return await upload(request, 'values')

    @app.post('/api/p4/v1/anf/workbook-previews')
    async def previews(request: Request):
        if request.headers.get('content-type', '').split(';')[0] == 'application/json':
            return await stored_prepare(request, 'preview')
        return await upload(request, 'preview')

    @app.get('/api/p4/v1/anf/task-preparations')
    def task_preparations(request: Request):
        owner, scope = query_scope(request, lookup=True)
        brand_id, application_id, shop_id = (scope[name] for name in ('brand_id', 'application_id', 'shop_id'))
        idempotency_key = request.query_params['idempotency_key']
        task = workspace.state.find(owner, digest([brand_id, application_id, shop_id, idempotency_key]), (brand_id, application_id))
        if task is not None and (task['shop_id'] != shop_id or task['employee_id'] != owner):
            raise HTTPException(404, 'TASK_NOT_FOUND')
        return dict(status='FOUND' if task else 'NOT_FOUND', scope=scope, task=workspace.detail(request,task['task_id']) if task else None)
