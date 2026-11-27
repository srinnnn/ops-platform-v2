"""Daily report snapshots, manual drafts and audit readback under the shared owner."""
from copy import deepcopy
from datetime import date, datetime, timedelta
import json
import os
from pathlib import Path
import re
from uuid import uuid4

from . import records as audit_records
from .domain import ReviewError, SHANGHAI
from .records import LOG_RETENTION_DAYS, REVIEW_ID, TERMINAL_STATES, ReviewRecords

DAILY_SOURCE_NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9_-]*\.json\Z')


class DailyDraftConflict(ReviewError):
    """The saved manual draft advanced beyond the caller's expected revision."""


class DailyRecords:
    """Use one application owner/lock and logger; never acquire a second owner."""

    def __init__(self, root: Path, audit: ReviewRecords):
        root = root.absolute()
        for folder in (root, *root.parents):
            if folder.is_symlink() or folder.is_junction():
                raise OSError('日报目录不能使用链接')
        self.root, self.audit, self.lock = root.resolve(), audit, audit.lock
        if self.root == audit.root:
            raise ReviewError('日报与活动复核必须使用不同的结果目录')
        with self.lock:
            self.root.mkdir(parents=True, exist_ok=True)

    def _path(self, report_id: str, name: str = 'result.json') -> Path:
        if not isinstance(report_id, str) or not REVIEW_ID.fullmatch(report_id):
            raise KeyError(report_id)
        folder = self.root / report_id
        destination = folder / name
        for candidate in (self.root, folder, destination, destination.with_suffix('.tmp')):
            if candidate.is_symlink() or candidate.is_junction():
                raise KeyError(report_id)
        return destination

    @staticmethod
    def _validate_job(job: dict, report_id: str):
        if (not isinstance(job, dict) or job.get('report_id') != report_id
                or job.get('state') not in TERMINAL_STATES | {'PENDING', 'RUNNING'}
                or not isinstance(job.get('request'), dict)
                or not isinstance(job.get('report_date'), str)
                or not isinstance(job.get('errors', []), list)):
            raise ValueError('日报记录字段无效')
        if date.fromisoformat(job['report_date']).isoformat() != job['report_date']:
            raise ValueError('日报日期无效')
        if datetime.fromisoformat(job['created_at']).tzinfo is None:
            raise ValueError('日报创建时间缺少时区')
        if 'report_text' in job and not isinstance(job['report_text'], str):
            raise ValueError('日报计算文字无效')
        revision = job.get('draft_revision', 0)
        if type(revision) is not int or revision < 0 or not isinstance(job.get('draft_text', ''), str):
            raise ValueError('日报人工稿字段无效')
        if ('has_manual_draft' in job and (type(job['has_manual_draft']) is not bool
                or job['has_manual_draft'] != (revision > 0))):
            raise ValueError('日报人工稿版本与状态不一致')

    def _read_envelope(self, report_id: str) -> dict:
        envelope = json.loads(self._path(report_id).read_text(encoding='utf-8'))
        if envelope.get('kind') != 'DAILY_REPORT' or envelope.get('charter_version') not in (13, 14):
            raise ValueError('非本版本日报记录')
        self._validate_job(envelope['result'], report_id)
        if not isinstance(envelope.get('source_evidence'), list):
            raise ValueError('日报来源证据无效')
        return envelope

    def create(self, job: dict):
        with self.lock:
            self._validate_job(job, job.get('report_id'))
            self._path(job['report_id']).parent.mkdir(exist_ok=False)
            self.save(job, [])

    def _write_text(self, destination: Path, text: str):
        if destination.is_symlink() or destination.is_junction():
            raise OSError('日报文字文件不能使用链接')
        temporary = destination.with_name(destination.name + '.' + uuid4().hex + '.tmp')
        try:
            with temporary.open('x', encoding='utf-8', newline='') as stream:
                stream.write(text)
                stream.flush()
                os.fsync(stream.fileno())
            temporary.replace(destination)
        finally:
            temporary.unlink(missing_ok=True)

    def save(self, job: dict, evidence: list[dict]):
        with self.lock:
            report_id = job.get('report_id')
            self._validate_job(job, report_id)
            if not isinstance(evidence, list):
                raise ReviewError('日报证据必须为列表')
            destination = self._path(report_id)
            saved = deepcopy(job)
            saved.pop('materialization_errors', None)
            if destination.exists():
                previous = self._read_envelope(report_id)['result']
                for field, default in (('draft_text', ''), ('draft_revision', 0), ('has_manual_draft', False)):
                    saved[field] = previous.get(field, default)
                if 'draft_updated_at' in previous:
                    saved['draft_updated_at'] = previous['draft_updated_at']
            else:
                saved.update(draft_text='', draft_revision=0, has_manual_draft=False)
            self.audit._write(destination, {'kind': 'DAILY_REPORT', 'charter_version': 14,
                                           'result': saved, 'source_evidence': deepcopy(evidence)})
            if 'report_text' in saved:
                self._write_text(self._path(report_id, 'report.txt'), saved['report_text'])
            if saved['has_manual_draft']:
                self._write_text(self._path(report_id, 'draft.txt'), saved['draft_text'])

    def read(self, report_id: str) -> dict:
        with self.lock:
            try:
                job = self._read_envelope(report_id)['result']
            except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
                raise KeyError(report_id) from exc
            errors = []
            for field, name in (('report_text', 'report.txt'), ('draft_text', 'draft.txt')):
                if field not in job or field == 'draft_text' and not job.get('has_manual_draft'):
                    continue
                try:
                    if self._path(report_id, name).read_text(encoding='utf-8') != job[field]:
                        errors.append(name)
                except (OSError, ValueError, KeyError):
                    errors.append(name)
            if errors:
                job.update(archive_status='FAILED', materialization_errors=errors)
            return job

    def _folders(self):
        if self.root.is_symlink() or self.root.is_junction():
            raise OSError('日报目录不能使用链接')
        return [folder for folder in self.root.iterdir() if REVIEW_ID.fullmatch(folder.name)
                and folder.is_dir() and not folder.is_symlink() and not folder.is_junction()]

    def recover_interrupted(self):
        with self.lock:
            for folder in self._folders():
                try:
                    envelope = self._read_envelope(folder.name)
                except (OSError, ValueError, KeyError, TypeError, AttributeError):
                    continue  # Query exposes corruption rather than deleting/replacing evidence.
                job = envelope['result']
                if job['state'] not in ('PENDING', 'RUNNING'):
                    continue
                job.update(state='INTERRUPTED', browser_busy=False, finished_at=audit_records.local_now().isoformat(),
                           progress='上次日报异常中断；保留已完成分项，不自动重新采集')
                job.setdefault('errors', []).append({'phase': 'task', 'code': 'PROCESS_INTERRUPTED',
                                                     'message': '上次任务未正常结束，未完成分项保持未知'})
                self.save(job, envelope['source_evidence'])
                if job.get('log_started_at'):
                    self.audit.log(None, None, 'task', 'ERROR', 'PROCESS_INTERRUPTED',
                                   '日报异常中断，未自动重新执行', daily_report_id=folder.name)

    @staticmethod
    def _pagination(page: int, page_size: int):
        if type(page) is not int or page < 1 or type(page_size) is not int or not 1 <= page_size <= 200:
            raise ReviewError('分页需要正整数页码及1至200条页大小')

    @staticmethod
    def _brand_codes(job: dict) -> list[str]:
        """Normalize history display without rewriting the original API request."""
        explicit = job.get('brands')
        if isinstance(explicit, list):
            entries = explicit
            if any(not isinstance(entry, str) for entry in entries):
                raise ValueError('日报品牌代码列表损坏')
            codes = entries
        else:
            entries = job['request'].get('brands')
            if entries is None:
                entries = [job['brand']] if job.get('brand') else list(explicit or {})
            if not isinstance(entries, list):
                raise ValueError('日报请求品牌列表损坏')
            if all(isinstance(entry, str) for entry in entries):
                codes = entries
            elif all(isinstance(entry, dict) for entry in entries):
                codes = [entry.get('brand') for entry in entries]
            else:
                raise ValueError('日报请求品牌列表类型混杂')
        if not codes or any(code not in ('ANF', 'HCO') for code in codes) or len(set(codes)) != len(codes):
            raise ValueError('日报品牌代码无效或重复')
        return list(codes)

    def query(self, brand: str | None = None, start_date: date | None = None,
              end_date: date | None = None, page: int = 1, page_size: int = 20) -> dict:
        self._pagination(page, page_size)
        if brand is not None and brand not in ('ANF', 'HCO'):
            raise ReviewError('日报品牌无效')
        if start_date and end_date and start_date > end_date:
            raise ReviewError('开始日期不得晚于结束日期')
        items, corrupt_count = [], 0
        with self.lock:
            for folder in self._folders():
                try:
                    job = self.read(folder.name)
                    brands = self._brand_codes(job)
                    day = date.fromisoformat(job['report_date'])
                    if brand and brand not in brands or start_date and day < start_date or end_date and day > end_date:
                        continue
                    items.append({'report_id': folder.name, 'report_date': job['report_date'],
                                  'created_at': job['created_at'], 'state': job['state'],
                                  'brands': brands, 'has_manual_draft': job.get('has_manual_draft', False),
                                  'draft_revision': job.get('draft_revision', 0), 'record_status': 'AVAILABLE',
                                  'archive_status': job.get('archive_status', 'SAVED')})
                except (KeyError, ValueError, TypeError, AttributeError):
                    corrupt_count += 1
                    if not any((brand, start_date, end_date)):
                        items.append({'report_id': folder.name, 'created_at': None, 'record_status': 'CORRUPT',
                                      'message': '日报记录损坏，无法读取结果'})
        items.sort(key=lambda item: (datetime.fromisoformat(item['created_at']).timestamp()
                                     if item.get('created_at') else 0, item['report_id']), reverse=True)
        return {'items': items[(page-1)*page_size:page*page_size], 'total': len(items),
                'page': page, 'page_size': page_size, 'corrupt_count': corrupt_count}

    def save_source(self, report_id: str, name: str, payload: dict | list):
        if not isinstance(name, str) or len(name) > 128 or not DAILY_SOURCE_NAME.fullmatch(name):
            raise ReviewError('日报来源文件名无效')
        if not isinstance(payload, (dict, list)):
            raise ReviewError('日报来源需要脱敏JSON对象或列表')
        with self.lock:
            self._read_envelope(report_id)
            folder = self._path(report_id, 'sources')
            folder.mkdir(exist_ok=True)
            destination = folder / name
            if destination.exists() or destination.is_symlink() or destination.with_suffix('.tmp').is_symlink():
                raise FileExistsError('日报来源已保存或路径异常，不能覆盖')
            self.audit._write(destination, deepcopy(payload))

    def save_draft(self, report_id: str, text: str, expected_revision: int) -> dict:
        if (not isinstance(text, str) or len(text.encode('utf-8')) > 1024 * 1024
                or type(expected_revision) is not int or expected_revision < 0):
            raise ReviewError('人工稿需要文本及非负整数版本号，大小不超过1MiB')
        with self.lock:
            try:
                envelope = self._read_envelope(report_id)
            except (FileNotFoundError, ValueError, KeyError, TypeError, AttributeError) as exc:
                raise KeyError(report_id) from exc
            job = envelope['result']
            if job.get('draft_revision', 0) != expected_revision:
                raise DailyDraftConflict('人工稿已更新，请重新读取后再保存')
            job.update(draft_text=text, draft_revision=expected_revision+1, has_manual_draft=True,
                       draft_updated_at=audit_records.local_now().isoformat())
            self.audit._write(self._path(report_id), envelope)
            self._write_text(self._path(report_id, 'draft.txt'), text)
            return self.read(report_id)

    def logs(self, report_id: str, level: str | None = None, phase: str | None = None,
             page: int = 1, page_size: int = 100) -> dict:
        self._pagination(page, page_size)
        if level is not None and level not in ('INFO', 'WARNING', 'ERROR'):
            raise ReviewError('日志级别无效')
        job = self.read(report_id)
        result = {'availability': 'AVAILABLE', 'items': [], 'total': 0, 'page': page, 'page_size': page_size}
        if not job.get('log_started_at'):
            result['availability'] = 'LEGACY_NOT_RECORDED'
            return result
        try:
            start_stamp = datetime.fromisoformat(job['log_started_at'])
            end_stamp = datetime.fromisoformat(job.get('finished_at') or audit_records.local_now().isoformat())
            if start_stamp.tzinfo is None or end_stamp.tzinfo is None:
                raise ValueError('日志时间缺少时区')
            start, end = start_stamp.astimezone(SHANGHAI).date(), end_stamp.astimezone(SHANGHAI).date()
            cutoff = audit_records.local_now().date() - timedelta(days=LOG_RETENTION_DAYS-1)
            if end < cutoff:
                result['availability'] = 'EXPIRED'
                return result
            rows = []
            with self.lock:
                for path in sorted(self.audit.log_root.glob('????-??-??.jsonl')):
                    try:
                        day = date.fromisoformat(path.stem)
                    except ValueError:
                        continue
                    if day < max(start, cutoff) or day > end:
                        continue
                    if path.is_symlink() or path.is_junction():
                        raise OSError('日志文件不能是链接')
                    with path.open(encoding='utf-8') as stream:
                        for line in stream:
                            row = json.loads(line)
                            if row.get('daily_report_id') == report_id:
                                rows.append(row)
            filtered = [row for row in rows if (not level or row['level'] == level) and (not phase or row['phase'] == phase)]
            result.update(total=len(filtered), items=filtered[(page-1)*page_size:page*page_size])
            if not rows or job.get('log_failed'):
                result['availability'] = 'READ_FAILED'
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            result.update(availability='READ_FAILED', items=[], total=0)
        return result
