import asyncio
from contextlib import asynccontextmanager
from hashlib import sha256
from pathlib import Path
from uuid import uuid4
from typing import Literal
from datetime import date

from fastapi import FastAPI, File, Header, UploadFile, HTTPException, Request, Query
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool

from .domain import CollectionError, LoginRequired, ReviewError
from .service import ReviewService, Settings, hash_file
from .workbooks import ColumnFilter, SheetFilter, inspect_workbook, read_filter_values, read_selected_sheets
from .archive_api import register_archive_routes, require_archive_token
from .stop_receipts import ExecutionScope, configured_signers
from .prepared_input import validate_prepared_input, prepared_binding

STATIC = Path(__file__).parent / 'static'


class ColumnFilterRequest(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    column_index: int = Field(ge=0)
    values: list[str] = Field(min_length=1,max_length=20000)


class SheetFilterRequest(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    sheet_name: str = Field(min_length=1)
    price_flags: list[str] = Field(default_factory=lambda:['RL'],min_length=1)
    columns: list[ColumnFilterRequest] = Field(default_factory=list,max_length=30)

    def filter_config(self) -> SheetFilter:
        return SheetFilter(self.sheet_name,tuple(self.price_flags),
                           tuple(ColumnFilter(c.column_index,tuple(c.values)) for c in self.columns))


class FilterValuesRequest(SheetFilterRequest):
    column_index: int = Field(ge=0)
    brand: Literal['ANF','HCO'] = 'ANF'


class FilterPreviewRequest(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    sheets: list[str] = Field(min_length=1)
    brand: Literal['ANF','HCO'] = 'ANF'
    baseline_sheet: str | None = Field(default=None, min_length=1)
    filters: list[SheetFilterRequest] = Field(default_factory=list)

    def filter_configs(self) -> tuple[SheetFilter,...]:
        return tuple(s.filter_config() for s in self.filters)


class ReviewRequest(FilterPreviewRequest):
    workbook_id: str = Field(pattern=r'^[a-f0-9]{32}$')
    activity_id: str = Field(pattern=r'^P\d+$')
    product_source: Literal['DATA_QUERY','PAGE'] = 'DATA_QUERY'
    p4_execution: ExecutionScope | None = None


class PreparedWorkbookRequest(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    prepared_input: dict
    task: dict


def create_app(settings: Settings | None = None, browser_factory=None, *, archive_token=None) -> FastAPI:
    """Historical local tool, including its retained daily-report features."""
    return _create_app(settings, browser_factory, archive_token=archive_token, include_daily=True)


def create_review_app(settings: Settings | None = None, browser_factory=None, *, archive_token=None) -> FastAPI:
    """P4-only entry: never register or start the historical P1 daily service."""
    if browser_factory is None:
        from .pioneer import PioneerBrowser
        browser_factory = PioneerBrowser  # Daily downloads are disabled by default.
    return _create_app(settings, browser_factory, archive_token=archive_token, include_daily=False)


class ReviewStaticFiles(StaticFiles):
    """Expose only the reviewed P4 assets, including for direct/deep-link requests."""
    allowed = frozenset({'tokens.css', 'style.css', 'filters.js', 'app.js'})

    async def get_response(self, path, scope):
        if path not in self.allowed:
            raise HTTPException(status_code=404)
        return await super().get_response(path, scope)


def _create_app(settings, browser_factory, *, archive_token, include_daily) -> FastAPI:
    service = ReviewService(settings or Settings.from_environment(), browser_factory, stop_signers=configured_signers())
    daily_service = None
    if include_daily:
        from .daily_api import DAILY_PLATFORM_CONTRACT_VERIFIED, register_daily_input_routes, register_daily_report_routes
        from .daily_records import DailyDraftConflict
        from .daily_service import DailyService
        try:
            daily_service = DailyService(service)
        except (OSError, ReviewError):
            service.close()
            raise

    @asynccontextmanager
    async def lifespan(app):
        try:
            yield
        finally:
            try:
                if daily_service is not None:
                    daily_service.close()
            finally:
                await run_in_threadpool(service.close)

    app = FastAPI(title='ANF 活动复核', lifespan=lifespan)
    if archive_token is None:
        from os import environ
        archive_token = environ.get("ANF_P4_ARCHIVE_TOKEN")
    if archive_token:
        register_archive_routes(app, service, archive_token)
    app.state.service = service
    if daily_service is not None:
        app.state.daily_service = daily_service

    @app.middleware('http')
    async def local_origin_only(request: Request, call_next):
        host = request.url.hostname
        if host not in ('127.0.0.1', 'localhost', 'testserver'):
            return JSONResponse({'message': '仅允许本机访问'}, status_code=403)
        origin = request.headers.get('origin')
        if origin and origin != str(request.base_url).rstrip('/'):
            return JSONResponse({'message': '不允许跨站调用本地复核接口'}, status_code=403)
        response = await call_next(request)
        response.headers['Cache-Control'] = 'no-store'
        response.headers['X-Content-Type-Options'] = 'nosniff'
        return response

    @app.exception_handler(ReviewError)
    async def invalid_input(request, exc):
        return JSONResponse({'message': str(exc)}, status_code=422)

    if include_daily:
        @app.exception_handler(DailyDraftConflict)
        async def draft_conflict(request, exc):
            return JSONResponse({'message': str(exc)}, status_code=409)

    @app.exception_handler(CollectionError)
    async def unavailable_source(request, exc):
        return JSONResponse({'message': str(exc), 'status': 'WAITING_FOR_OPERATOR' if isinstance(exc, LoginRequired) else 'UNKNOWN'}, status_code=409)

    @app.get('/')
    def index():
        if not include_daily:
            html = (STATIC / 'index.html').read_text(encoding='utf-8')
            return HTMLResponse(html.replace('<a href="/daily">每日报数</a>', ''))
        return FileResponse(STATIC / 'index.html')

    @app.get('/api/review-capabilities')
    def review_capabilities():
        return {'contract_version': 1, 'application_id': 'p4-anf-hco-review',
                'brands': ['ANF', 'HCO'],
                'checks': ['product_scope', 'activity_label_conflicts']}

    if include_daily:
        @app.get('/daily')
        def daily_page():
            return FileResponse(STATIC / 'daily.html')

        @app.get('/api/daily-capabilities')
        def daily_capabilities():
            return {'contract_version': 14, 'contract_status': 'FILE_AUTHORITY',
                    'confirmed_genders': daily_service.gender_confirmations(),
                    'input_preparation': True, 'report_generation': True,
                    'platform_collection': DAILY_PLATFORM_CONTRACT_VERIFIED,
                    'message': '以下载文件为依据，生成取消前主报及取消后补充数据；缺去年取消不影响主报。'}

    @app.post('/api/session/connect')
    async def connect(brand: Literal['ANF','HCO'] = 'ANF'):
        return await asyncio.wrap_future(service.browser_call('connect', brand))

    @app.get('/api/activities')
    async def activities(brand: Literal['ANF','HCO'] = 'ANF'):
        rows = await asyncio.wrap_future(service.browser_call('activities', brand))
        return {'activities': rows}

    @app.post('/api/prepared-workbooks')
    def import_prepared_workbook(request: PreparedWorkbookRequest, authorization: str = Header(default='')):
        require_archive_token(authorization, archive_token)
        if request.task.get('prepared_input_sha256') != request.prepared_input.get('sha256'):
            raise ReviewError('执行数据缺少本次任务确认的摘要')
        validate_prepared_input(request.prepared_input, request.task)
        workbook_id = uuid4().hex
        record = {'workbook_id': workbook_id, 'file_name': '已归档原件',
                  'sha256': request.task['standard_sha256'], 'prepared_input': request.prepared_input,
                  'prepared_task': {**prepared_binding(request.task),
                                    'prepared_input_sha256': request.prepared_input['sha256']}}
        with service.lock:
            service.workbooks[workbook_id] = record
        return {'workbook_id': workbook_id, 'sha256': record['sha256'],
                'prepared_input_sha256': request.prepared_input['sha256']}

    @app.post('/api/workbooks')
    async def upload_workbook(file: UploadFile = File(...)):
        if not file.filename or Path(file.filename).suffix.lower() != '.xlsx':
            raise ReviewError('请选择 .xlsx 文件')
        workbook_id = uuid4().hex
        staging = service.settings.app_data / 'uploads'
        staging.mkdir(parents=True, exist_ok=True)
        path = staging / (workbook_id+'.xlsx')
        digest, size = sha256(), 0
        try:
            with path.open('xb') as output:
                while chunk := await file.read(1024*1024):
                    size += len(chunk)
                    if size > 50*1024*1024:
                        raise ReviewError('文件超过 50 MiB，请拆分工作簿后重试')
                    digest.update(chunk)
                    output.write(chunk)
            sheets = await run_in_threadpool(inspect_workbook, path)
            record = {'workbook_id': workbook_id, 'file_name': Path(file.filename).name,
                      'sha256': digest.hexdigest(), 'sheets': sheets, 'path': path}
            with service.lock:
                service.workbooks[workbook_id] = record
            return {k: v for k, v in record.items() if k != 'path'}
        except (ReviewError, OSError):
            path.unlink(missing_ok=True)
            raise
        finally:
            await file.close()

    if include_daily:
        register_daily_input_routes(app, service, upload_workbook)
        register_daily_report_routes(app, daily_service)

    @app.post('/api/reviews', status_code=202)
    async def start_review(request: ReviewRequest, authorization: str = Header(default="")):
        if request.p4_execution is not None:
            require_archive_token(authorization, archive_token)
        return service.start_review(request.workbook_id, request.sheets, request.activity_id, request.brand,
                                    request.baseline_sheet,request.filter_configs(),request.product_source,
                                    p4_execution=request.p4_execution)

    def workbook_record(workbook_id: str):
        with service.lock:
            record=service.workbooks.get(workbook_id)
            if record is None:raise HTTPException(status_code=404,detail='文件引用不存在，请重新选择文件')
            return record

    @app.get('/api/p4-standards/{workbook_id}')
    def p4_standard(workbook_id: str):
        record = workbook_record(workbook_id)
        if 'prepared_input' in record:
            validate_prepared_input(record['prepared_input'], record['prepared_task'])
            return {'local_standard_id': workbook_id, 'standard_sha256': record['sha256'],
                    'prepared_input_sha256': record['prepared_input']['sha256']}
        actual = hash_file(record['path'])
        if actual != record['sha256']:
            raise ReviewError('P4 标准文件发生变化，请重新上传确认')
        return {'local_standard_id': workbook_id, 'standard_sha256': actual}

    @app.get('/api/workbooks/{workbook_id}/filter-values')
    def filter_values(workbook_id: str, sheet: str, column_index: int = Query(ge=0), brand: Literal['ANF','HCO']='ANF'):
        record=workbook_record(workbook_id)
        if 'prepared_input' in record:
            raise ReviewError('本次执行数据已固定，请在中台调整原表筛选')
        return read_filter_values(record['path'],sheet,column_index,brand)

    @app.post('/api/workbooks/{workbook_id}/filter-values')
    def cascading_filter_values(workbook_id: str, request: FilterValuesRequest):
        record=workbook_record(workbook_id)
        if 'prepared_input' in record:
            raise ReviewError('本次执行数据已固定，请在中台调整原表筛选')
        return read_filter_values(record['path'],request.sheet_name,request.column_index,request.brand,request.filter_config())

    @app.post('/api/workbooks/{workbook_id}/filter-preview')
    def filter_preview(workbook_id: str, request: FilterPreviewRequest):
        record=workbook_record(workbook_id)
        if 'prepared_input' in record:
            raise ReviewError('本次执行数据已固定，请在中台调整原表筛选')
        selected=request.sheets+([request.baseline_sheet] if request.baseline_sheet else [])
        if request.baseline_sheet in request.sheets:raise ReviewError('累计基准必须为另一个工作表')
        parsed=read_selected_sheets(record['path'],selected,request.brand,
                                   request.sheets if request.baseline_sheet else None,request.filter_configs())
        return {'sheets':[{'sheet_name':s.sheet_name,'data_rows':s.data_rows,'matched_rows':len(s.codes),
                           'unique_count':len(set(s.codes)),'price_flags':s.price_flags,
                           'applied_filters':s.applied_filters,'is_baseline':s.sheet_name==request.baseline_sheet}
                          for s in parsed]}

    @app.get('/api/reviews/{review_id}')
    async def get_review(review_id: str):
        try:
            return service.get_review(review_id)
        except KeyError:
            raise HTTPException(status_code=404, detail='任务不存在')

    @app.get('/api/reviews')
    def history(brand: Literal['ANF','HCO'] | None = None,
                activity_id: str | None = Query(default=None,pattern=r'^P\d+$'),
                start_date: date | None = None, end_date: date | None = None,
                page: int = Query(default=1,ge=1), page_size: int = Query(default=20,ge=1,le=100)):
        try:
            return service.records.history(brand,activity_id,start_date,end_date,page,page_size)
        except OSError as exc:
            raise CollectionError('历史记录目录读取失败，请检查安装目录权限') from exc

    @app.get('/api/reviews/{review_id}/logs')
    def review_logs(review_id: str, level: Literal['INFO','WARNING','ERROR'] | None = None,
                    phase: Literal['system','session','task','products','conflicts','evidence'] | None = None,
                    page: int = Query(default=1,ge=1), page_size: int = Query(default=100,ge=1,le=200)):
        try:
            return service.records.logs(review_id,level,phase,page,page_size)
        except KeyError:
            raise HTTPException(status_code=404,detail='任务不存在或记录损坏')

    files = StaticFiles if include_daily else ReviewStaticFiles
    app.mount('/static', files(directory=STATIC), name='static')
    return app
