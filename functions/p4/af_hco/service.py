"""AF/HCO HTTP endpoints registered through the P4 review runtime."""
from functools import partial
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.routing import APIRoute
import httpx
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool

from ..core_files import FileArchiveError
from ..core_service_files import FILE_RETENTION_EXPIRED_CODE
from ..runtime_base import ReviewRuntime
from .domain import APPLICATION_ID, BRAND_IDS, BRAND_SHOPS, ReviewError
from .jobs import JOB_MODELS, update_job, view
from .preparation import (
    Freeze, StoredWorkbook, parse_selection, prepare, read_form, read_json,
)
from .tasks import Workspace, job_view, key_for, original, public
from .workbooks import WorkbookTooLarge


class ReviewRoute(APIRoute):
    def get_route_handler(self):
        handle = super().get_route_handler()

        async def review(request):
            try:
                response = await handle(request)
                response.headers['Cache-Control'] = 'no-store'
                return response
            except WorkbookTooLarge as exc:
                raise HTTPException(413, dict(code='FILE_SIZE_LIMIT', message=str(exc))) from exc
            except ReviewError as exc:
                raise HTTPException(422, dict(code='INVALID_WORKBOOK', message=str(exc))) from exc
            except ValidationError as exc:
                raise HTTPException(422, dict(code='INVALID_REVIEW_INPUT',
                                    message='请核对工作表选择、活动编号和采集数据。')) from exc
            except (FileArchiveError, httpx.HTTPError, TimeoutError) as exc:
                if isinstance(exc, FileArchiveError) and str(exc) == FILE_RETENTION_EXPIRED_CODE:
                    raise HTTPException(410, FILE_RETENTION_EXPIRED_CODE) from exc
                if isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code in (401, 403, 413):
                    status = exc.response.status_code
                    raise HTTPException(status, 'FILE_SIZE_LIMIT' if status == 413 else 'PERMISSION_DENIED') from exc
                raise HTTPException(503, dict(code='ORIGINAL_REQUEST_UNCONFIRMED',
                                    message='暂时无法确认归档结果，请保留原单，稍后在原单查看。')) from exc
        return review


def preparation_ref(task):
    item = task.get('original_file') or {}
    return dict(task_id=task['task_id'], key=task.get('_preparation_key'), employee_id=task['employee_id'],
                original_state='VERIFIED' if item.get('file_id') else 'PENDING', file_id=item.get('file_id'))


def process_workbook(ws, operation, upload, stored, key):
    if stored:
        task = ws.get(stored.preparation_id)
        data, name = ws.download(task), original(task)['name']
        raw, header = stored.selection, stored.header_row
    else:
        data, name, raw, header = upload
    selected = parse_selection(operation, raw)
    result = prepare(ws.scope, ws.owner, data, name, operation, selected, header)
    if key:
        task = ws.create(key, name, data, result['standard_sha256'])
        result['preparation'] = preparation_ref(task)
    return result


async def workbook(request, ws, operation, key=None):
    stored = upload = None
    if not key and request.headers.get('content-type', '').split(';')[0] == 'application/json':
        stored = await read_json(request, StoredWorkbook)
    else:
        upload = await read_form(request)
    return await run_in_threadpool(process_workbook, ws, operation, upload, stored, key)


class AfHcoReviewModule:
    name = 'af-hco-review'

    def __init__(self, labels=None, *, bind_original=None):
        self.labels = labels or {}
        self.bind_original = bind_original

    def build_router(self, runtime: ReviewRuntime) -> APIRouter:
        router = APIRouter(prefix='/api/p4/v1', route_class=ReviewRoute)

        def access(*actions, require_shop=False):
            def authorize(request: Request, brand_id: str, application_id: str, shop_id: str | None = None):
                brand = next((b for b, bid in BRAND_IDS.items() if bid == brand_id), None)
                if (not brand or application_id != APPLICATION_ID or require_shop and not shop_id
                        or shop_id is not None and shop_id != BRAND_SHOPS[brand]
                        or any(len(request.query_params.getlist(k)) > 1 for k in
                               ('brand_id', 'application_id', 'shop_id', 'idempotency_key'))):
                    raise HTTPException(404, 'REVIEW_SCOPE_NOT_FOUND')
                owner = runtime.authorize(request, brand_id=brand_id, application_id=application_id,
                                          actions=actions)
                scope = dict(brand_id=brand_id, application_id=application_id,
                             shop_id=BRAND_SHOPS[brand], brand=brand)
                bind = partial(self.bind_original, request) if self.bind_original else None
                return Workspace(runtime, owner, scope, bind)
            return Depends(authorize)

        read = access('view')
        download = access('view', 'file.download')
        execute = access('view', 'execute', 'file.upload', require_shop=True)

        @router.get('/pilot-shops')
        def shops(ws=read):
            shop = ws.scope['shop_id']
            return {'items': [dict(shop_id=shop, label=self.labels.get(shop, shop))]}

        @router.post('/anf/workbook-inspections')
        async def inspect(request: Request, ws=execute):
            return await workbook(request, ws, 'inspect')

        @router.post('/anf/workbook-filter-values')
        async def values(request: Request, ws=execute):
            return await workbook(request, ws, 'values')

        @router.post('/anf/workbook-previews')
        async def preview(request: Request, ws=execute):
            return await workbook(request, ws, 'preview')

        @router.post('/anf/workbook-preparations')
        async def create(request: Request, ws=execute):
            return await workbook(request, ws, 'inspect', key_for(request.headers.get('idempotency-key')))

        @router.get('/anf/workbook-preparations')
        def lookup(idempotency_key: str, ws=execute):
            task = ws.find(idempotency_key)
            if not task:
                return dict(status='NOT_FOUND', scope=ws.scope, preparation=None, inspection=None, task=None)
            task = ws.archive(task)
            ref = preparation_ref(task)
            inspection = None
            if task.get('preparation_state') == 'DRAFT' and ref['original_state'] == 'VERIFIED':
                inspection = prepare(ws.scope, ws.owner, ws.download(task), original(task)['name'],
                                     'inspect', None, None)
                inspection['preparation'] = ref
            return dict(status='FOUND', scope=ws.scope, preparation=ref, inspection=inspection,
                        task=public(task) if task.get('preparation_state') != 'DRAFT' else None)

        @router.post('/anf/workbook-preparations/{tid}/freeze')
        async def freeze(tid: str, request: Request, ws=execute):
            key = key_for(request.headers.get('idempotency-key'))
            return await run_in_threadpool(ws.freeze, tid, key, await read_json(request, Freeze))

        @router.get('/anf/task-preparations')
        def task_lookup(idempotency_key: str, ws=execute):
            task = ws.find(idempotency_key)
            return dict(status='FOUND' if task else 'NOT_FOUND', scope=ws.scope,
                        task=public(task) if task else None)

        @router.get('/anf/browser-comparisons')
        def jobs(request: Request, ws=execute):
            action = request.headers.get('x-anf-job', 'list')
            if action == 'get':
                tid = request.headers.get('x-anf-preparation')
                if not tid:
                    raise HTTPException(422, 'INVALID_PREPARATION_ID')
                return view(ws.get(tid), request.headers.get('x-anf-claim'))
            if action != 'list':
                raise HTTPException(422, 'INVALID_BROWSER_JOB')
            result, cursor = [], '0'
            while cursor is not None:
                page = ws.listing(cursor)
                for row in page['items']:
                    job = row.get('browser_job') or row.get('_browser_job')
                    if job and job.get('preparation_id') == row['task_id'] and job.get('brand') == ws.scope['brand']:
                        result.append(job_view(job))
                cursor = page.get('next_cursor')
            return {'jobs': result}

        @router.post('/anf/browser-comparisons')
        async def compare(request: Request, ws=execute):
            action = request.headers.get('x-anf-job')
            if action not in JOB_MODELS or len(request.headers.getlist('x-anf-job')) != 1:
                raise HTTPException(422, 'INVALID_BROWSER_JOB')
            body = await read_json(request, JOB_MODELS[action], 4 * 1024**2)
            return await run_in_threadpool(update_job, ws, action, body)

        @router.get('/tasks')
        def listing(cursor: int = 0, ws=read):
            if not 0 <= cursor < 2**63:
                raise HTTPException(422, 'INVALID_CURSOR')
            page = ws.listing(str(cursor))
            return dict(items=[public(row) for row in page['items']], next_cursor=page.get('next_cursor'))

        @router.get('/tasks/{tid}')
        def detail(tid: str, ws=read):
            return public(ws.get(tid))

        @router.get('/tasks/{tid}/original')
        def get_original(tid: str, ws=download):
            task = ws.get(tid)
            data = ws.download(task)
            name = quote(original(task)['name'], safe='')
            return Response(data, media_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                            headers={'Content-Disposition': "attachment; filename*=UTF-8''" + name})

        return router
