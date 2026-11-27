"""Confirmed daily input preparation; no report calculations or platform calls."""
from pathlib import Path
from datetime import date
from typing import Awaitable, Callable, Literal, TYPE_CHECKING

from fastapi import FastAPI, File, Form, UploadFile, HTTPException, Query
from starlette.concurrency import run_in_threadpool

from .daily_inputs import inspect_daily_traffic_file, _traffic_file_identity
from .daily_prices import inspect_daily_prices
from .daily_trade import read_daily_orders, read_daily_refunds
from .domain import ReviewError, CollectionError
from .daily_models import DailyReportRequest, DailyDraftRequest
from .records import REVIEW_ID
from .service import ReviewService

# Downloaded files are the confirmed business source; file validations remain.
DAILY_PLATFORM_CONTRACT_VERIFIED = True

if TYPE_CHECKING:
    from .daily_service import DailyService


def inspect_daily_trade(path: Path, kind: str, brand: str, source_name: str,
                        payment_date: date | None) -> dict:
    """Validate observed exports; expose only counts and scope, never identifiers."""
    _, filename_proof = _traffic_file_identity(path, brand, source_name)
    if kind == 'ORDERS':
        dataset = read_daily_orders(path, brand, payment_date)
        name = '订单'
        metadata = {'row_count': len(dataset.lines), 'order_count': len({row.order_id for row in dataset.lines}),
                    'payment_date': payment_date.isoformat(),
                    'eligible_rows': sum(row.report_eligible for row in dataset.lines),
                    'source_brand_proof': dataset.source_brand_proof}
    else:
        dataset = read_daily_refunds(path, brand)
        name = '退款单'
        times = [row.refunded_at.isoformat() for row in dataset.lines]
        metadata = {'row_count': len(dataset.lines), 'refund_count': len({row.refund_id for row in dataset.lines}),
                    'store_codes': sorted({row.store_code for row in dataset.lines}),
                    'refund_time_start': min(times) if times else None, 'refund_time_end': max(times) if times else None,
                    'source_brand_proof': 'STORE_CODE_VERIFIED' if dataset.lines else 'EMPTY_EXPORT'}
    metadata['filename_brand_verification'] = filename_proof
    return {'kind': kind, 'brand': brand, 'file_sha256': dataset.file_sha256,
            'sheets': [{'name': name, 'valid': True, 'metadata': metadata, 'error': None}]}


def register_daily_input_routes(app: FastAPI, service: ReviewService,
                                upload_workbook: Callable[[UploadFile], Awaitable[dict]]) -> None:
    """Reuse the existing validated XLSX uploader; expose metadata only.

    Input records live in service.daily_inputs until process shutdown, like existing
    workbook references. Source uploads are immutable and every upload gets a new ID.
    """
    @app.post('/api/daily-inputs')
    async def upload_daily_input(file: UploadFile = File(...),
                                 kind: Literal['TRAFFIC', 'PRICE', 'ORDERS', 'REFUNDS'] = Form(...),
                                 brand: Literal['ANF', 'HCO'] = Form(...),
                                 payment_date: str | None = Form(None)):
        day = None
        if kind == 'ORDERS' and payment_date is None:
            raise ReviewError('订单文件需要指定报数支付日期')
        if payment_date is not None:
            try:
                day = date.fromisoformat(payment_date)
                if day.isoformat() != payment_date:
                    raise ValueError('noncanonical date')
            except ValueError as exc:
                raise ReviewError('支付日期需要有效的YYYY-MM-DD日期') from exc
        with service.lock:
            existing_ids = set(service.workbooks)
        uploaded = await upload_workbook(file)
        input_id = uploaded['workbook_id']
        # Only a new UUID created by the shared uploader can be registered/removed.
        if not isinstance(input_id, str) or not REVIEW_ID.fullmatch(input_id):
            raise ReviewError('上传文件引用无效')
        with service.lock:
            if input_id in existing_ids or input_id in service.daily_inputs:
                raise ReviewError('文件引用已存在，不能覆盖已有输入')
            original = service.workbooks.get(input_id)
            record = dict(original) if original is not None else None
        if record is None:
            raise ReviewError('上传文件引用不存在')
        staged_path = service.settings.app_data / 'uploads' / (input_id + '.xlsx')
        try:
            if Path(record['path']).resolve() != staged_path.resolve() or staged_path.is_symlink():
                raise ReviewError('上传暂存文件位置异常')
            if kind == 'TRAFFIC':
                metadata = await run_in_threadpool(inspect_daily_traffic_file, staged_path, brand,
                                                   source_file_name=record['file_name'])
                scope = 'TRAFFIC_DATA'
            elif kind == 'PRICE':
                metadata = await run_in_threadpool(inspect_daily_prices, staged_path)
                scope = 'STRUCTURE_ONLY'
            else:
                metadata = await run_in_threadpool(inspect_daily_trade, staged_path, kind, brand,
                                                  record['file_name'], day)
                scope = 'TRADE_DATA'
            valid_sheets = [sheet for sheet in metadata['sheets'] if sheet['valid']]
            if not valid_sheets:
                raise ReviewError('文件没有可用工作表，请检查表头、日期及数据内容')
            if kind == 'PRICE' and not any(
                    row['value'] == brand and row['count'] > 0
                    for sheet in valid_sheets for row in sheet['brand_values']):
                raise ReviewError('价格文件的有效工作表中没有所选品牌')
            if metadata['file_sha256'] != record['sha256']:
                raise ReviewError('上传文件内容发生变化，请重新选择文件')
            response = {'input_id': input_id, 'kind': kind, 'brand': brand,
                        'file_name': record['file_name'], 'sha256': record['sha256'],
                        'validation_scope': scope, 'sheets': metadata['sheets']}
            with service.lock:
                service.daily_inputs[input_id] = {
                    **response, 'path': staged_path, 'metadata': metadata,
                }
            return response
        except (ReviewError, OSError, KeyError, ValueError) as exc:
            with service.lock:
                if service.workbooks.get(input_id) is original:
                    service.workbooks.pop(input_id)
                service.daily_inputs.pop(input_id, None)
            try:
                staged_path.unlink(missing_ok=True)
            except OSError as cleanup_error:
                raise ReviewError('文件验证失败，且暂存清理失败，请检查磁盘权限') from cleanup_error
            if isinstance(exc, ReviewError):
                raise
            raise ReviewError('无法检查日报输入文件，请检查文件完整性和磁盘权限') from exc


def register_daily_report_routes(app: FastAPI, daily_service: 'DailyService') -> None:
    """Expose the existing daily service; the application owns its lifetime and lock."""
    @app.post('/api/daily-reports', status_code=202)
    def start_daily_report(request: DailyReportRequest):
        if request.trade_source == 'PLATFORM' and not DAILY_PLATFORM_CONTRACT_VERIFIED:
            raise HTTPException(status_code=409, detail='平台退款完整性尚未验证，当前不启动正式日报取数')
        return daily_service.start(request)

    @app.get('/api/daily-reports')
    def daily_history(brand: Literal['ANF', 'HCO'] | None = None,
                      start_date: date | None = None, end_date: date | None = None,
                      page: int = Query(1, ge=1), page_size: int = Query(20, ge=1, le=200)):
        return daily_service.query(brand, start_date, end_date, page, page_size)

    @app.get('/api/daily-reports/{report_id}')
    def get_daily_report(report_id: str):
        try:
            return daily_service.get(report_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail='日报记录不存在或已损坏') from exc

    @app.patch('/api/daily-reports/{report_id}/draft')
    def save_daily_draft(report_id: str, request: DailyDraftRequest):
        try:
            return daily_service.save_draft(report_id, request.text, request.expected_revision)
        except (KeyError, FileNotFoundError) as exc:
            raise HTTPException(status_code=404, detail='日报记录不存在或已损坏') from exc
        except OSError as exc:
            raise CollectionError('日报修改稿保存未完整成功，请检查安装目录权限') from exc

    @app.get('/api/daily-reports/{report_id}/logs')
    def daily_logs(report_id: str, level: Literal['INFO', 'WARNING', 'ERROR'] | None = None,
                   phase: str | None = Query(None, max_length=64),
                   page: int = Query(1, ge=1), page_size: int = Query(100, ge=1, le=200)):
        try:
            return daily_service.logs(report_id, level, phase, page, page_size)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail='日报记录不存在或已损坏') from exc
