from concurrent.futures import Future, ThreadPoolExecutor
from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime
from hashlib import file_digest, sha256
from pathlib import Path
from threading import RLock
from time import monotonic
from uuid import uuid4
import logging
import os
import re

from playwright.sync_api import Error as PlaywrightError

from .domain import ACTIVE_STATUSES, CollectionError, LoginRequired, ReviewError, SHANGHAI, compare_products, compare_stage_products, find_label_conflicts, store_for_brand
from .pioneer import PRODUCT_STORE_CODES, PioneerBrowser, ProductPage
from .workbooks import SheetFilter, read_selected_sheets, validate_filter_columns
from .records import ReviewRecords, TERMINAL_STATES
from .prepared_input import validate_prepared_input
from .stop_receipts import ExecutionScope, StopReceiptScope, canonical_json, sign_stop_receipt

LOGGER = logging.getLogger(__name__)


@dataclass(frozen=True)
class Settings:
    app_data: Path
    profile: Path
    artifacts: Path
    task_timeout: int = 900
    logs: Path | None = None
    daily_artifacts: Path | None = None

    @property
    def log_root(self) -> Path:
        return self.logs if self.logs is not None else self.artifacts / 'logs'

    @property
    def daily_root(self) -> Path:
        return self.daily_artifacts if self.daily_artifacts is not None else self.artifacts / 'daily_reports'

    @classmethod
    def from_environment(cls):
        root = Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "ANF"
        install = os.environ.get('ANF_INSTALL_ROOT')
        if install:
            installation = Path(install)
            if not installation.is_absolute():
                raise CollectionError('ANF_INSTALL_ROOT 必须是业务安装目录的绝对路径')
            return cls(root, Path(os.environ.get('ANF_PROFILE_ROOT', str(root/'probes'/'pw-capability-6d3106f7dd99'))),
                       installation/'data'/'reviews', logs=installation/'logs',
                       daily_artifacts=installation/'data'/'daily_reports')
        return cls(root, Path(os.environ.get("ANF_PROFILE_ROOT", str(root / "probes" / "pw-capability-6d3106f7dd99"))),
                   Path(os.environ.get("ANF_ARTIFACT_ROOT", "D:/AI_DEV/artifacts/anf")))


def hash_file(path: Path) -> str:
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


@dataclass
class BoundReview:
    scope: StopReceiptScope
    future: Future
    receipt: dict | None = None


class ReviewService:
    def __init__(self, settings: Settings, browser_factory=None, *, stop_signers=None):
        self.settings = settings
        self.records = ReviewRecords(settings.artifacts, settings.log_root)
        try:
            self.records.recover_interrupted()
            self.records.log(None,None,'system','INFO','service_started','本地复核服务启动')
        except OSError as exc:
            self.records.close()
            raise CollectionError('本地复核记录或日志无法保存，未启动服务') from exc
        self.browser = browser_factory(settings.profile) if browser_factory else PioneerBrowser(settings.profile, enable_daily_downloads=True)
        self.executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="anf-browser")
        self.lock = RLock()
        self.workbooks: dict[str, dict] = {}
        self.daily_inputs: dict[str, dict] = {}
        self.jobs: dict[str, dict] = {}
        self.stop_signers = stop_signers or {}
        self.bound_reviews: dict[tuple[str, str], BoundReview] = {}
        self.active_id: str | None = None
        self.browser_operation = False

    def browser_call(self, operation: str, brand: str = 'ANF'):
        store_for_brand(brand)
        with self.lock:
            if self.active_id or self.browser_operation:
                raise CollectionError("后台正在执行任务，请等待完成")
            self.browser_operation = True

        def run():
            try:
                self.records.check_writable()
                self.records.log(None,None,'session','INFO',operation+'_started','后台只读操作开始')
                self.browser.set_brand(brand)
                if operation == "connect":
                    result = self.browser.connect()
                    self.records.log(None,None,'session','INFO','connect_finished','后台连接状态：'+result['status'])
                    return result
                self.browser.begin(self.settings.task_timeout)
                return self.browser.collect_activities()
            except OSError as exc:
                raise CollectionError('记录或日志无法写入，请检查安装目录权限及磁盘空间') from exc
            except (CollectionError, PlaywrightError) as exc:
                # Never log the raw Playwright message: it may contain redirect queries or call payloads.
                try:
                    self.records.log(None,None,'session','ERROR',operation+'_failed',
                                     '后台只读操作失败；错误类型：'+type(exc).__name__)
                except OSError as log_error:
                    raise CollectionError('后台操作失败且连接日志无法保存，请检查安装目录权限及磁盘空间') from log_error
                if isinstance(exc, PlaywrightError):
                    raise CollectionError("后台页面未就绪或读取超时，请检查专用 Chrome") from exc
                raise
            finally:
                with self.lock:
                    self.browser_operation = False
        return self.executor.submit(run)

    def start_review(self, workbook_id: str, sheets: list[str], activity_id: str, brand: str = 'ANF', baseline_sheet: str | None = None,
                     sheet_filters: tuple[SheetFilter,...] = (), product_source: str = 'DATA_QUERY', *,
                     p4_execution: ExecutionScope | None = None) -> dict:
        store = store_for_brand(brand)
        if product_source not in ('DATA_QUERY','PAGE'):raise ReviewError('商品采集方式无效')
        with self.lock:
            book = self.workbooks.get(workbook_id)
            if book is None:
                raise ReviewError("文件引用不存在，请重新选择文件")
            prepared = 'prepared_input' in book
            if prepared:
                validate_prepared_input(book['prepared_input'], book['prepared_task'])
                available = {s['sheet_name']: {'valid': True} for s in book['prepared_input']['sheets']}
            else:
                available = {s['name']: s for s in book['sheets']}
            if not sheets or len(set(sheets)) != len(sheets) or any(s not in available or not available[s]['valid'] for s in sheets):
                raise ReviewError("请选择存在且字段有效、不重复的工作表")
            if baseline_sheet is not None and (baseline_sheet in sheets or baseline_sheet not in available or not available[baseline_sheet]['valid']):
                raise ReviewError('累计基准必须为另一个字段有效的工作表')
            selected=sheets+([baseline_sheet] if baseline_sheet else [])
            if len({s.sheet_name for s in sheet_filters})!=len(sheet_filters) or any(s.sheet_name not in selected for s in sheet_filters):
                raise ReviewError('筛选条件必须对应所选Sheet或累计基准且不能重复')
            for config in sheet_filters:
                if prepared:
                    continue  # Already checked against the exact task below, not synthetic headers.
                meta=available[config.sheet_name]
                columns=meta.get('headers',[])
                headers=['']*(max((c['index'] for c in columns),default=-1)+1)
                for column in columns:headers[column['index']]=column['label']
                validate_filter_columns(tuple(headers),meta['fields'],config,brand)
            filters=[{'sheet_name':s.sheet_name,'price_flags':list(s.price_flags),
                      'columns':[{'column_index':c.column_index,'values':list(c.values)} for c in s.columns]}
                     for s in sheet_filters]
            payload = {"workbook_id": workbook_id, "sheets": sheets, "activity_id": activity_id, "brand": brand, "baseline_sheet": baseline_sheet,'filters':filters,'product_source':product_source}
            if prepared:
                binding = book['prepared_input']['binding']
                expected = dict(binding['parameters'])
                expected['filters'] = [{'sheet_name': f['sheet_name'], 'price_flags': f.get('price_flags', ['RL']),
                                        'columns': f.get('columns', [])} for f in expected.get('filters', [])]
                if (p4_execution is None or binding['brand'] != brand
                        or binding['task_id'] != p4_execution.task_id
                        or binding['brand_id'] != p4_execution.brand_id
                        or binding['application_id'] != p4_execution.application_id
                        or binding['shop_id'] != p4_execution.store_id
                        or any(payload[k] != expected.get(k, default) for k, default in
                               (('sheets', None), ('activity_id', None), ('baseline_sheet', None),
                                ('filters', []), ('product_source', 'DATA_QUERY')))):
                    raise ReviewError('准备结果与本次执行范围不匹配')
            if p4_execution is not None:
                signer = self.stop_signers.get(brand.lower())
                if signer is None:
                    raise CollectionError('P4_STOP_SIGNER_UNAVAILABLE')
                if (signer[0], PRODUCT_STORE_CODES[brand], book['sha256']) != (
                    p4_execution.brand_id, p4_execution.store_id, p4_execution.input_sha256,
                ) or (not prepared and hash_file(book['path']) != p4_execution.input_sha256):
                    raise ReviewError('P4_STOP_BINDING_MISMATCH')
                execution_key = (p4_execution.task_id, p4_execution.execution_id)
                existing = self.bound_reviews.get(execution_key)
                if existing is not None:
                    prior = self.jobs[existing.scope.local_run_id]
                    if existing.scope.model_dump(exclude={'local_run_id'}) == p4_execution.model_dump() and prior['request'] == payload:
                        return deepcopy(prior)
                    raise CollectionError('P4_STOP_BINDING_CONFLICT')
            if self.active_id:
                active = self.jobs.get(self.active_id)
                if p4_execution is None and active is not None and active['request'] == payload and not active.get('p4_bound'):
                    return deepcopy(active)
                raise CollectionError("已有复核任务运行中，不会启动第二个浏览器任务")
            if self.browser_operation:
                raise CollectionError("正在读取后台，请稍后开始复核")
            try:
                self.records.check_writable()
            except OSError as exc:
                raise CollectionError('记录目录或日志目录不可写，未启动复核') from exc
            review_id = uuid4().hex
            job = {"review_id": review_id, "request": payload, "state": "PENDING", "progress": "等待执行",
                   "created_at": datetime.now(SHANGHAI).isoformat(), "finished_at": None,
                   "file_name": book['file_name'], "file_sha256": book['sha256'],
                   "brand": brand, "store": store,
                   "product_check": {"status": "UNKNOWN", "sheets": []},
                   "product_progress":{'source':product_source,'page':1,'completed':0,'total':None,'retry_count':0},
                   "collection": {'schema_version': 1, 'state': 'NOT_STARTED', 'phase': 'WORKBOOK',
                       'updated_at': datetime.now(SHANGHAI).isoformat(), 'started_at': None, 'finished_at': None,
                       'source': product_source, 'error_code': None,
                       'products': {'records': 0, 'total': None, 'pages': 0, 'complete': False},
                       'activities': {'records': 0, 'total': None, 'details_read': 0, 'details_total': None,
                                      'details_failed': None, 'complete': False}},
                   "timings":{},
                   "conflict_check": {"status": "UNKNOWN", "conflicts": []}, "errors": [],
                   "evidence_path": str(self.records.result_path(review_id)),
                   "archive_status":"SAVED", "log_started_at":datetime.now(SHANGHAI).isoformat(), "log_failed":False}
            if prepared:
                job['prepared_input_sha256'] = book['prepared_input']['sha256']
            try:
                if p4_execution is not None:
                    job['p4_bound'] = True
                    self._claim_execution(execution_key)
                self.records.log(review_id,activity_id,'task','INFO','review_created','创建复核任务')
                self.records.create(job)
            except OSError as exc:
                raise CollectionError('复核记录或日志保存失败，未启动后台采集') from exc
            self.jobs[review_id] = job
            self.active_id = review_id
            args = (review_id, book, sheets, activity_id, brand, baseline_sheet, sheet_filters, product_source)
            if p4_execution is None:
                self.executor.submit(self._run_review, *args)
            else:
                scope = StopReceiptScope(**p4_execution.model_dump(), local_run_id=review_id)
                future = self.executor.submit(self._run_bound_review, *args)
                self.bound_reviews[execution_key] = BoundReview(scope, future)
            return deepcopy(job)

    def _claim_execution(self, execution_key):
        root = self.records.root / '.p4-executions'
        root.mkdir(exist_ok=True)
        if root.is_symlink() or root.is_junction():
            raise OSError('P4 execution directory cannot be linked')
        claim = root / sha256(canonical_json(execution_key)).hexdigest()
        try:
            with claim.open('xb') as record:
                record.write(b'claimed\n')
                record.flush()
                os.fsync(record.fileno())
        except FileExistsError:
            raise CollectionError('P4_STOP_PRIOR_EXECUTION_UNKNOWN') from None

    def _run_bound_review(self, review_id, *args):
        try:
            self._run_review(review_id, *args)
        finally:
            # Every review runs on this same browser-owner thread. Closing the
            # dedicated context also stops page activity left after sync calls.
            self.browser.close_review_control()
            with self.lock:
                self.active_id = None

    def stop_receipt(self, scope: StopReceiptScope) -> dict:
        with self.lock:
            bound = self.bound_reviews.get((scope.task_id, scope.execution_id))
            if bound is None or bound.scope != scope:
                raise KeyError(scope.local_run_id)
            if not bound.future.done() or bound.future.cancelled() or bound.future.exception() is not None:
                raise CollectionError('P4_STOP_NOT_CONFIRMED')
            job = self.jobs[scope.local_run_id]
            if job['state'] not in TERMINAL_STATES or job['archive_status'] != 'SAVED':
                raise CollectionError('P4_STOP_NOT_CONFIRMED')
            if bound.receipt is None:
                _, key_id, key = self.stop_signers[job['brand'].lower()]
                bound.receipt = sign_stop_receipt(bound.scope, (key_id, key))
            return deepcopy(bound.receipt)

    def get_review(self, review_id: str) -> dict:
        with self.lock:
            if review_id not in self.jobs:
                return self.records.read(review_id)
            return deepcopy(self.jobs[review_id])

    def _storage_failure(self, review_id: str, code: str):
        job = self.jobs[review_id]
        if not any(e['code']==code for e in job['errors']):
            job['errors'].append({'phase':'evidence','code':code,'message':
                                 '日志留存不完整，请检查安装目录或磁盘空间' if code=='LOG_WRITE_FAILED'
                                 else '复核快照保存失败，请检查安装目录或磁盘空间'})
        if code=='LOG_WRITE_FAILED':
            job['log_failed'] = True
        else:
            job['archive_status'] = 'FAILED'
        if 'collection' in job:
            collection = job['collection']
            safe_code = code if code in {'LOG_WRITE_FAILED', 'EVIDENCE_WRITE_FAILED'} else 'RECORD_WRITE_FAILED'
            if collection['state'] != 'UNKNOWN' or collection['error_code'] != safe_code:
                collection.update(state='UNKNOWN', error_code=safe_code, updated_at=datetime.now(SHANGHAI).isoformat())
        if job['state'] in ('COMPLETED','PARTIAL','FAILED','WAITING_FOR_OPERATOR'):
            job['state'] = 'PARTIAL'
            job['progress'] = '留存未完整成功，请查看分项结论与保存错误'

    def _checkpoint(self, review_id: str):
        with self.lock:
            try:
                self.records.save(self.jobs[review_id], self.browser.evidence)
            except OSError:
                self._storage_failure(review_id, 'EVIDENCE_WRITE_FAILED')

    def _log(self, review_id: str, phase: str, level: str, event: str, message: str):
        with self.lock:
            counts = re.search(r'(\d+)/(\d+)',message)
            try:
                self.records.log(review_id,self.jobs[review_id]['request']['activity_id'],phase,level,event,message,
                                 int(counts[1]) if counts else None,int(counts[2]) if counts else None)
            except OSError:
                self._storage_failure(review_id,'LOG_WRITE_FAILED')

    def _progress(self, review_id: str, phase: str, message: str):
        self._update(review_id,{'progress':message})
        self._log(review_id,phase,'INFO','progress',message)

    def _collection(self, review_id, **changes):
        with self.lock:
            previous = self.jobs[review_id]['collection']
            current = deepcopy(previous)
            for key, value in changes.items():
                if key in ('products', 'activities'):
                    current[key].update(value)
                else:
                    current[key] = value
            if current != previous:
                current['updated_at'] = datetime.now(SHANGHAI).isoformat()
                self._update(review_id, {'collection': current})

    def _save_product_page(self, review_id: str, page: ProductPage):
        with self.lock:
            request=self.jobs[review_id]['request']
            if page.source!=request['product_source'] or page.activity_id!=request['activity_id'] or page.store!=self.jobs[review_id]['store']:
                raise CollectionError('商品页来源、活动或店铺不一致，已停止留存')
            try:self.records.save_product_page(review_id,page)
            except OSError as exc:
                self._storage_failure(review_id,'EVIDENCE_WRITE_FAILED')
                raise CollectionError(f'第{page.page}页商品数据留存失败，采集已停止') from exc
            previous=self.jobs[review_id]['product_progress']['completed']
            self._update(review_id,{'product_progress':{'source':page.source,'page':page.page,'completed':previous+len(page.codes),
                                                        'total':page.source_total,'retry_count':page.retry_count}})
            collected = self.jobs[review_id]['collection']['products']
            self._collection(review_id, products={'records': collected['records'] + len(page.codes),
                             'total': page.source_total, 'pages': collected['pages'] + 1})
            if self.jobs[review_id]['archive_status']=='FAILED':
                raise CollectionError('商品页快照保存失败，采集已停止')

    def _update(self, review_id: str, values: dict):
        with self.lock:
            self.jobs[review_id].update(values)
            if set(values) != {'progress'}:
                self._checkpoint(review_id)

    def _error(self, review_id: str, phase: str, exc: Exception):
        if isinstance(exc, LoginRequired):
            code, message = "WAITING_FOR_OPERATOR", str(exc)
        elif isinstance(exc, (ReviewError, CollectionError)):
            code, message = "INVALID_INPUT" if isinstance(exc, ReviewError) else "INCOMPLETE_SOURCE", str(exc)
        elif isinstance(exc, PlaywrightError):
            code, message = "BROWSER_READ_FAILED", "后台页面读取未完成，请检查专用 Chrome 中的实际页面"
        else:
            code, message = "INTERNAL_ERROR", "任务发生内部错误，未将不完整结果判为成功"
        LOGGER.warning("review_phase_failed phase=%s error_type=%s", phase, type(exc).__name__)
        with self.lock:
            diagnostic = {"error_type": type(exc).__name__, "browser_stage": getattr(self.browser, 'stage', 'not_applicable')}
            if phase=='products' and self.browser.product_progress:
                self.jobs[review_id]['product_progress']=deepcopy(self.browser.product_progress)
                diagnostic['product_progress']=deepcopy(self.browser.product_progress)
            if isinstance(exc, PlaywrightError):
                # First line only: omit call logs, redirect query strings and payloads.
                diagnostic['operation'] = str(exc).splitlines()[0].split('https://')[0][:200]
            self.jobs[review_id]['errors'].append({"phase": phase, "code": code, "message": message, "diagnostic": diagnostic})
            self._log(review_id,phase,'ERROR',code,message)
            self._checkpoint(review_id)

    def _run_review(self, review_id: str, book: dict, sheets: list[str], activity_id: str, brand: str, baseline_sheet: str | None,
                     sheet_filters: tuple[SheetFilter,...] = (), product_source: str = 'DATA_QUERY'):
        started = datetime.now(SHANGHAI)
        run_started=monotonic();timings={};product_started=None
        deadline = run_started+self.settings.task_timeout
        progress = lambda message: self._progress(review_id, 'products', message)
        self.browser.evidence = []
        self._update(review_id, {"state": "RUNNING", "started_at": started.isoformat()})
        self._collection(review_id, state='RUNNING', phase='WORKBOOK', started_at=started.isoformat())
        products_activity = None
        try:
            try:
                self.browser.begin(self.settings.task_timeout)
                self.browser.set_brand(brand)
                self._log(review_id,'products','INFO','phase_started','商品复核开始')
                progress("核对已确认的原表筛选结果" if 'prepared_input' in book else "读取 Excel 全部数据行（包括隐藏行）")
                selected = sheets + ([baseline_sheet] if baseline_sheet else [])
                parsed = (validate_prepared_input(book['prepared_input'], book['prepared_task'])
                          if 'prepared_input' in book else
                          read_selected_sheets(book['path'], selected, brand=brand, stage_sheets=sheets if baseline_sheet else None,
                                               sheet_filters=sheet_filters))
                self._update(review_id,{'filter_rules':[{'sheet_name':s.sheet_name,'price_flags':s.price_flags,
                                                        'columns':s.applied_filters} for s in parsed]})
                file_sheets = parsed[:len(sheets)]
                baseline = parsed[-1] if baseline_sheet else None
                if baseline:
                    # Validate the additive file contract before spending time collecting the backend.
                    for s in file_sheets:
                        compare_stage_products(s.sheet_name, baseline.sheet_name, baseline.codes, s.codes, s.new_codes, [])
                if 'prepared_input' not in book and hash_file(book['path']) != book['sha256']:
                    raise ReviewError("上传文件在解析期间发生变化")
                timings['excel_seconds']=round(monotonic()-run_started,3)
                product_started=monotonic()
                self._collection(review_id, phase='PRODUCTS')
                products_activity, codes = self.browser.collect_products(activity_id, progress,product_source,
                                                                         lambda page:self._save_product_page(review_id,page))
                results = []
                for s in file_sheets:
                    compared = (compare_stage_products(s.sheet_name, baseline.sheet_name, baseline.codes, s.codes, s.new_codes, codes)
                                if baseline else compare_products(s.sheet_name, s.codes, codes))
                    results.append(dict(compared, file_data_rows=s.data_rows,price_flags=s.price_flags,applied_filters=s.applied_filters))
                self._update(review_id, {"product_check": {"status": "MISMATCH" if any(r['status']=='MISMATCH' for r in results) else "MATCH",
                                                          "source":product_source,"activity": products_activity.public(), "sheets": results}})
                self._collection(review_id, products={'complete': True})
            except Exception as exc:
                # The task boundary owns failure presentation; unexpected exceptions are visible, never swallowed.
                self._error(review_id, "products", exc)
            finally:
                if product_started is not None:timings['products_seconds']=round(monotonic()-product_started,3)
                self._update(review_id,{'timings':deepcopy(timings)})

            conflicts_started=monotonic()
            try:
                progress = lambda message: self._progress(review_id, 'conflicts', message)
                self._log(review_id,'conflicts','INFO','phase_started','标签复核开始')
                self._checkpoint(review_id)
                progress("扫描同店铺活动和展示标签")
                self._collection(review_id, phase='ACTIVITIES')
                rows = self.browser.collect_activities(progress)
                eligible = [r for r in rows if r['status'] in ACTIVE_STATUSES and datetime.fromisoformat(r['end']) >= started]
                self._collection(review_id, activities={'records': len(rows), 'total': len(rows),
                                 'details_total': len(eligible)})
                activities, complete, details_failed = [], True, 0
                for index, row in enumerate(eligible, 1):
                    if monotonic() >= deadline:
                        raise CollectionError("完整任务超时，标签扫描未完成")
                    progress(f"读取活动标签：{index}/{len(eligible)}（{row['activity_id']}）")
                    try:
                        try:
                            activity, _ = self.browser.read_activity(row['activity_id'], row)
                        except Exception:
                            # Count only an actual independent detail read that
                            # failed, not list/product/storage/consistency errors.
                            details_failed += 1
                            self._collection(review_id, activities={'details_failed': details_failed})
                            raise
                        activities.append(activity)
                        self._collection(review_id, activities={'details_read': len(activities),
                                                               'details_failed': details_failed})
                        if products_activity and activity.activity_id == products_activity.activity_id and activity != products_activity:
                            raise CollectionError("商品采集与标签扫描之间活动详情发生变化")
                    except Exception as exc:
                        complete = False
                        self._error(review_id, "conflicts", exc)
                final_rows = self.browser.collect_activities(progress)
                final_candidates = [r for r in final_rows if r['status'] in ACTIVE_STATUSES and datetime.fromisoformat(r['end']) >= started]
                if eligible != final_candidates:
                    raise CollectionError("标签扫描期间候选活动集合、状态或时间变化")
                conflicts = find_label_conflicts(activities, started, brand=brand)
                self._update(review_id, {"conflict_check": {
                    "status": ("CONFLICT" if conflicts else "CLEAR") if complete else "UNKNOWN",
                    "conflicts": conflicts, "source_activity_count": len(rows), "candidate_count": len(eligible),
                    "details_read": len(activities), "activities": [a.public() for a in activities],
                    "collected_at": started.isoformat()}})
                self._collection(review_id, activities={'complete': complete, 'details_failed': details_failed})
            except Exception as exc:
                self._error(review_id, "conflicts", exc)
            finally:
                timings['conflicts_seconds']=round(monotonic()-conflicts_started,3)
        finally:
            with self.lock:
                job = self.jobs[review_id]
                timings['total_seconds']=round(monotonic()-run_started,3)
                job['timings']=timings
                successful = sum(job[k]['status'] != 'UNKNOWN' for k in ('product_check', 'conflict_check'))
                job['state'] = "COMPLETED" if successful == 2 and not job['errors'] else "PARTIAL" if successful else "FAILED"
                if not successful and any(e['code']=='WAITING_FOR_OPERATOR' for e in job['errors']):
                    job['state'] = "WAITING_FOR_OPERATOR"
                job['finished_at'] = datetime.now(SHANGHAI).isoformat()
                errors = job['errors']
                waiting = any(e['code'] == 'WAITING_FOR_OPERATOR' for e in errors)
                complete = job['collection']['products']['complete'] and job['collection']['activities']['complete'] and not errors
                code = 'WAITING_FOR_OPERATOR' if waiting else errors[0]['code'] if errors else None
                allowed = {'INVALID_INPUT', 'INCOMPLETE_SOURCE', 'WAITING_FOR_OPERATOR', 'BROWSER_READ_FAILED',
                           'INTERNAL_ERROR', 'EVIDENCE_WRITE_FAILED', 'RECORD_WRITE_FAILED', 'LOG_WRITE_FAILED'}
                self._collection(review_id, state='COMPLETED' if complete else 'WAITING_LOGIN' if waiting else 'INCOMPLETE',
                                 finished_at=job['finished_at'], error_code=code if code in allowed else 'INTERNAL_ERROR' if code else None)
                job['progress'] = "复核完成" if job['state']=='COMPLETED' else "复核未全部完成，请查看分项结果与原因"
                self._log(review_id,'task','INFO','review_finished','复核结束：'+job['state'])
                self._checkpoint(review_id)
                if not job.get('p4_bound'):
                    self.active_id = None
            LOGGER.info("review_finished id=%s state=%s", review_id, job['state'])

    def close(self):
        if isinstance(self.browser, PioneerBrowser):
            self.browser.stopping.set()
        try:
            self.executor.submit(self.browser.close).result()
        finally:
            self.executor.shutdown(wait=True)
            self.records.close()
