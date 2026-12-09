"""Brand-bound catalog export UI adapter. Live contracts are closed until evidenced."""
from datetime import datetime, timedelta, timezone
from dataclasses import asdict
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
from urllib.parse import urlsplit
from uuid import uuid4
from zipfile import BadZipFile, ZipFile

from .catalog_exports import (CatalogExportIntent, CatalogExportSubmission,
    CatalogExportPart, CatalogExportPoll, CatalogExportFile, catalog_export_task_count)
from .domain import GenerationError


CATALOG_EXPORT_CHECKS = ('all_goods_scope','split_10000_spu',
    'sku_total_standard_prices','scoped_task_identity','download_complete',
    'record_status_mapping','record_order_newest_first')
CATALOG_URL = 'https://weisas-admin.baozun.com/newframe/#/commodity/commoditylibrary'
RECORD_PATH = '/api/admin/v1/file/export/page/list'
EXPORT_PATH = '/api/admin/v1/item/batch/export'


def _utc(value: str) -> datetime:
    parsed = datetime.fromisoformat(value.replace('Z','+00:00'))
    # Platform createTime is displayed in the merchant's Asia/Shanghai timezone.
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone(timedelta(hours=8)))
    return parsed.astimezone(timezone.utc)


def _safe_directory(path: Path) -> Path:
    absolute = path.absolute()
    if absolute.resolve()!=absolute or any(p.is_symlink() for p in (absolute,*absolute.parents)):
        raise GenerationError('CATALOG_EXPORT_UNSAFE_PATH')
    return absolute


def _file_hash(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda:stream.read(1024*1024),b''):
            digest.update(chunk)
    return digest.hexdigest()


def _intent_hash(intent: CatalogExportIntent) -> str:
    value=asdict(intent)
    if intent.container_format=='XLSX' and intent.exclusive_operator is False:
        value.pop('container_format');value.pop('exclusive_operator')
    return hashlib.sha256(json.dumps(value,sort_keys=True,separators=(',',':')).encode()).hexdigest()


def _all_goods_scope(query,store_id: str) -> bool:
    """Only observed pagination fields may accompany the unfiltered type=2 scope."""
    return (isinstance(query,dict) and set(query).issubset({'type','storeId','page','pageSize','pageOrders'})
            and type(query.get('type')) is int and query['type']==2
            and str(query.get('storeId'))==store_id)


def _validate_download_archive(path: Path,intent: CatalogExportIntent) -> int:
    if path.stat().st_size>128*1024*1024:
        raise GenerationError('CATALOG_EXPORT_DOWNLOAD_INVALID')
    with ZipFile(path) as archive:
        if intent.container_format=='XLSX':
            if archive.testzip() is not None or 'xl/workbook.xml' not in archive.namelist():
                raise GenerationError('CATALOG_EXPORT_DOWNLOAD_INVALID')
            return 1
        members=archive.infolist()
        if len(members)!=intent.expected_parts or len({m.filename for m in members})!=len(members):
            raise GenerationError('CATALOG_EXPORT_ARCHIVE_PARTS_INVALID')
        if sum(m.file_size for m in members)>512*1024*1024:
            raise GenerationError('CATALOG_EXPORT_ARCHIVE_LIMIT')
        for member in members:
            name=member.filename;parts=PurePosixPath(name).parts
            if (not name or name.startswith('/') or '\\' in name or ':' in name
                    or any(p in ('','.', '..') for p in name.split('/'))
                    or len(parts)!=1 or not name.lower().endswith('.xlsx')
                    or member.flag_bits&1 or stat.S_ISLNK(member.external_attr>>16)
                    or member.file_size>128*1024*1024):
                raise GenerationError('CATALOG_EXPORT_ARCHIVE_UNSAFE')
        if archive.testzip() is not None:
            raise GenerationError('CATALOG_EXPORT_DOWNLOAD_INVALID')
        return len(members)


def _guard_existing_file(path: Path):
    if path.is_symlink():
        raise GenerationError('CATALOG_EXPORT_UNSAFE_PATH')
    if path.exists():
        metadata = path.lstat()
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink!=1:
            raise GenerationError('CATALOG_EXPORT_UNSAFE_PATH')


def _save_download_record(path: Path, metadata: dict):
    _guard_existing_file(path)
    if path.exists():
        raise GenerationError('CATALOG_EXPORT_DOWNLOAD_FILE_EXISTS')
    staged = path.with_name(path.name+'.'+uuid4().hex+'.tmp')
    with staged.open('x',encoding='utf-8') as stream:
        json.dump(metadata,stream,sort_keys=True);stream.flush();os.fsync(stream.fileno())
    _guard_existing_file(staged)
    # Per-brand profile/worker ownership serializes publication. Never replace an
    # existing receipt, including a file whose ownership cannot be established.
    if path.exists() or path.is_symlink():
        raise GenerationError('CATALOG_EXPORT_DOWNLOAD_FILE_EXISTS')
    staged.rename(path)


class CatalogExportBrowser:
    def __init__(self, backend):
        self.backend = backend

    def _contract(self) -> dict:
        root = _safe_directory(self.backend.runtime)
        source = root/'catalog-export-contract.json'
        _guard_existing_file(source)
        try:
            value = json.loads(source.read_text(encoding='utf-8'))
            if not isinstance(value,dict):
                raise ValueError('contract object')
            required = ('version','brand_code','store_name','store_id','operator_id',
                        'event_type','evidence_file','evidence_sha256')
            if any(not isinstance(value.get(k),str) or not value[k].strip() for k in required):
                raise ValueError('contract fields')
            encoding=value.get('identity_encoding')
            if encoding=='SHA256_NAMES_V1':
                if (any(k in value for k in ('operator_name','operator_display_name'))
                        or any(not isinstance(value.get(k),str) or not re.fullmatch(r'[0-9a-f]{64}',value[k])
                               or value[k]==hashlib.sha256(b'').hexdigest()
                               for k in ('operator_name_sha256','operator_display_name_sha256'))):
                    raise ValueError('hashed operator identity')
            elif encoding is not None or any(not isinstance(value.get(k),str) or not value[k].strip()
                                             for k in ('operator_name','operator_display_name')):
                raise ValueError('operator identity')
            if value['brand_code']!=self.backend.brand_code or value['store_name']!=self.backend.store_name:
                raise ValueError('brand identity')
            if not value['store_id'].isdigit() or not value['operator_id'].isdigit():
                raise ValueError('platform identity')
            name = value['evidence_file']
            if Path(name).name!=name or '/' in name or '\\' in name:
                raise ValueError('evidence path')
            proof_path = root/name
            _guard_existing_file(proof_path)
            if proof_path.is_symlink() or proof_path.resolve().parent!=root.resolve():
                raise ValueError('evidence path')
            raw = proof_path.read_bytes()
            if hashlib.sha256(raw).hexdigest()!=value['evidence_sha256']:
                raise ValueError('evidence hash')
            proof = json.loads(raw)
            if not isinstance(proof,dict) or not isinstance(proof.get('checks'),dict):
                raise ValueError('evidence object')
            if proof.get('kind')!='CATALOG_EXPORT_CONTRACT_EVIDENCE':
                raise ValueError('evidence kind')
            if any(proof.get(k)!=value[k] for k in ('brand_code','store_name','store_id','operator_id')):
                raise ValueError('evidence identity')
            if encoding=='SHA256_NAMES_V1' and (any(k in proof for k in ('operator_name','operator_display_name'))
                    or any(proof.get(k)!=value[k] for k in ('identity_encoding','operator_name_sha256','operator_display_name_sha256'))):
                raise ValueError('hashed evidence identity')
            if any(proof.get('checks',{}).get(k) is not True for k in CATALOG_EXPORT_CHECKS):
                raise ValueError('unverified all-goods contract')
            if not isinstance(value.get('all_goods_query'),dict) or not value['all_goods_query']:
                raise ValueError('scope')
            statuses = value.get('record_status_values',{})
            if not isinstance(statuses,dict):
                raise ValueError('status mapping')
            goods_counts=(value.get('container_format')=='ZIP' and value.get('record_status_rule')=='GOODS_COUNTS_V1')
            if goods_counts and statuses!={'pending':['0','1','2'],'complete':['3'],'failed':[]}:
                raise ValueError('goods status mapping')
            flat = []
            for kind in ('pending','complete','failed'):
                items = statuses.get(kind)
                if not isinstance(items,list) or (not items and not (goods_counts and kind=='failed')) or any(not isinstance(i,str) or not i for i in items):
                    raise ValueError('status mapping')
                flat.extend(items)
            if len(flat)!=len(set(flat)):
                raise ValueError('ambiguous status mapping')
            if any(proof.get(k)!=value[k] for k in ('all_goods_query','event_type','record_status_values')):
                raise ValueError('evidence record contract')
            if value.get('container_format','XLSX')=='ZIP':
                if any(proof.get(k)!=value.get(k) for k in ('container_format','exclusive_operator','binding_window_seconds','record_status_rule')):
                    raise ValueError('ZIP evidence contract')
                if (not goods_counts or value.get('exclusive_operator') is not True
                        or type(value.get('binding_window_seconds')) is not int
                        or not 1<=value['binding_window_seconds']<=120
                        or not _all_goods_scope(value['all_goods_query'],value['store_id'])
                        or any(proof['checks'].get(k) is not True for k in
                            ('zip_container_members','exclusive_operator_confirmed','record_scope_normalization'))):
                    raise ValueError('ZIP evidence incomplete')
            elif value.get('container_format','XLSX')!='XLSX':
                raise ValueError('container format')
            return value
        except (OSError,ValueError,TypeError,KeyError) as exc:
            raise GenerationError('CATALOG_EXPORT_CONTRACT_NOT_VERIFIED') from exc

    def capability(self) -> dict:
        try:
            contract = self._contract()
            available=contract.get('container_format')=='ZIP' and contract.get('exclusive_operator') is True
            return {'available':available,'contract_version':contract['version'],
                    'blockers':[] if available else ['CATALOG_EXPORT_UNIQUE_TASK_BINDING_REQUIRED']}
        except GenerationError as exc:
            return {'available':False,'contract_version':None,
                    'blockers':[str(exc),'CATALOG_EXPORT_UNIQUE_TASK_BINDING_REQUIRED']}

    def _identity(self, contract: dict, *, operator_id: str | None=None):
        self.backend.require_store()
        if operator_id is not None and self._operator_id()!=operator_id:
            raise GenerationError('CATALOG_EXPORT_LOGIN_CHANGED')

    def _operator_id(self) -> str:
        # The merchant SPA stores the authenticated /user/info response here.
        # Read only its id, never authentication or profile fields.
        from playwright.sync_api import TimeoutError as PlaywrightTimeoutError
        try:
            self.backend.page.wait_for_function('''() => {
                const id = window.g_app?._store?.getState?.()?.user?.userInfo?.id;
                return typeof id === 'string' ? /^[1-9][0-9]*$/.test(id)
                    : Number.isSafeInteger(id) && id > 0;
            }''',timeout=10000)
        except PlaywrightTimeoutError as exc:
            raise GenerationError('CATALOG_EXPORT_LOGIN_INFO_NOT_READY') from exc
        value = self.backend.page.evaluate('() => window.g_app?._store?.getState?.()?.user?.userInfo?.id')
        if type(value) is int and 0 < value <= 9007199254740991:
            return str(value)
        if isinstance(value,str) and re.fullmatch(r'[1-9][0-9]*',value):
            return value
        raise GenerationError('CATALOG_EXPORT_LOGIN_INFO_NOT_READY')

    def _validate_intent(self, intent: CatalogExportIntent, contract: dict):
        if (intent.brand_code!=contract['brand_code'] or intent.store_name!=contract['store_name']
                or intent.store_id!=contract['store_id']
                or intent.contract_version!=contract['version']):
            raise GenerationError('CATALOG_EXPORT_INTENT_IDENTITY_MISMATCH')
        if (intent.container_format!=contract.get('container_format','XLSX')
                or (intent.container_format=='ZIP' and (intent.exclusive_operator is not True or contract.get('exclusive_operator') is not True))):
            raise GenerationError('CATALOG_EXPORT_INTENT_IDENTITY_MISMATCH')
        if (not isinstance(intent.operator_id,str) or not re.fullmatch(r'[1-9][0-9]*',intent.operator_id)
                or not re.fullmatch(r'[A-Za-z0-9_-]{1,100}',intent.run_id)
                or intent.expected_products<=0 or intent.expected_skus<=0
                or intent.expected_parts!=(intent.expected_products+9999)//10000
                or len(intent.baseline_ids)!=len(set(intent.baseline_ids))):
            raise GenerationError('CATALOG_EXPORT_INTENT_INVALID')
        try:
            _utc(intent.submitted_after)
        except (ValueError,TypeError) as exc:
            raise GenerationError('CATALOG_EXPORT_INTENT_INVALID') from exc
        return {**contract,'operator_id':intent.operator_id}

    def _dialog(self):
        page = self.backend.page
        if '#/commodity/commoditylibrary' not in page.url:
            page.goto(CATALOG_URL,wait_until='domcontentloaded')
            self.backend._settle()
        dialog = page.get_by_role('dialog')
        if not dialog.count():
            page.get_by_role('button',name='批量导出',exact=True).click()
        if dialog.count()!=1:
            raise GenerationError('CATALOG_EXPORT_DIALOG_CHANGED')
        return dialog

    def _records(self, contract: dict, selected_task_id: str | None=None,
                 after: datetime | None=None) -> list[dict]:
        """Read task records for the account attached to this run."""
        dialog = self._dialog()
        tab = dialog.get_by_role('tab',name='导出记录',exact=True)
        if tab.get_attribute('aria-selected')!='true':
            tab.click()
        with self.backend.page.expect_response(lambda r:urlsplit(r.url).path==RECORD_PATH,timeout=30000) as response:
            dialog.get_by_role('button',name='查 询',exact=True).click()
        result = []; seen = set(); previous_time = None
        for _ in range(10000):
            self._identity(contract,operator_id=contract['operator_id'])
            current = response.value
            if current.status!=200:
                raise GenerationError('CATALOG_EXPORT_RECORD_HTTP_FAILURE')
            body = current.json()
            if not isinstance(body,dict) or not isinstance(body.get('data'),dict):
                raise GenerationError('CATALOG_EXPORT_RECORD_SCHEMA_CHANGED')
            rows = body['data'].get('list')
            if not isinstance(rows,list) or any(not isinstance(r,dict) for r in rows):
                raise GenerationError('CATALOG_EXPORT_RECORD_SCHEMA_CHANGED')
            fingerprint = tuple(str(r.get('id')) for r in rows)
            if fingerprint in seen and rows:
                raise GenerationError('CATALOG_EXPORT_RECORD_STALE_PAGE')
            seen.add(fingerprint)
            times = []
            for row in rows:
                try:
                    created = _utc(row['createTime'])
                except (KeyError,ValueError,TypeError) as exc:
                    raise GenerationError('CATALOG_EXPORT_RECORD_TIME_INVALID') from exc
                if previous_time is not None and created>previous_time:
                    raise GenerationError('CATALOG_EXPORT_RECORD_ORDER_CHANGED')
                previous_time = created;times.append(created)
                own_operator=(str(row.get('storeId'))==contract['store_id']
                              and self._same_operator(row,contract))
                if (after is None or created>=after) and (self._same_identity_scope(row,contract)
                        or contract.get('container_format')=='ZIP' and own_operator):
                    result.append(row)
            if selected_task_id is not None and any(str(r.get('id'))==selected_task_id for r in result):
                return result
            if after is not None and times and times[-1]<after:
                return result
            next_button = dialog.locator('.ant-pagination-next')
            if next_button.count()!=1:
                raise GenerationError('CATALOG_EXPORT_RECORD_PAGINATION_CHANGED')
            if next_button.get_attribute('aria-disabled')=='true' or 'ant-pagination-disabled' in (next_button.get_attribute('class') or ''):
                return result
            with self.backend.page.expect_response(lambda r:urlsplit(r.url).path==RECORD_PATH,timeout=30000) as response:
                next_button.click()
        raise GenerationError('CATALOG_EXPORT_RECORD_PAGE_LIMIT')

    @staticmethod
    def _same_operator(row: dict, contract: dict) -> bool:
        return str(row.get('userId'))==contract['operator_id']

    @staticmethod
    def _same_identity_scope(row: dict, contract: dict) -> bool:
        return (CatalogExportBrowser._same_operator(row,contract)
                and CatalogExportBrowser._same_export_scope(row,contract))

    @staticmethod
    def _same_export_scope(row: dict, contract: dict) -> bool:
        try:
            query = row.get('queryContent')
            if isinstance(query,str):
                query = json.loads(query)
            return (str(row.get('storeId'))==contract['store_id']
                    and str(row.get('eventType'))==contract['event_type']
                    and (_all_goods_scope(query,contract['store_id']) if contract.get('container_format')=='ZIP'
                         else query==contract['all_goods_query']))
        except (ValueError,TypeError):
            return False

    def _total(self) -> int:
        text = self.backend.page.locator('main').inner_text()
        match = re.search(r'共\s*([\d,]+)\s*条\s*第\s*\d+\s*/\s*\d+\s*页',text)
        if not match:
            raise GenerationError('CATALOG_EXPORT_COUNT_NOT_VERIFIED')
        return int(match[1].replace(',',''))

    def _close_existing_catalog_export_dialog(self):
        """Warm SPA navigation can retain the previous export overlay."""
        dialog=self.backend.page.get_by_role('dialog')
        if dialog.count()==0:
            return
        self.backend.require_store()
        if (dialog.count()!=1 or any(dialog.get_by_role('tab',name=name,exact=True).count()!=1
                for name in ('批量导出','导出记录'))):
            raise GenerationError('CATALOG_EXPORT_DIALOG_CHANGED')
        close=dialog.locator('button.ant-modal-close')
        if close.count()!=1 or not close.is_visible() or not close.is_enabled():
            raise GenerationError('CATALOG_EXPORT_DIALOG_CHANGED')
        close.click()
        dialog.wait_for(state='hidden',timeout=10000)

    def prepare(self, run_id: str, directory: Path) -> CatalogExportIntent:
        contract = self._contract(); self._identity(contract)
        _safe_directory(directory)
        page = self.backend.page
        page.goto(CATALOG_URL,wait_until='domcontentloaded'); self.backend._settle()
        self._close_existing_catalog_export_dialog()
        products = 0
        for tab_name in ('销售中商品','仓库中商品'):
            page.get_by_role('tab',name=tab_name,exact=True).click(); self.backend._settle()
            page.get_by_role('button',name='重 置',exact=True).click(); self.backend._settle()
            products += self._total()
        from .price_browser import PRICE_URL
        page.goto(PRICE_URL,wait_until='domcontentloaded'); self.backend._settle()
        self.backend._reset_price_filters()
        skus = self._total()
        contract = {**contract,'operator_id':self._operator_id()}
        baseline = tuple(str(r['id']) for r in self._records(contract,after=datetime.now(timezone.utc)-timedelta(seconds=2)))
        intent = CatalogExportIntent(run_id,contract['brand_code'],contract['store_name'],
            contract['store_id'],contract['operator_id'],datetime.now(timezone.utc).isoformat(),
            products,skus,(products+9999)//10000,baseline,contract['version'],
            container_format=contract.get('container_format','XLSX'),exclusive_operator=contract.get('exclusive_operator',False))
        self._validate_intent(intent,contract)
        return intent

    def submit(self, intent: CatalogExportIntent) -> CatalogExportSubmission:
        contract = self._validate_intent(intent,self._contract()); self._identity(contract,operator_id=intent.operator_id)
        if intent.run_id in self.backend._catalog_export_attempts:
            raise GenerationError('CATALOG_EXPORT_SUBMISSION_ALREADY_ATTEMPTED')
        dialog = self._dialog()
        dialog.get_by_role('tab',name='批量导出',exact=True).click()
        dialog.get_by_role('tab',name='商品库',exact=True).click()
        dialog.get_by_role('radio',name='全部商品',exact=True).check()
        if not dialog.locator('input[type=radio][value=allGoods]').is_checked():
            raise GenerationError('CATALOG_EXPORT_SCOPE_NOT_VERIFIED')
        # The caller has durably recorded SUBMITTING. Timeout is deliberately not retried.
        self.backend._catalog_export_attempts.add(intent.run_id)
        with self.backend.page.expect_response(lambda r:urlsplit(r.url).path==EXPORT_PATH,timeout=30000) as response:
            dialog.get_by_role('button',name='提 交',exact=True).click()
        if response.value.status!=200:
            raise GenerationError('CATALOG_EXPORT_SUBMISSION_UNKNOWN')
        body = response.value.json()
        code = str(body.get('statusCode',''))
        if code!='100010' or body.get('msg')!='success':
            raise GenerationError('CATALOG_EXPORT_SUBMISSION_UNKNOWN')
        # Observed ACK carries no ID. Do not invent an unverified response field.
        return CatalogExportSubmission(True,(),code,request_id=body.get('rid'))

    def poll(self, intent: CatalogExportIntent, platform_ids: tuple[str,...]) -> CatalogExportPoll:
        contract = self._validate_intent(intent,self._contract())
        expected_tasks=catalog_export_task_count(intent)
        auto_bind=intent.container_format=='ZIP' and intent.exclusive_operator is True
        if ((len(platform_ids)!=expected_tasks and not (auto_bind and not platform_ids)) or len(platform_ids)!=len(set(platform_ids))
                or any(not isinstance(ident,str) or not ident for ident in platform_ids)):
            return CatalogExportPoll('AMBIGUOUS',reason='CATALOG_EXPORT_UNIQUE_TASK_BINDING_REQUIRED')
        platform_ids = tuple(sorted(platform_ids))
        existing = self.backend._catalog_export_bindings.get(intent.run_id)
        if existing is not None and platform_ids and set(existing)!=set(platform_ids):
            return CatalogExportPoll('AMBIGUOUS',reason='CATALOG_EXPORT_BOUND_TASK_IDS_CHANGED')
        if not platform_ids and existing is not None:
            platform_ids=existing
        after = _utc(intent.submitted_after)-timedelta(seconds=2)
        try:
            self._identity(contract,operator_id=intent.operator_id)
            records = self._records(contract,after=after)
        except GenerationError as exc:
            if str(exc)=='CATALOG_EXPORT_LOGIN_CHANGED':
                return CatalogExportPoll('FAILED',reason=str(exc))
            if str(exc) in ('WAITING_FOR_OPERATOR_LOGIN','PRICE_BROWSER_NOT_CONNECTED'):
                return CatalogExportPoll('WAITING_FOR_OPERATOR',reason=str(exc))
            raise
        if auto_bind:
            upper=_utc(intent.submitted_after)+timedelta(seconds=contract['binding_window_seconds'])
            candidates=[]
            for row in records:
                task_id=str(row.get('id',''))
                if task_id in intent.baseline_ids:
                    continue
                try:created=_utc(row['createTime'])
                except (KeyError,ValueError,TypeError):
                    return CatalogExportPoll('AMBIGUOUS',reason='CATALOG_EXPORT_RECORD_TIME_INVALID')
                if not after<=created<=upper:
                    continue
                own=(str(row.get('storeId'))==contract['store_id'] and self._same_operator(row,contract))
                if own and not self._same_identity_scope(row,contract):
                    return CatalogExportPoll('AMBIGUOUS',reason='CATALOG_EXPORT_CONCURRENT_SCOPE_CONFLICT')
                if self._same_identity_scope(row,contract):
                    if not task_id.isdigit():
                        return CatalogExportPoll('AMBIGUOUS',reason='CATALOG_EXPORT_RECORD_SCHEMA_CHANGED')
                    candidates.append(task_id)
            if len(candidates)>1:
                return CatalogExportPoll('AMBIGUOUS',reason='CATALOG_EXPORT_MULTIPLE_CANDIDATES')
            if not platform_ids:
                if not candidates:
                    return CatalogExportPoll('PENDING',reason='CATALOG_EXPORT_BOUND_TASK_NOT_VISIBLE')
                platform_ids=tuple(candidates)
            elif candidates and set(candidates)!=set(platform_ids):
                return CatalogExportPoll('AMBIGUOUS',reason='CATALOG_EXPORT_BOUND_TASK_IDS_CHANGED')
        self.backend._catalog_export_bindings[intent.run_id] = platform_ids
        parts = []; ids = set()
        for row in records:
            task_id = str(row.get('id',''))
            if task_id not in platform_ids:
                continue
            if not self._same_identity_scope(row,contract) or task_id in intent.baseline_ids:
                return CatalogExportPoll('AMBIGUOUS',reason='CATALOG_EXPORT_BOUND_TASK_IDENTITY_CHANGED')
            try:
                created = _utc(row['createTime'])
            except (KeyError,ValueError,TypeError):
                return CatalogExportPoll('AMBIGUOUS',reason='CATALOG_EXPORT_RECORD_TIME_INVALID')
            if created<after:
                return CatalogExportPoll('AMBIGUOUS',reason='CATALOG_EXPORT_RECORD_TIME_INVALID')
            if auto_bind and created>upper:
                return CatalogExportPoll('AMBIGUOUS',reason='CATALOG_EXPORT_RECORD_TIME_INVALID')
            if created>datetime.now(timezone.utc)+timedelta(minutes=2):
                return CatalogExportPoll('AMBIGUOUS',reason='CATALOG_EXPORT_RECORD_TIME_INVALID')
            if not task_id or task_id in ids:
                return CatalogExportPoll('AMBIGUOUS',reason='CATALOG_EXPORT_DUPLICATE_TASK')
            ids.add(task_id)
            status = str(row.get('eventStatus'))
            kinds = [k for k,v in contract['record_status_values'].items() if status in v]
            if contract.get('record_status_rule')=='GOODS_COUNTS_V1' and status=='3':
                succeeded=row.get('successCount');failed=row.get('failureCount')
                if type(succeeded) is not int or type(failed) is not int or succeeded<0 or failed<0:
                    return CatalogExportPoll('AMBIGUOUS',reason='CATALOG_EXPORT_RECORD_COUNTS_INVALID')
                if succeeded!=intent.expected_products or succeeded<=0 or failed!=0:
                    return CatalogExportPoll('FAILED',reason='CATALOG_EXPORT_PLATFORM_COUNTS_INCOMPLETE')
                download_path=row.get('filePath')
                if download_path is not None and not isinstance(download_path,str):
                    return CatalogExportPoll('AMBIGUOUS',reason='CATALOG_EXPORT_RECORD_SCHEMA_CHANGED')
                if not download_path:
                    kinds=['pending']
            name = row.get('fileName')
            if kinds==['pending'] and name is None:
                name=''
            if len(kinds)!=1 or not isinstance(name,str) or (kinds[0]!='pending' and not name):
                return CatalogExportPoll('AMBIGUOUS',reason='CATALOG_EXPORT_RECORD_SCHEMA_CHANGED')
            if intent.container_format=='ZIP' and kinds[0]=='complete' and not name.lower().endswith('.zip'):
                return CatalogExportPoll('AMBIGUOUS',reason='CATALOG_EXPORT_RECORD_SCHEMA_CHANGED')
            parts.append(CatalogExportPart(task_id,name,created.isoformat(),kinds[0].upper()))
        if ids!=set(platform_ids):
            return CatalogExportPoll('PENDING',reason='CATALOG_EXPORT_BOUND_TASK_NOT_VISIBLE')
        result = tuple(parts)
        if any(p.status=='FAILED' for p in result):
            return CatalogExportPoll('FAILED',result,'CATALOG_EXPORT_PLATFORM_FAILED')
        complete = len(parts)==expected_tasks and all(p.status=='COMPLETE' for p in result)
        return CatalogExportPoll('COMPLETE' if complete else 'PENDING',result)

    def download(self, intent: CatalogExportIntent, part: CatalogExportPart, directory: Path) -> CatalogExportFile:
        contract = self._validate_intent(intent,self._contract())
        if (part.status!='COMPLETE' or Path(part.file_name).name!=part.file_name
                or '/' in part.file_name or '\\' in part.file_name
                or not part.file_name.lower().endswith('.zip' if intent.container_format=='ZIP' else '.xlsx') or not part.task_id.isdigit()):
            raise GenerationError('CATALOG_EXPORT_DOWNLOAD_NOT_CONFIRMED')
        self._identity(contract,operator_id=intent.operator_id)
        root = _safe_directory(directory); root.mkdir(parents=True,exist_ok=True)
        target = root/(part.task_id+('.zip' if intent.container_format=='ZIP' else '.xlsx')); partial = root/(part.task_id+'.partial')
        receipt = root/(part.task_id+'.meta.json')
        download_intent = root/(part.task_id+'.download-intent.json')
        for path in (target,partial,receipt,download_intent):
            _guard_existing_file(path)
        recovered = self._recover_download(intent,part,target,partial,receipt)
        if recovered is not None:
            return recovered
        bound_ids = self.backend._catalog_export_bindings.get(intent.run_id,())
        if len(bound_ids)!=catalog_export_task_count(intent) or part.task_id not in bound_ids:
            raise GenerationError('CATALOG_EXPORT_UNIQUE_TASK_BINDING_REQUIRED')
        poll = self.poll(intent,bound_ids)
        if poll.state=='WAITING_FOR_OPERATOR':
            raise GenerationError('WAITING_FOR_OPERATOR_LOGIN')
        if poll.state!='COMPLETE' or part not in poll.parts:
            raise GenerationError('CATALOG_EXPORT_DOWNLOAD_NOT_CONFIRMED')
        if target.exists():
            raise GenerationError('CATALOG_EXPORT_DOWNLOAD_FILE_EXISTS')
        expected_download = {'version':1,'kind':'CATALOG_EXPORT_DOWNLOAD_INTENT',
            'intent_sha256':_intent_hash(intent),'run_id':intent.run_id,'brand_code':intent.brand_code,
            'task_id':part.task_id,'file_name':part.file_name,'created_at':part.created_at,
            'platform_ids':list(bound_ids)}
        if download_intent.exists():
            try:
                if json.loads(download_intent.read_text(encoding='utf-8'))!=expected_download:
                    raise ValueError('download intent identity')
            except (OSError,ValueError,TypeError) as exc:
                raise GenerationError('CATALOG_EXPORT_DOWNLOAD_RECOVERY_INVALID') from exc
        elif partial.exists():
            raise GenerationError('CATALOG_EXPORT_DOWNLOAD_FILE_EXISTS')
        else:
            _save_download_record(download_intent,expected_download)
        if partial.exists():
            # Only a previously persisted matching intent establishes ownership.
            # Preserve the interrupted bytes; re-download this exact bound task.
            attempts = _safe_directory(root/'attempts');attempts.mkdir(exist_ok=True)
            attempt = attempts/uuid4().hex;attempt.mkdir()
            partial.rename(attempt/partial.name)
        # Poll may end on a later history page; restore the bound record's actual page.
        self._records(contract,part.task_id,after=_utc(intent.submitted_after)-timedelta(seconds=2))
        dialog = self._dialog()
        row = dialog.locator('tr[data-row-key="'+part.task_id+'"]')
        if row.count()!=1 or part.file_name not in row.inner_text():
            raise GenerationError('CATALOG_EXPORT_DOWNLOAD_RECORD_NOT_VISIBLE')
        with self.backend.page.expect_download(timeout=30000) as pending:
            row.get_by_role('link',name='下载',exact=True).click()
        download = pending.value
        if download.suggested_filename!=part.file_name or download.failure() is not None:
            raise GenerationError('CATALOG_EXPORT_DOWNLOAD_INCOMPLETE')
        download.save_as(str(partial))
        _guard_existing_file(partial)
        try:
            workbook_count=_validate_download_archive(partial,intent)
        except BadZipFile as exc:
            raise GenerationError('CATALOG_EXPORT_DOWNLOAD_INVALID') from exc
        size = partial.stat().st_size
        digest = _file_hash(partial)
        downloaded_at = datetime.now(timezone.utc).isoformat()
        metadata = {'version':2,'intent_sha256':_intent_hash(intent),'run_id':intent.run_id,
                    'brand_code':intent.brand_code,'task_id':part.task_id,'file_name':part.file_name,
                    'sha256':digest,'size':size,'created_at':part.created_at,'downloaded_at':downloaded_at,
                    'platform_ids':list(bound_ids),'workbook_count':workbook_count}
        # Receipt precedes promotion: recovery can finish the already validated partial
        # after a process crash, without issuing another platform download.
        _save_download_record(receipt,metadata)
        partial.rename(target)
        return CatalogExportFile(part.task_id,part.file_name,target,digest,size,part.created_at,downloaded_at,workbook_count=workbook_count)

    def _recover_download(self,intent: CatalogExportIntent, part: CatalogExportPart, target: Path,
                          partial: Path, receipt: Path) -> CatalogExportFile | None:
        for path in (receipt,target,partial):
            _guard_existing_file(path)
        if not receipt.exists():
            return None
        try:
            metadata = json.loads(receipt.read_text(encoding='utf-8'))
            expected = {'version':2,'intent_sha256':_intent_hash(intent),'run_id':intent.run_id,
                        'brand_code':intent.brand_code,'task_id':part.task_id,
                        'file_name':part.file_name,'created_at':part.created_at}
            if not isinstance(metadata,dict) or any(metadata.get(k)!=v for k,v in expected.items()):
                raise ValueError('receipt identity')
            bound_ids = metadata.get('platform_ids')
            if (not isinstance(bound_ids,list) or len(bound_ids)!=catalog_export_task_count(intent)
                    or len(bound_ids)!=len(set(bound_ids)) or part.task_id not in bound_ids
                    or any(not isinstance(ident,str) or not ident for ident in bound_ids)):
                raise ValueError('receipt binding')
            existing = self.backend._catalog_export_bindings.get(intent.run_id)
            if existing is not None and set(existing)!=set(bound_ids):
                raise ValueError('receipt binding changed')
            if target.exists()==partial.exists():
                raise ValueError('receipt file state')
            source = target if target.exists() else partial
            if (not source.is_file() or not isinstance(metadata.get('size'),int)
                    or source.stat().st_size!=metadata['size'] or metadata['size']<=0
                    or _file_hash(source)!=metadata.get('sha256')):
                raise ValueError('receipt hash')
            _utc(metadata['downloaded_at'])
            workbook_count=metadata.get('workbook_count',1)
            if (type(workbook_count) is not int or workbook_count!=(intent.expected_parts if intent.container_format=='ZIP' else 1)):
                raise ValueError('receipt workbook count')
            if intent.container_format=='ZIP' and _validate_download_archive(source,intent)!=workbook_count:
                raise ValueError('archive workbook count')
            if source==partial:
                partial.rename(target)
            self.backend._catalog_export_bindings[intent.run_id] = tuple(sorted(bound_ids))
            return CatalogExportFile(part.task_id,part.file_name,target,metadata['sha256'],
                                     metadata['size'],part.created_at,metadata['downloaded_at'],workbook_count=workbook_count)
        except (OSError,ValueError,TypeError,KeyError) as exc:
            raise GenerationError('CATALOG_EXPORT_DOWNLOAD_RECOVERY_INVALID') from exc
