"""Task snapshots and bounded local operational logs. No browser or credentials."""
from copy import deepcopy
from dataclasses import asdict
from hashlib import sha256
from datetime import date, datetime, timedelta
import json
import logging
import os
from pathlib import Path
import re
from threading import RLock
from uuid import uuid4

from .domain import CollectionError, ReviewError, SHANGHAI
from .pioneer import ProductPage

REVIEW_ID = re.compile(r'[a-f0-9]{32}\Z')
TERMINAL_STATES = {'COMPLETED', 'PARTIAL', 'FAILED', 'WAITING_FOR_OPERATOR', 'INTERRUPTED'}
LOG_RETENTION_DAYS = 90


def local_now() -> datetime:
    return datetime.now(SHANGHAI)


class StrictFileHandler(logging.FileHandler):
    def handleError(self, record):
        # Standard logging otherwise reports an I/O error to stderr and continues silently.
        raise OSError('运行日志写入失败')


class ReviewRecords:
    def __init__(self, root: Path, log_root: Path):
        self.root, self.log_root = root.resolve(), log_root.resolve()
        self.lock = RLock()
        self.owner = None
        self.handler = None
        self.log_day = None
        self.logger = logging.Logger('anf.local_records', level=logging.INFO)
        try:
            self.root.mkdir(parents=True, exist_ok=True)
            self.log_root.mkdir(parents=True, exist_ok=True)
            self.owner = (self.root / '.owner.lock').open('a+b')
            if self.owner.tell() == 0:
                self.owner.write(b'0'); self.owner.flush()
            self.owner.seek(0)
            if os.name == 'nt':
                import msvcrt
                msvcrt.locking(self.owner.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(self.owner.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.check_writable()
            self.cleanup_logs()
        except OSError as exc:
            self.close()
            raise CollectionError(f'记录目录不可写或已被另一实例占用：{self.root}；日志：{self.log_root}') from exc

    def check_writable(self):
        for directory in (self.root, self.log_root):
            probe = directory / ('.write-check-'+uuid4().hex)
            try:
                with probe.open('xb') as stream:
                    stream.write(b'check'); stream.flush()
                probe.unlink()
            finally:
                if probe.exists():
                    probe.unlink()

    def result_path(self, review_id: str) -> Path:
        if not REVIEW_ID.fullmatch(review_id):
            raise KeyError(review_id)
        folder = self.root / review_id
        destination = folder / 'result.json'
        if folder.is_symlink() or folder.is_junction() or destination.is_symlink():
            raise KeyError(review_id)
        return destination

    def create(self, job: dict):
        with self.lock:
            self.result_path(job['review_id']).parent.mkdir(exist_ok=False)
            self.save(job, [])

    def save(self, job: dict, source_evidence: list[dict]):
        with self.lock:
            destination = self.result_path(job['review_id'])
            request = job.get('request', {})
            evidence = {'result': deepcopy(job), 'source_evidence': source_evidence,
                        'policy_version':'1.5.3', 'charter_version':12, 'adapter':'PLAYWRIGHT',
                        'rules':{'brand':job.get('brand','ANF'),'store':job.get('store'),
                                 'flag':'PER_SHEET' if request.get('filters') else 'RL',
                                 'sheet_filters':job.get('filter_rules',[]),
                                 'match':'exact_spu','timezone':'Asia/Shanghai','interval':'closed',
                                 'baseline_sheet':request.get('baseline_sheet'),
                                 'stage_marker':'sale专区=Y-新增' if request.get('baseline_sheet') else None}}
            self._write(destination, evidence)

    def _write(self, destination: Path, evidence: dict):
        temporary = destination.with_suffix('.tmp')
        with temporary.open('w', encoding='utf-8') as stream:
            json.dump(evidence, stream, ensure_ascii=False, indent=2)
            stream.flush(); os.fsync(stream.fileno())
        temporary.replace(destination)

    def save_product_page(self, review_id: str, page: ProductPage):
        with self.lock:
            folder=self.result_path(review_id).parent
            for name in ('products','pages'):
                folder=folder/name
                if folder.is_symlink() or folder.is_junction():raise OSError('商品页目录不可使用链接')
                folder.mkdir(exist_ok=True)
            destination=folder/f'{page.page:06d}.json'
            if destination.exists() or destination.is_symlink():raise OSError('商品页已保存，不能覆盖')
            record=asdict(page)
            record['fingerprint']=sha256('\0'.join(page.codes).encode()).hexdigest()
            self._write(destination,record)

    def read(self, review_id: str) -> dict:
        with self.lock:
            try:
                saved = json.loads(self.result_path(review_id).read_text(encoding='utf-8'))['result']
                if saved['review_id'] != review_id or saved['state'] not in TERMINAL_STATES | {'PENDING','RUNNING'}:
                    raise KeyError(review_id)
                if not isinstance(saved.get('errors', []), list):
                    raise KeyError(review_id)
                return saved
            except (OSError, ValueError, KeyError, TypeError) as exc:
                raise KeyError(review_id) from exc

    def _folders(self):
        return [p for p in self.root.iterdir() if REVIEW_ID.fullmatch(p.name)
                and p.is_dir() and not p.is_symlink() and not p.is_junction()]

    def recover_interrupted(self):
        with self.lock:
            for folder in self._folders():
                try:
                    job = self.read(folder.name)
                except KeyError:
                    continue  # History explicitly exposes malformed records.
                if job['state'] not in ('PENDING','RUNNING'):
                    continue
                path = self.result_path(folder.name)
                evidence = json.loads(path.read_text(encoding='utf-8'))
                job.update(state='INTERRUPTED', finished_at=local_now().isoformat(),
                           progress='上次运行异常中断；保留已完成分项，不自动重新采集')
                collection = job.get('collection')
                if isinstance(collection, dict) and collection.get('schema_version') == 1:
                    collection.update(state='UNKNOWN', error_code='INTERNAL_ERROR',
                                      updated_at=job['finished_at'], finished_at=job['finished_at'])
                job.setdefault('errors', []).append({'phase':'task','code':'PROCESS_INTERRUPTED',
                                                     'message':'上次任务未正常结束，未完成分项仍为未完成'})
                evidence['result'] = job
                self._write(path, evidence)
                if job.get('log_started_at'):
                    self.log(job['review_id'],job.get('request',{}).get('activity_id'),
                             'task','ERROR','PROCESS_INTERRUPTED','上次任务异常中断，未自动重新采集')

    def history(self, brand: str | None = None, activity_id: str | None = None,
                start_date: date | None = None, end_date: date | None = None,
                page: int = 1, page_size: int = 20) -> dict:
        if start_date and end_date and start_date > end_date:
            raise ReviewError('开始日期不得晚于结束日期')
        items, corrupt_count = [], 0
        with self.lock:
            for folder in self._folders():
                try:
                    job = self.read(folder.name)
                    if (not isinstance(job.get('product_check'),dict) or not isinstance(job.get('conflict_check'),dict)
                            or not isinstance(job['product_check'].get('sheets'),list)
                            or not isinstance(job['conflict_check'].get('conflicts'),list)):
                        raise ValueError('复核分项字段损坏')
                    timestamp = job.get('created_at')
                    created = datetime.fromisoformat(timestamp) if timestamp else None
                    if created and created.tzinfo is None:
                        raise ValueError('记录时间缺少时区')
                    created = created.astimezone(SHANGHAI) if created else None
                    item = {'review_id':folder.name,'created_at':timestamp,
                            'activity_id':job.get('request',{}).get('activity_id'),
                            'brand':job.get('brand','ANF'),'file_name':job.get('file_name','未记录'),
                            'state':job['state'],'product_status':job.get('product_check',{}).get('status','UNKNOWN'),
                            'conflict_status':job.get('conflict_check',{}).get('status','UNKNOWN'),
                            'product_source':job.get('request',{}).get('product_source','PAGE'),
                            'record_status':'AVAILABLE'}
                    if brand and item['brand'] != brand or activity_id and item['activity_id'] != activity_id:
                        continue
                    if start_date and (created is None or created.date() < start_date):
                        continue
                    if end_date and (created is None or created.date() > end_date):
                        continue
                    items.append(item)
                except (KeyError, ValueError, TypeError, AttributeError):
                    corrupt_count += 1
                    if not any((brand, activity_id, start_date, end_date)):
                        items.append({'review_id':folder.name,'created_at':None,'record_status':'CORRUPT',
                                      'message':'记录损坏或字段无效，无法判断复核结果'})
        items.sort(key=lambda r: (datetime.fromisoformat(r['created_at']).timestamp() if r.get('created_at') else 0,
                                  r['review_id']), reverse=True)
        return {'items':items[(page-1)*page_size:page*page_size], 'total':len(items),
                'page':page,'page_size':page_size,'corrupt_count':corrupt_count,
                'storage':{'reviews_path':str(self.root),'logs_path':str(self.log_root),
                           'log_retention_days':LOG_RETENTION_DAYS,'result_retention':'PERMANENT'}}

    def cleanup_logs(self):
        cutoff = local_now().date()-timedelta(days=LOG_RETENTION_DAYS-1)
        for path in self.log_root.glob('????-??-??.jsonl'):
            if path.is_symlink() or not path.is_file():
                continue
            try:
                day = date.fromisoformat(path.stem)
            except ValueError:
                continue
            if day < cutoff:
                path.unlink()

    def log(self, review_id: str | None, activity_id: str | None, phase: str, level: str,
            event: str, message: str, current: int | None = None, total: int | None = None,
            daily_report_id: str | None = None):
        if daily_report_id is not None and not REVIEW_ID.fullmatch(daily_report_id):
            raise ReviewError('日报任务ID无效')
        with self.lock:
            now = local_now()
            if self.log_day != now.date():
                self._close_handler()
                self.cleanup_logs()
                destination = self.log_root/f'{now.date()}.jsonl'
                if destination.is_symlink():
                    raise OSError('日志文件不能是符号链接')
                self.handler = StrictFileHandler(destination, encoding='utf-8')
                self.handler.setFormatter(logging.Formatter('%(message)s'))
                self.logger.addHandler(self.handler)
                self.log_day = now.date()
            row = {'timestamp':now.isoformat(),'level':level,'review_id':review_id,'activity_id':activity_id,
                   'phase':phase,'event':event,'message':message,'current':current,'total':total}
            if daily_report_id is not None:
                row['daily_report_id'] = daily_report_id
            self.logger.log({'INFO':logging.INFO,'WARNING':logging.WARNING,'ERROR':logging.ERROR}[level],
                            json.dumps(row, ensure_ascii=False))

    def logs(self, review_id: str, level: str | None = None, phase: str | None = None,
             page: int = 1, page_size: int = 100) -> dict:
        job = self.read(review_id)
        result = {'availability':'AVAILABLE','items':[],'total':0,'page':page,'page_size':page_size}
        if not job.get('log_started_at'):
            result['availability'] = 'NOT_RECORDED'; return result
        try:
            start = datetime.fromisoformat(job['log_started_at']).astimezone(SHANGHAI).date()
            end = datetime.fromisoformat(job.get('finished_at') or local_now().isoformat()).astimezone(SHANGHAI).date()
            cutoff = local_now().date()-timedelta(days=LOG_RETENTION_DAYS-1)
            if end < cutoff:
                result['availability'] = 'EXPIRED'; return result
            rows = []
            with self.lock:
                for path in sorted(self.log_root.glob('????-??-??.jsonl')):
                    try:
                        day = date.fromisoformat(path.stem)
                    except ValueError:
                        continue
                    if path.is_symlink() or day < max(start,cutoff) or day > end:
                        continue
                    with path.open(encoding='utf-8') as stream:
                        for line in stream:
                            row = json.loads(line)
                            if row['review_id'] == review_id:
                                rows.append(row)
            if not rows or job.get('log_failed'):
                result['availability'] = 'ERROR'
            filtered = [r for r in rows if (not level or r['level']==level) and (not phase or r['phase']==phase)]
            result.update(total=len(filtered), items=filtered[(page-1)*page_size:page*page_size])
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            result['availability'] = 'ERROR'
        return result

    def _close_handler(self):
        if self.handler:
            self.logger.removeHandler(self.handler)
            self.handler.close()
            self.handler = None

    def close(self):
        self._close_handler()
        if self.owner:
            self.owner.close()
            self.owner = None
