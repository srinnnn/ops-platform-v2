"""Browser-only queue. Claims stay on the original task until a confirmed transition."""
from dataclasses import asdict
from time import time
from typing import Annotated, Literal

from fastapi import HTTPException
from pydantic import Field

from ..core_files import canonical, digest
from .domain import compare_products, compare_stage_products
from .evidence import ProductCode, ReviewEvidence, evaluate_evidence
from .periods import check_periods
from .preparation import ActivityID, Fingerprint, Model, TaskID
from .tasks import job_view, preview_binding


QUEUE_TIMEOUT = 1800
HEARTBEAT_TIMEOUT = 300
PageCodes = Annotated[list[ProductCode], Field(min_length=1, max_length=100)]


class BrowserPage(Model):
    number: int = Field(ge=1, le=10000)
    codes: PageCodes


class BrowserCapture(Model):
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


class JobBinding(Model):
    preparation_id: TaskID
    preview_sha256: Fingerprint
    activity_id: ActivityID


class CreateJob(JobBinding):
    task_name: str = Field(min_length=1, max_length=90, pattern=r'^[^\p{Cc}]+$')
    execution_id: TaskID | None = None


class ClaimedJob(JobBinding):
    claim_id: str = Field(pattern=r'^[a-f0-9]{32}$')


class ProgressJob(ClaimedJob):
    stage: Literal['CHECK_LOGIN', 'LOGIN_REQUIRED', 'SHOP', 'ACTIVITY', 'READ', 'VERIFY', 'FAILED']
    read: int | None = Field(default=None, ge=0, le=100000)
    total: int | None = Field(default=None, ge=0, le=100000)


class FinishJob(ClaimedJob):
    capture: BrowserCapture


JOB_MODELS = dict(create=CreateJob, claim=ClaimedJob, progress=ProgressJob, finish=FinishJob,
                  fail=ProgressJob, resume=JobBinding, cancel=JobBinding)


def compare_capture(workspace, task, body):
    capture = body.capture
    evidence = capture.evidence
    if (task['brand'] != capture.brand or task['shop_id'] != capture.shop_id
            or body.activity_id != capture.activity_id
            or evidence and evidence.scan and evidence.scan[0].shop != task['shop_id']):
        raise HTTPException(409, 'BROWSER_CAPTURE_MISMATCH')
    codes = capture.verified_codes()
    if len(set(codes)) != capture.total:
        raise HTTPException(409, 'BROWSER_CAPTURE_INCOMPLETE')
    params = task['parameters']
    rows = workspace.verified_rows(task, params, task.get('header_row'), body.preview_sha256)
    baseline = rows.pop() if params.get('baseline_sheet') else None
    sheets = []
    size = 0
    for row in rows:
        if baseline:
            diff = compare_stage_products(row.sheet_name, baseline.sheet_name, baseline.codes,
                                          row.codes, row.new_codes, codes)
        else:
            diff = compare_products(row.sheet_name, row.codes, codes)
        size += len(canonical(diff))
        if size > 12 * 1024**2:
            raise HTTPException(413, 'BROWSER_COMPARISON_TOO_LARGE')
        sheets.append(diff)
    result = dict(activity_id=body.activity_id, preview_sha256=body.preview_sha256,
                  total=capture.total, sheets=sheets, label_status='NOT_CHECKED', official=False)
    if evidence:
        if sum(p.all_products for p in evidence.peers) * len(canonical(codes)) > 12 * 1024**2:
            raise HTTPException(413, 'BROWSER_COMPARISON_TOO_LARGE')
        try:
            review = evaluate_evidence(evidence, body.activity_id, codes)
        except ValueError as exc:
            raise HTTPException(409, 'BROWSER_CAPTURE_MISMATCH') from exc
        review['period_check'] = check_periods([asdict(r) for r in rows], codes, evidence.target)
        result['review'] = review
    return result


def view(task, claim=None):
    job = task.get('_browser_job')
    if not job:
        raise HTTPException(404, 'BROWSER_JOB_NOT_FOUND')
    if claim is not None and (job['status'] != 'RUNNING' or job.get('claim_digest') != digest(claim)):
        raise HTTPException(409, 'BROWSER_JOB_CLAIM_MISMATCH')
    result = task.get('result') or job.get('result')
    return {**job_view(job), **({'result': result} if result else {})}


def update_job(workspace, action, body):
    binding = dict(preparation_id=body.preparation_id, preview_sha256=body.preview_sha256,
                   activity_id=body.activity_id)

    def apply(task):
        job = task.get('_browser_job')
        if (task.get('execution_device') != 'browser' or task.get('preparation_state') != 'FROZEN'
                or task.get('preview_sha256') != body.preview_sha256
                or task['parameters']['activity_id'] != body.activity_id
                or job and any(job.get(k) != v for k, v in binding.items())):
            raise HTTPException(409, 'BROWSER_JOB_CONFLICT')
        if action == 'create':
            bound = task.get('execution_id')
            if body.execution_id and bound and body.execution_id != bound:
                raise HTTPException(409, 'BROWSER_JOB_CONFLICT')
            execution_id = body.execution_id or bound
            if job:
                if (job['task_name'] != body.task_name
                        or job.get('execution_id') and job['execution_id'] != execution_id):
                    raise HTTPException(409, 'BROWSER_JOB_CONFLICT')
            else:
                if task['state'] != 'FROZEN' or not body.task_name.strip():
                    raise HTTPException(409, 'BROWSER_JOB_CONFLICT')
                job = dict(**binding, brand=task['brand'], task_name=body.task_name,
                           status='QUEUED', stage='QUEUED', read=0, total=0,
                           expires_at=int(time()) + QUEUE_TIMEOUT)
                task['_browser_job'] = job
                task['state'] = 'QUEUED'
            if execution_id:
                task['execution_id'] = job['execution_id'] = execution_id
            return
        if not job:
            raise HTTPException(404, 'BROWSER_JOB_NOT_FOUND')
        status = job['status']
        if action == 'claim':
            claim = digest(body.claim_id)
            if status == 'QUEUED' and claim not in job.get('failed_claims', []):
                job.update(status='RUNNING', stage='CHECK_LOGIN', claim_digest=claim)
            elif status != 'RUNNING' or job.get('claim_digest') != claim:
                raise HTTPException(409, 'BROWSER_JOB_ALREADY_CLAIMED')
            job['expires_at'] = int(time()) + HEARTBEAT_TIMEOUT
        elif action == 'resume':
            if status != 'FAILED':
                raise HTTPException(409, 'BROWSER_JOB_NOT_RESUMABLE')
            job.setdefault('failed_claims', []).append(job.pop('claim_digest'))
            job.update(status='QUEUED', stage='QUEUED', read=0, total=0,
                       expires_at=int(time()) + QUEUE_TIMEOUT)
        elif action == 'cancel':
            if status not in ('QUEUED', 'RUNNING'):
                raise HTTPException(409, 'BROWSER_JOB_NOT_CANCELLABLE')
            job.update(status='CANCELLED', stage='CANCELLED', expires_at=0)
            job.pop('claim_digest', None)
            task['retention_lifecycle'] = 'TERMINAL'
        else:
            if job.get('claim_digest') != digest(body.claim_id):
                raise HTTPException(409, 'BROWSER_JOB_CLAIM_MISMATCH')
            if action == 'finish':
                fingerprint = digest(body.capture.model_dump(exclude_none=True))
                if status == 'COMPLETED' and job.get('capture_digest') == fingerprint:
                    return
                if status != 'RUNNING' or job['total'] not in (0, body.capture.total):
                    raise HTTPException(409, 'BROWSER_JOB_CONFLICT')
                result = compare_capture(workspace, task, body)
                job.update(status='COMPLETED', stage='COMPLETED', capture_digest=fingerprint,
                           result=dict(preview_sha256=body.preview_sha256, activity_id=body.activity_id,
                                       total=body.capture.total),
                           total=body.capture.total, read=body.capture.total)
                task['_preparation_results'] = preview_binding(body.preview_sha256)
                task.update(result=result, retention_lifecycle='TERMINAL')
            else:
                if (status != 'RUNNING' or (body.stage == 'FAILED') != (action == 'fail')
                        or (body.read is None) != (body.total is None)):
                    raise HTTPException(409, 'INVALID_BROWSER_PROGRESS')
                if body.read is not None:
                    if not job['read'] <= body.read <= body.total or job['total'] not in (0, body.total):
                        raise HTTPException(409, 'BROWSER_PROGRESS_CONFLICT')
                    job.update(read=body.read, total=body.total)
                job['stage'] = body.stage
                if action == 'fail':
                    job['status'] = 'FAILED'
                else:
                    job['expires_at'] = int(time()) + HEARTBEAT_TIMEOUT
        task['state'] = job['status']

    task = workspace.change(body.preparation_id, apply)
    result = view(task)
    if action == 'claim':
        result['claim_id'] = body.claim_id
    return result
