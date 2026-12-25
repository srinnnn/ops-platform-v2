"""Owner-scoped workspace and single-attempt original archive."""
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass
from hashlib import sha256
import re
from uuid import uuid4

from fastapi import HTTPException

from ..core_files import FileArchiveError, canonical, digest
from ..core_service_files import FILE_RETENTION_EXPIRED_CODE
from ..runtime_base import ReviewRuntime
from ..workspace_store import RETENTION_STATE_DETAIL_PRUNED, default_summary_projection
from .preparation import Selection, parse_rows, preview_hash


def preview_binding(preview_sha256):
    # Core checks this single binding on every frozen workspace update.
    return {preview_sha256: {'result': {'preview_sha256': preview_sha256}}}


def job_view(job):
    keys = ('preparation_id', 'activity_id', 'preview_sha256', 'brand', 'task_name',
            'status', 'stage', 'read', 'total', 'execution_id', 'expires_at')
    return {k: job[k] for k in keys if k in job}


def summary(task):
    result = default_summary_projection(task)
    for key in ('brand', 'standard_sha256', 'preparation_state', 'retention_lifecycle',
                'execution_device', 'execution_id', 'scheduled_for', 'review_outcome', 'execution_contract'):
        if key in task:
            result[key] = task[key]
    job = task.get('_browser_job')
    if job:
        result['browser_job'] = job_view(job)
    detail = task.get('result')
    if not detail:
        return result
    review = detail.get('review', {})
    duplicate = review.get('duplicate_check', {})
    result['summary'] = dict(
        activity_id=detail['activity_id'], total=detail['total'],
        review_available=bool(review),
        sheets=[dict(sheet_name=s['sheet_name'], status=s['status'], matched_count=s['matched_count'],
                     missing_count=len(s['missing_in_activity']), extra_count=len(s['extra_in_activity']),
                     file_duplicate_count=s['file_duplicate_count']) for s in detail['sheets']],
        period_status_counts=dict(Counter(g['status'] for g in review.get('period_check', []))),
        overlap_count=len(review.get('overlaps', [])), match_count=len(duplicate.get('matches', [])),
        pending_count=len(duplicate.get('pending_ids', [])),
        unconfirmed_deadline_count=len(duplicate.get('unconfirmed_deadline_ids', [])),
        **{k: review[k] for k in ('deadline_review_status', 'target_expired', 'checked_at') if k in review},
        activity={k: v for k, v in review.get('activity', {}).items()
                  if k in ('start', 'end', 'original_end', 'timing_end', 'deadline_status')},
    )
    return result


def public(task):
    result = {k: v for k, v in task.items() if not k.startswith('_')}
    if task.get('_pilot_archive'):
        result['file_archive'] = task['_pilot_archive']
    if task.get('_browser_job'):
        job = task['_browser_job']
        result['browser_job'] = job_view(job)
        if 'result' in job:
            result.setdefault('result', job['result'])
    return result


def original(task):
    if task.get('retention_state') == RETENTION_STATE_DETAIL_PRUNED:
        raise HTTPException(410, FILE_RETENTION_EXPIRED_CODE)
    item = task.get('original_file')
    if not item:
        archive = task.get('_pilot_archive') or task.get('file_archive') or {}
        items = archive.get('inputs', {}).get('files', [])
        if len(items) == 1:
            item = items[0]
    if not item or not item.get('operation_id'):
        raise HTTPException(404, 'ORIGINAL_NOT_FOUND')
    return item


def key_for(value):
    if not value or not re.fullmatch(r'[A-Za-z0-9_-]{1,160}', value):
        raise HTTPException(422, 'INVALID_PREPARATION_KEY')
    return value


@dataclass(frozen=True)
class Workspace:
    runtime: ReviewRuntime
    owner: str
    scope: dict
    bind_original: Callable[[dict], None] | None = None

    @property
    def pair(self):
        return self.scope['brand_id'], self.scope['application_id']

    @property
    def store(self):
        if self.runtime.store is None:
            raise HTTPException(503, 'TASK_WORKSPACE_UNAVAILABLE')
        return self.runtime.store

    @property
    def files(self):
        if self.runtime.files is None:
            raise HTTPException(503, 'ORIGINAL_ARCHIVE_UNAVAILABLE')
        return self.runtime.files

    def check(self, task, tid=None):
        if (task.get('employee_id') != self.owner or not task.get('task_id')
                or tid is not None and task['task_id'] != tid
                or any(task.get(k) != v for k, v in self.scope.items() if k != 'brand')
                or task.get('brand', self.scope['brand']) != self.scope['brand']):
            raise HTTPException(404, 'TASK_NOT_FOUND')
        return task

    def get(self, tid):
        return self.check(self.store.get(tid, scope=self.pair), tid)

    def change(self, tid, transition):
        def apply(task):
            self.check(task, tid)
            transition(task)
            if len(canonical(task)) > 12 * 1024**2:
                raise HTTPException(413, 'WORKBOOK_PREPARATION_TOO_LARGE')

        return self.check(self.store.mutate(tid, scope=self.pair, transition=apply, projector=summary), tid)

    def listing(self, cursor='0', lookup=None):
        page = self.store.list(scope=self.pair, owner=self.owner, cursor=cursor, idempotency_key=lookup)
        for item in page['items']:
            self.check(item)
        return page

    def lookup_key(self, key):
        return digest([*self.pair, self.scope['shop_id'], key_for(key)])

    def find(self, key):
        matches = self.listing(lookup=self.lookup_key(key))['items']
        if not matches:
            return None
        if len(matches) != 1:
            raise HTTPException(409, 'IDEMPOTENCY_CONFLICT')
        task = self.get(matches[0]['task_id'])
        if task.get('_preparation_key', key) != key:
            raise HTTPException(409, 'IDEMPOTENCY_CONFLICT')
        return task

    def archive(self, task, data=None):
        if task['state'] not in ('AWAITING_ORIGINAL', 'ORIGINAL_PENDING'):
            return task
        tid = task['task_id']
        if 'original_file' not in task or task['original_file'].get('file_id'):
            return task
        if task['state'] == 'AWAITING_ORIGINAL' and data is not None:
            # Only the worker winning this Core revision may issue an upload.
            def reserve(current):
                if current['state'] != 'AWAITING_ORIGINAL' or current['original_file'] != task['original_file']:
                    raise HTTPException(409, 'ORIGINAL_RECEIPT_PENDING')
                current['original_file']['operation_id'] = uuid4().hex
                current['state'] = 'ORIGINAL_PENDING'

            task = self.change(tid, reserve)
            item = original(task)
            if self.bind_original:
                self.bind_original(task)
            file_id = self.files.upload_archived(task, item, data)
        elif task['state'] == 'ORIGINAL_PENDING':
            item = original(task)
            file_id = self.files.recover_receipt(task, item)
            if not file_id and data is None:
                return task
        else:
            return task
        if not file_id:
            raise HTTPException(503, 'ORIGINAL_RECEIPT_PENDING')

        def confirm(current):
            if current['state'] != 'ORIGINAL_PENDING' or current['original_file'] != item:
                raise HTTPException(409, 'ORIGINAL_RECEIPT_CONFLICT')
            current['original_file']['file_id'] = file_id
            current['state'] = 'DRAFT'

        return self.change(tid, confirm)

    def create(self, key, name, data, fingerprint):
        task = self.find(key)
        if task is None:
            fields = dict(shop_id=self.scope['shop_id'], brand=self.scope['brand'], tool='anf',
                          operation='activity_review', execution_contract='paired-review-v1',
                          state='AWAITING_ORIGINAL', preparation_state='DRAFT', retention_lifecycle='DRAFT',
                          _preparation_key=key, standard_sha256=fingerprint,
                          original_file=dict(name=name, size=len(data), sha256=fingerprint,
                                             role='frozen_plan_source'))
            task = self.check(self.store.create(scope=self.pair, owner=self.owner, fields=fields,
                                                idempotency_key=self.lookup_key(key), projector=summary))
        if task.get('retention_state') == RETENTION_STATE_DETAIL_PRUNED:
            raise HTTPException(410, FILE_RETENTION_EXPIRED_CODE)
        if task.get('standard_sha256') != fingerprint or task.get('_preparation_key') != key:
            raise HTTPException(409, 'IDEMPOTENCY_CONFLICT')
        return self.archive(task, data)

    def download(self, task):
        item = original(task)
        if task['state'] == 'ORIGINAL_PENDING':
            raise HTTPException(409, 'ORIGINAL_RECEIPT_PENDING')
        data = self.files.download_original(task, operation_id=item['operation_id'],
                                            expected_size=item['size'], expected_sha256=item['sha256'])
        if len(data) != item['size'] or sha256(data).hexdigest() != item['sha256']:
            raise FileArchiveError('FILE_DOWNLOAD_INTEGRITY_MISMATCH')
        return data

    def verified_rows(self, task, params, header, expected):
        selection = Selection.model_validate({k: params[k] for k in Selection.model_fields if k in params})
        data = self.download(task)
        rows = parse_rows(data, self.scope['brand'], selection, header)
        actual = preview_hash(self.scope, self.owner, sha256(data).hexdigest(), selection, header, rows)
        if actual != expected:
            raise HTTPException(409, 'PREVIEW_BINDING_MISMATCH')
        return rows

    def freeze(self, tid, key, body):
        params = body.parameters.model_dump()
        # Keep legacy freeze signatures when neither dispatch field was supplied.
        timestamps = {'dispatch_issued_at', 'scheduled_for'}
        dispatch = body.model_dump(include=timestamps, exclude_none=True)
        signature = digest({**body.model_dump(exclude=timestamps), **dispatch})

        def apply(task):
            if task.get('_preparation_key') != key:
                raise HTTPException(409, 'IDEMPOTENCY_CONFLICT')
            if task.get('preparation_state') == 'FROZEN':
                if task.get('_freeze_sha256') != signature:
                    raise HTTPException(409, 'PREPARATION_FREEZE_CONFLICT')
                return
            if task['state'] != 'DRAFT' or not original(task).get('file_id'):
                raise HTTPException(409, 'ORIGINAL_RECEIPT_REQUIRED')
            self.verified_rows(task, params, body.header_row, body.preview_sha256)
            task['_preparation_results'] = preview_binding(body.preview_sha256)
            task.update(**dispatch, parameters=params, execution_device='browser', header_row=body.header_row,
                        preview_sha256=body.preview_sha256, _freeze_sha256=signature,
                        state='FROZEN', preparation_state='FROZEN', retention_lifecycle='COMMITTED')

        return public(self.change(tid, apply))
