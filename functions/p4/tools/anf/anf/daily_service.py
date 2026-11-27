"""Daily orchestration on the existing application's single browser worker."""
from copy import deepcopy
from dataclasses import asdict, is_dataclass, replace
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path
from threading import Timer
from time import monotonic
from uuid import uuid4
import json

from playwright.sync_api import Error as PlaywrightError

from .daily_inputs import read_daily_traffic
from .daily_models import DailyReportRequest, DailyTradeFiles
from .daily_records import DailyRecords
from .daily_report import (PriceSheetSelection, calculate_daily_metrics, default_comparison_date,
                           read_daily_price_tags, read_daily_gender_tags, render_daily_report)
from .daily_trade import read_daily_orders, read_daily_refunds, validate_refund_as_of
from .domain import CollectionError, LoginRequired, ReviewError, SHANGHAI, store_for_brand
from .service import ReviewService, hash_file


def _json_source(value):
    if is_dataclass(value): return _json_source(asdict(value))
    if isinstance(value, dict): return {key: _json_source(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)): return [_json_source(item) for item in value]
    if isinstance(value, Decimal): return str(value)
    if isinstance(value, (date, datetime)): return value.isoformat()
    return value


def _now() -> str:
    return datetime.now(SHANGHAI).isoformat()


def _daily_query_evidence(value):
    """Retain only verified query scope/count metadata, never response payloads."""
    allowed = {'unex_pages', 'source_total', 'payment_boundary_count', 'scope', 'storeCodes',
               'payTimeStart', 'payTimeEnd', 'oms_scope', 'shopCode', 'startTime', 'endTime',
               'payStartTime', 'payEndTime', 'same_order_set', 'order_count', 'order_set_sha256',
               'export_order_count', 'started_at', 'finished_at', 'refund_windows', 'start', 'end',
               'record_count', 'completeness_status', 'as_of', 'export_started_at',
               'download_completed_at', 'excluded_extra_count'}
    def validate(item, depth=0):
        if depth > 5: raise CollectionError('日报查询证据结构过深')
        if isinstance(item, dict):
            if any(key not in allowed for key in item): raise CollectionError('日报查询证据含未允许字段')
            for child in item.values(): validate(child, depth+1)
        elif isinstance(item, list):
            if len(item) > 200: raise CollectionError('日报查询证据条数异常')
            for child in item: validate(child, depth+1)
        elif isinstance(item, str):
            if len(item) > 200: raise CollectionError('日报查询证据文本超长')
        elif type(item) not in (int, bool) or type(item) is int and item < 0:
            raise CollectionError('日报查询证据类型无效')
    if not isinstance(value, dict): raise CollectionError('日报查询证据需要对象')
    validate(value)
    return deepcopy(value)


class DailyService:
    def __init__(self, owner: ReviewService):
        self.owner = owner
        self.records = DailyRecords(owner.settings.daily_root, owner.records)
        self.records.recover_interrupted()
        self.jobs: dict[str, dict] = {}
        self.evidence: dict[str, list[dict]] = {}
        self.deadlines: dict[str, float] = {}
        self.timers: dict[str, Timer] = {}

    def gender_confirmations(self) -> dict:
        path = self.records.root.parent/'daily_gender_confirmations.json'
        if not path.exists(): return {}
        if path.is_symlink() or path.is_junction(): raise ReviewError('性别确认文件不能使用链接')
        try:
            data = json.loads(path.read_text(encoding='utf-8'))
            if (not isinstance(data,dict) or any(brand not in ('ANF','HCO') or not isinstance(rows,dict)
                    or any(not isinstance(code,str) or not code.strip() or gender not in ('男','女')
                           for code,gender in rows.items()) for brand,rows in data.items())):
                raise ValueError('invalid gender confirmations')
            return data
        except (ValueError, OSError) as exc:
            raise ReviewError('性别确认文件损坏，请核查') from exc

    def start(self, request: DailyReportRequest) -> dict:
        try:
            day = date.fromisoformat(request.report_date)
            comparison = date.fromisoformat(request.comparison_date) if request.comparison_date else default_comparison_date(day)
        except ValueError as exc:
            raise ReviewError('报数日期或同比日期无效，请选择真实日历日期') from exc
        if day >= datetime.now(SHANGHAI).date() or comparison >= datetime.now(SHANGHAI).date():
            raise ReviewError('报数日和对比日必须完整结束后才能生成全天日报')
        if len({item.brand for item in request.brands}) != len(request.brands):
            raise ReviewError('日报品牌不能重复')
        if request.trade_source == 'FILES' and not request.files_complete:
            raise ReviewError('请明确确认订单和退款文件范围完整')
        if any(not item.current.cancellation_data_available for item in request.brands):
            raise ReviewError('今年取消后数据需要提供退款文件或确认无取消')
        payload = request.model_dump(mode='json'); payload['comparison_date'] = comparison.isoformat()
        with self.owner.lock:
            if self.owner.active_id:
                active = self.jobs.get(self.owner.active_id)
                if active and active['request'] == payload: return self.get(active['report_id'])
                raise CollectionError('已有任务占用浏览器，请等待实际执行结束')
            if self.owner.browser_operation: raise CollectionError('正在连接或读取后台，请稍后再试')
            confirmations = self.gender_confirmations()
            changed = False
            for item in request.brands:
                for period in (item.current,item.prior):
                    if period is None: continue
                    for code,gender in period.confirmed_genders.items():
                        saved = confirmations.setdefault(item.brand,{})
                        if code in saved and saved[code] != gender: raise ReviewError('性别确认与已有记录冲突')
                        if code not in saved: saved[code] = gender; changed = True
            if changed:
                destination = self.records.root.parent/'daily_gender_confirmations.json'
                if destination.with_suffix('.tmp').is_symlink(): raise ReviewError('性别确认暂存路径不能使用链接')
                self.owner.records._write(destination, confirmations)
            report_id = uuid4().hex
            job = {'report_id': report_id, 'kind': 'DAILY_REPORT', 'request': payload,
                   'report_date': day.isoformat(), 'comparison_date': comparison.isoformat(),
                   'brands': [item.brand for item in request.brands], 'state': 'PENDING', 'progress': '等待生成日报',
                   'created_at': _now(), 'finished_at': None, 'report_text': '', 'draft_text': '', 'draft_revision': 0,
                   'has_manual_draft': False, 'results': {item.brand: {'current': {'status': 'UNKNOWN'}, 'prior': {'status': 'UNKNOWN'}} for item in request.brands},
                   'errors': [], 'archive_status': 'SAVED', 'timings': {}, 'browser_busy': True,
                   'log_started_at': _now(), 'log_failed': False}
            try:
                self.owner.records.check_writable()
                self.records.create(job)
                self.owner.records.log(None, None, 'daily_task', 'INFO', 'daily_created', '创建日报任务', daily_report_id=report_id)
            except OSError as exc:
                job.update(state='FAILED', browser_busy=False, finished_at=_now(), archive_status='FAILED', log_failed=True,
                           progress='日报记录或日志不可写，未启动采集')
                job['errors'].append({'phase': 'evidence', 'code': 'INITIAL_ARCHIVE_FAILED', 'message': job['progress']})
                self.jobs[report_id] = job; self.evidence[report_id] = []
                try: self.records.save(job, [])
                except OSError:
                    # Keep a failed live snapshot if both disk writes are unavailable.
                    job['archive_status'] = 'FAILED'
                raise CollectionError('日报记录或日志不可写，未启动采集') from exc
            self.jobs[report_id] = job; self.evidence[report_id] = []
            self.owner.active_id = report_id
            self.deadlines[report_id] = monotonic() + self.owner.settings.task_timeout
            timer = Timer(self.owner.settings.task_timeout, self._timeout, args=(report_id,)); timer.daemon = True
            self.timers[report_id] = timer; timer.start()
            try:
                self.owner.executor.submit(self._run, report_id, DailyReportRequest.model_validate(payload), day, comparison)
            except RuntimeError as exc:
                timer.cancel(); self.owner.active_id = None
                job.update(state='FAILED', browser_busy=False, finished_at=_now(), progress='应用已关闭，未执行日报')
                self._save(report_id)
                raise CollectionError('应用已关闭，未执行日报') from exc
            return deepcopy(job)

    def get(self, report_id: str) -> dict:
        with self.owner.lock:
            if report_id not in self.jobs: return self.records.read(report_id)
            job = deepcopy(self.jobs[report_id])
            try:
                stored = self.records.read(report_id)
                for name in ('draft_text', 'draft_revision', 'has_manual_draft', 'draft_updated_at'):
                    if name in stored: job[name] = stored[name]
                if stored.get('archive_status') == 'FAILED':
                    job['archive_status'] = 'FAILED'
                    if 'materialization_errors' in stored: job['materialization_errors'] = stored['materialization_errors']
            except KeyError:
                job['archive_status'] = 'FAILED'
            return job

    def query(self, brand: str | None = None, start_date: date | None = None,
              end_date: date | None = None, page: int = 1, page_size: int = 20):
        return self.records.query(brand, start_date, end_date, page, page_size)

    def logs(self, report_id: str, level: str | None = None, phase: str | None = None,
             page: int = 1, page_size: int = 100):
        return self.records.logs(report_id, level, phase, page, page_size)
    def save_draft(self, report_id: str, text: str, expected_revision: int):
        return self.records.save_draft(report_id, text, expected_revision)

    def _save(self, report_id: str):
        with self.owner.lock:
            try: self.records.save(self.jobs[report_id], self.evidence[report_id])
            except OSError as exc:
                self.jobs[report_id]['archive_status'] = 'FAILED'
                raise CollectionError('日报留存失败，请检查安装目录和磁盘空间') from exc

    def _log(self, report_id: str, event: str, level: str = 'INFO', phase: str = 'daily_task'):
        try:
            self.owner.records.log(None, None, phase, level, event, '日报任务状态更新：'+event,
                                   daily_report_id=report_id)
        except OSError as exc:
            self.jobs[report_id].update(log_failed=True, archive_status='FAILED')
            raise CollectionError('日报日志无法写入，留存未完整成功') from exc

    def _timeout(self, report_id: str):
        with self.owner.lock:
            job = self.jobs.get(report_id)
            if not job or not job['browser_busy']: return
            if any(e['code'] == 'TASK_TIMEOUT_UNCERTAIN' for e in job['errors']): return
            job.update(state='FAILED', finished_at=_now(), progress='任务超时；浏览器操作尚未确认结束，请等待或手动关闭专用Chrome')
            job['errors'].append({'phase': 'task', 'code': 'TASK_TIMEOUT_UNCERTAIN', 'message': job['progress']})
            try: self._save(report_id)
            except CollectionError: pass  # archive_status already FAILED; worker retains ownership.

    def _check(self, report_id: str):
        if monotonic() >= self.deadlines[report_id]: self._timeout(report_id)
        if any(e['code'] == 'TASK_TIMEOUT_UNCERTAIN' for e in self.jobs[report_id]['errors']):
            raise CollectionError('任务超时，未确认浏览器结束前继续保持占用')

    def _resolve(self, input_id: str, kind: str, brand: str, sheet_name: str | None = None) -> dict:
        with self.owner.lock:
            source = deepcopy(self.owner.daily_inputs.get(input_id))
        if source is None or source.get('kind') != kind or source.get('brand') != brand:
            raise ReviewError('日报文件引用不存在、类型或品牌不一致，请重新选择')
        path = Path(source['path'])
        if not path.is_file() or path.is_symlink() or hash_file(path) != source.get('sha256'):
            raise ReviewError('日报输入文件缺失或内容变化，请重新上传')
        if sheet_name is not None and not any(s.get('name') == sheet_name and s.get('valid') for s in source.get('sheets', [])):
            raise ReviewError('日报工作表不存在或字段无效')
        return source

    def _source(self, report_id: str, name: str, value):
        try: self.records.save_source(report_id, name, _json_source(value))
        except OSError as exc:
            self.jobs[report_id]['archive_status'] = 'FAILED'
            raise CollectionError('日报计算依据无法留存，已停止计算') from exc

    def _proof(self, path: Path, kind: str, brand: str, day: date, proof: dict) -> dict:
        if (not isinstance(proof, dict) or proof.get('kind') != kind or proof.get('brand') != brand
                or proof.get('store') != store_for_brand(brand) or proof.get('payment_date') != day.isoformat()
                or proof.get('complete') is not True or proof.get('sha256') != hash_file(path)):
            raise CollectionError('平台文件的店铺、日期、完整性或哈希证据不一致')
        safe = {key: proof[key] for key in ('kind', 'brand', 'store', 'payment_date', 'sha256', 'complete')}
        if 'query_evidence' in proof: safe['query_evidence'] = _daily_query_evidence(proof['query_evidence'])
        return safe

    def _period(self, report_id, brand, period_name, day, inputs, trade_source, consumed):
        self._check(report_id)
        as_of = inputs.refund_exported_at or datetime.now(SHANGHAI).replace(microsecond=0)
        if trade_source == 'FILES' and inputs.cancellation_data_available and not inputs.refund_input_ids:
            raise ReviewError('缺少退款文件；无取消也需提供带表头的空导出')
        if trade_source == 'FILES' and inputs.refund_input_ids and inputs.refund_exported_at is None:
            raise ReviewError('请填写退款文件真实导出时间，不能使用文件修改时间替代')
        prefix = brand+'-'+period_name
        self.evidence[report_id].append({'kind': 'CALCULATION_CUTOFF', 'brand': brand,
                                         'payment_date': day.isoformat(), 'as_of': as_of.isoformat()})
        self._log(report_id, 'daily_inputs_started', phase='daily_inputs')
        candidates = []
        for item in inputs.traffic:
            source = self._resolve(item.input_id, 'TRAFFIC', brand, item.sheet_name)
            data = read_daily_traffic(Path(source['path']), brand, item.sheet_name, source_file_name=source['file_name'])
            if data.file_sha256 != source['sha256']: raise ReviewError('流量输入解析期间发生变化')
            candidates.extend((data, row) for row in data.rows if row.report_date == day)
            self.evidence[report_id].append({'kind': 'TRAFFIC', 'brand': brand, 'payment_date': day.isoformat(),
                                             'sha256': data.file_sha256, 'sheet_name': item.sheet_name,
                                             'matched_rows': sum(row.report_date == day for row in data.rows)})
        if not candidates: raise ReviewError('所选流量文件不含报数日期')
        if any(row != candidates[0][1] for _, row in candidates): raise ReviewError('同品牌报数日期流量冲突')
        traffic = replace(candidates[0][0], rows=(candidates[0][1],), duplicate_rows=len(candidates)-1)
        self._source(report_id, prefix+'-traffic.json', traffic)
        selections = []
        for item in inputs.prices:
            source = self._resolve(item.input_id, 'PRICE', brand, item.sheet_name)
            selections.append(PriceSheetSelection(Path(source['path']), item.sheet_name, item.period_year, item.column_mapping))
            self.evidence[report_id].append({'kind': 'PRICE', 'brand': brand, 'payment_date': day.isoformat(),
                                             'sha256': source['sha256'], 'sheet_name': item.sheet_name,
                                             'period_year': item.period_year, 'column_mapping': item.column_mapping})
        accepted = {}; refunds = []; file_index = 0
        staging = self.owner.settings.app_data/'daily-staging'/report_id/prefix

        def accept(kind, path, proof=None):
            nonlocal file_index
            self._check(report_id); path = Path(path)
            if trade_source == 'PLATFORM':
                if not path.resolve().is_relative_to(staging.resolve()) or path.is_symlink():
                    raise CollectionError('下载文件不在本任务暂存目录')
                safe = self._proof(path, kind, brand, day, proof)
            else:
                safe = {'kind': kind, 'brand': brand, 'payment_date': day.isoformat(), 'sha256': hash_file(path), 'complete': True, 'scope_source': 'OPERATOR_CONFIRMED'}
            identity = (kind, str(path.resolve()))
            if identity in accepted:
                if accepted[identity].file_sha256 != safe['sha256']:
                    raise CollectionError('已接收下载文件发生变化，不能混合采集时刻')
                return accepted[identity]
            try:
                if kind == 'ORDERS':
                    if any(key[0] == 'ORDERS' for key in accepted): raise ReviewError('一个期间出现多个订单文件，范围不明确')
                    parsed = read_daily_orders(path, brand, day)
                elif kind == 'REFUNDS':
                    order_data = next((v for k, v in accepted.items() if k[0] == 'ORDERS'), None)
                    if order_data is None: raise ReviewError('退款必须在原支付订单解析后关联')
                    parsed = read_daily_refunds(path, brand)
                    cohort = {line.order_id for line in order_data.lines}
                    parsed = replace(parsed, lines=tuple(line for line in parsed.lines if line.order_id in cohort))
                    cutoff = datetime.fromisoformat(safe['query_evidence']['as_of']) if trade_source == 'PLATFORM' and 'query_evidence' in safe else as_of
                    validate_refund_as_of(parsed, cutoff)
                    safe['refund_exported_at'] = cutoff.isoformat()
                else: raise ReviewError('日报文件类型未确认')
            except ReviewError as exc:
                if trade_source == 'PLATFORM': raise CollectionError(str(exc)) from exc
                raise
            if parsed.file_sha256 != safe['sha256']:
                raise CollectionError('订单或退款文件在解析期间发生变化')
            file_index += 1
            self._source(report_id, prefix+'-'+kind.lower()+'-'+str(file_index)+'.json', parsed)
            self.evidence[report_id].append(safe); accepted[identity] = parsed
            self._save(report_id)
            return parsed

        if trade_source == 'FILES':
            if not inputs.order_input_id: raise ReviewError('缺少订单明细文件')
            source = self._resolve(inputs.order_input_id, 'ORDERS', brand)
            consumed.add(inputs.order_input_id)
            orders = accept('ORDERS', source['path'])
            for input_id in inputs.refund_input_ids:
                source = self._resolve(input_id, 'REFUNDS', brand); consumed.add(input_id)
                refunds.append(accept('REFUNDS', source['path']))
        else:
            self.owner.browser.set_brand(brand)
            self._log(report_id, 'daily_collection_started', phase='daily_collection')
            def progress(message):
                self._check(report_id)
                if not isinstance(message, str) or len(message) > 200:
                    raise CollectionError('日报进度信息无效')
                with self.owner.lock: self.jobs[report_id]['progress'] = brand+' '+period_name+'：'+message
                self._save(report_id)
            files = self.owner.browser.collect_daily_trade(brand, day, staging, progress, on_file=accept, as_of=as_of, include_refunds=inputs.cancellation_data_available)
            self._check(report_id)
            if not isinstance(files, DailyTradeFiles) or not files.complete:
                raise CollectionError('平台订单或退款未完整取得，不能计算日报')
            def proof_for(path, kind):
                digest = hash_file(Path(path))
                matches = [p for p in files.evidence if p.get('kind') == kind and p.get('sha256') == digest]
                if len(matches) != 1: raise CollectionError('平台返回文件缺少唯一范围证据')
                return matches[0]
            orders = accept('ORDERS', files.orders, proof_for(files.orders, 'ORDERS'))
            for path in files.refunds: refunds.append(accept('REFUNDS', path, proof_for(path, 'REFUNDS')))
            if not files.refunds and inputs.cancellation_data_available:
                zero = [p for p in files.evidence if p.get('kind') == 'REFUNDS' and p.get('complete') is True
                        and p.get('record_count') == 0 and p.get('brand') == brand
                        and p.get('store') == store_for_brand(brand) and p.get('payment_date') == day.isoformat()]
                if len(zero) != 1: raise CollectionError('缺少退款文件或同范围的零退款证据')
                safe_zero = {key: zero[0][key] for key in ('kind', 'brand', 'store', 'payment_date', 'complete', 'record_count')}
                if 'query_evidence' in zero[0]: safe_zero['query_evidence'] = _daily_query_evidence(zero[0]['query_evidence'])
                self.evidence[report_id].append(safe_zero)
            else:
                for proof in files.evidence:
                    if proof.get('kind') != 'REFUNDS' or proof.get('record_count') != 0: continue
                    if (proof.get('brand') != brand or proof.get('store') != store_for_brand(brand)
                            or proof.get('payment_date') != day.isoformat() or proof.get('complete') is not True):
                        raise CollectionError('空退款范围证据不一致')
                    safe_zero = {key: proof[key] for key in ('kind', 'brand', 'store', 'payment_date', 'complete', 'record_count')}
                    if 'query_evidence' in proof: safe_zero['query_evidence'] = _daily_query_evidence(proof['query_evidence'])
                    self.evidence[report_id].append(safe_zero)
        self._check(report_id)
        required_codes = tuple(sorted({line.spu_code for line in orders.lines if line.report_eligible}))
        include_rprl = self.jobs[report_id]['request'].get('include_rprl', False)
        tags = (read_daily_price_tags(tuple(selections), brand, day, required_codes) if include_rprl
                else read_daily_gender_tags(tuple(selections), brand, required_codes))
        for selection in selections:
            expected = [self._resolve(item.input_id, 'PRICE', brand, item.sheet_name)['sha256']
                        for item in inputs.prices if item.sheet_name == selection.sheet_name
                        and Path(self.owner.daily_inputs[item.input_id]['path']) == selection.path]
            if len(expected) != 1 or hash_file(selection.path) != expected[0]:
                raise ReviewError('价格输入解析期间发生变化或选择重复')
        self._source(report_id, prefix+'-price-tags.json', tags)
        if tags.issues:
            with self.owner.lock:
                self.jobs[report_id]['results'][brand][period_name]['validation_issues'] = _json_source(tags.issues)
        confirmations = dict(inputs.confirmed_genders)
        saved = self.gender_confirmations()
        if brand in saved:
            stored = saved[brand]
            if any(code in stored and stored[code] != value for code,value in confirmations.items()):
                raise ReviewError('本次性别确认与已有确认冲突')
            confirmations = {**stored, **confirmations}
        self._source(report_id, prefix+'-gender-confirmations.json', confirmations)
        metrics = calculate_daily_metrics(orders, tuple(refunds), traffic, tags, include_rprl=include_rprl,
                                          confirmed_genders=confirmations,
                                          cancellation_data_available=inputs.cancellation_data_available)
        self._check(report_id)
        self._log(report_id, 'daily_calculation_finished', phase='daily_calculation')
        return metrics

    def _cleanup(self, report_id: str, consumed: set[str]):
        # Only app-owned UUID upload files and this task's dedicated staging tree.
        for input_id in consumed:
            with self.owner.lock: source = self.owner.daily_inputs.get(input_id)
            expected = self.owner.settings.app_data/'uploads'/(input_id+'.xlsx')
            if source and Path(source['path']).absolute() == expected.absolute() and not expected.is_symlink():
                expected.unlink(missing_ok=True)
                with self.owner.lock:
                    self.owner.daily_inputs.pop(input_id, None); self.owner.workbooks.pop(input_id, None)
        root = self.owner.settings.app_data/'daily-staging'/report_id
        if root.exists():
            if root.is_symlink() or root.is_junction(): raise OSError('日报暂存路径包含链接，未清理')
            for path in sorted(root.rglob('*'), key=lambda p: len(p.parts), reverse=True):
                if path.is_symlink() or path.is_junction(): raise OSError('日报暂存子目录包含链接，未清理')
                if path.is_file(): path.unlink()
                elif path.is_dir(): path.rmdir()
            root.rmdir()

    def _run(self, report_id, request, day, comparison):
        started = monotonic(); consumed = set(); metrics = {}; stop_platform = False
        job = self.jobs[report_id]
        try:
            with self.owner.lock:
                self._check(report_id)
                job.update(state='RUNNING', progress='正在生成日报')
            self._save(report_id)
            if request.trade_source == 'PLATFORM': self.owner.browser.begin(self.owner.settings.task_timeout)
            for item in request.brands:
                metrics[item.brand] = {}
                for period_name, period_day, inputs in (('current', day, item.current), ('prior', comparison, item.prior)):
                    phase_started = monotonic()
                    if inputs is None:
                        job['errors'].append({'phase': item.brand+'-'+period_name, 'code': 'MISSING_INPUT', 'message': '该期间输入未提供'})
                        continue
                    if stop_platform:
                        job['results'][item.brand][period_name]['error'] = '前序来源或留存失败，本期间未继续执行'
                        continue
                    try:
                        self._check(report_id)
                        data = self._period(report_id, item.brand, period_name, period_day, inputs, request.trade_source, consumed)
                        with self.owner.lock:
                            self._check(report_id)
                            job['results'][item.brand][period_name] = {'status': 'COMPLETE', 'metrics': data.to_dict()}
                        metrics[item.brand][period_name] = data
                    except (ReviewError, CollectionError, PlaywrightError, OSError) as exc:
                        if isinstance(exc, OSError): job['archive_status'] = 'FAILED'
                        code = 'WAITING_FOR_OPERATOR' if isinstance(exc, LoginRequired) else 'SOURCE_INCOMPLETE' if isinstance(exc, (CollectionError, PlaywrightError)) else 'INVALID_INPUT'
                        message = str(exc) if isinstance(exc, (ReviewError, CollectionError)) else '日报来源读取失败，请检查后台页面或本地文件'
                        with self.owner.lock:
                            job['results'][item.brand][period_name].update(status='UNKNOWN', error=message)
                            job['errors'].append({'phase': item.brand+'-'+period_name, 'code': code, 'message': message})
                        if request.trade_source == 'PLATFORM' and isinstance(exc, (CollectionError, PlaywrightError, OSError)): stop_platform = True
                        if job['archive_status'] == 'FAILED': stop_platform = True
                    finally:
                        with self.owner.lock: job['timings'][item.brand+'-'+period_name] = round(monotonic()-phase_started, 3)
                        self._save(report_id)
            self._check(report_id)
            pairs = {brand: (values['current'], values.get('prior')) for brand, values in metrics.items() if 'current' in values}
            if pairs: job['report_text'] = render_daily_report(day, comparison, pairs)
        except (ReviewError, CollectionError, PlaywrightError, OSError) as exc:
            if isinstance(exc, OSError): job['archive_status'] = 'FAILED'
            job['errors'].append({'phase': 'task', 'code': 'TASK_FAILED', 'message': str(exc) if isinstance(exc, (ReviewError, CollectionError)) else '日报任务无法完成，请检查运行环境'})
        except Exception as exc:
            # Worker-boundary supervisor: unexpected implementation failures must
            # leave an explicit failed task, never a successful stale snapshot.
            job['errors'].append({'phase': 'task', 'code': 'INTERNAL_ERROR',
                                  'message': '日报内部处理异常：'+type(exc).__name__+'；本次结果未完整生成'})
        finally:
            try: self._cleanup(report_id, consumed)
            except OSError:
                job.update(archive_status='FAILED')
                job['errors'].append({'phase': 'evidence', 'code': 'STAGING_CLEANUP_FAILED', 'message': '日报原始暂存文件清理失败，请检查目录权限'})
            with self.owner.lock:
                job['consumed_trade_input_ids'] = sorted(input_id for input_id in consumed
                                                         if input_id not in self.owner.daily_inputs)
                timer = self.timers.pop(report_id, None)
                if timer: timer.cancel()
                successful = sum(part['status'] == 'COMPLETE' for brand in job['results'].values() for part in brand.values())
                timed_out = any(e['code'] == 'TASK_TIMEOUT_UNCERTAIN' for e in job['errors'])
                job['state'] = 'FAILED' if timed_out else 'COMPLETED' if successful == len(request.brands)*2 and not job['errors'] and job['archive_status'] == 'SAVED' else 'PARTIAL' if successful else 'WAITING_FOR_OPERATOR' if any(e['code'] == 'WAITING_FOR_OPERATOR' for e in job['errors']) else 'FAILED'
                job.update(browser_busy=False, finished_at=_now(), progress='日报生成完成' if job['state'] == 'COMPLETED' else '日报未全部完成，请查看分项和异常')
                job['timings']['total_seconds'] = round(monotonic()-started, 3)
                try: self._log(report_id, 'daily_finished', 'INFO' if job['state'] == 'COMPLETED' else 'WARNING')
                except CollectionError:
                    job['errors'].append({'phase': 'evidence', 'code': 'LOG_WRITE_FAILED', 'message': '日报日志写入失败'})
                    job['state'] = 'PARTIAL' if successful and not timed_out else 'FAILED'
                try: self._save(report_id)
                except CollectionError:
                    job['state'] = 'PARTIAL' if successful and not timed_out else 'FAILED'
                if self.owner.active_id == report_id: self.owner.active_id = None

    def close(self):
        with self.owner.lock:
            for timer in self.timers.values(): timer.cancel()
            self.timers.clear()
