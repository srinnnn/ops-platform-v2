"""Durable catalog exports for verification and adjustment previews."""
import csv
from dataclasses import asdict
from datetime import datetime, timezone
import json
import logging
from pathlib import Path
import re
from threading import Event, Lock, Timer
import uuid

from .catalog_exports import (CatalogExportIntent, CatalogExportFile, parse_catalog_exports,
                              catalog_export_task_count, expand_catalog_export_archives)
from .domain import GenerationError
from .ledger import utc_now
from .planning import canonical_json, file_hash, plan_hash
from .prices import PriceRequest, match_price_targets

LOG=logging.getLogger('bape_launch.verification')
TERMINAL_PHASES=('COMPLETE','FAILED','BLOCKED')
REPORT_KINDS=('summary','differences','exceptions','details')


def validate_verification_key(key: str):
    if not isinstance(key,str) or not re.fullmatch(r'[!-~]{1,128}',key):
        raise GenerationError('INVALID_IDEMPOTENCY_KEY')


def _elapsed(started: str, ended: str | None=None) -> int:
    start=datetime.fromisoformat(started)
    end=datetime.fromisoformat(ended) if ended else datetime.now(timezone.utc)
    return max(0,int((end-start).total_seconds()*1000))


class CatalogVerificationRuns:
    """Concrete export workflow; polling yields the browser worker between attempts."""
    def __init__(self,service):
        self.service=service
        self.store=service.store
        self.stopped=Event()
        self.timer_lock=Lock()
        self.timers={}
        with self.store.ledger.transaction() as db:
            db.executescript('''
                CREATE TABLE IF NOT EXISTS price_verification_runs(
                    id TEXT PRIMARY KEY,batch_id TEXT UNIQUE NOT NULL,started_at TEXT NOT NULL,
                    phase TEXT NOT NULL,intent_json TEXT,platform_ids_json TEXT NOT NULL DEFAULT '[]',
                    files_json TEXT NOT NULL DEFAULT '[]',reports_json TEXT NOT NULL DEFAULT '{}',
                    blocker TEXT,completed_at TEXT,collection_completed_at TEXT,
                    timings_json TEXT NOT NULL DEFAULT '[]',submission_json TEXT);
                CREATE TABLE IF NOT EXISTS price_verification_keys(
                    request_key TEXT PRIMARY KEY,request_hash TEXT NOT NULL,batch_id TEXT NOT NULL,run_id TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS price_verification_uploads(
                    request_key TEXT PRIMARY KEY,started_at TEXT NOT NULL,file_id TEXT,sha256 TEXT,size INTEGER);
            ''')
            # Existing brand databases retain runs, clocks and UNKNOWN states.
            columns={row['name'] for row in db.execute('PRAGMA table_info(price_verification_runs)')}
            if 'submission_json' not in columns:
                db.execute('ALTER TABLE price_verification_runs ADD COLUMN submission_json TEXT')

    def upload_started(self,key: str):
        validate_verification_key(key)
        with self.store.ledger.transaction() as db:
            db.execute('INSERT OR IGNORE INTO price_verification_uploads(request_key,started_at) VALUES(?,?)',(key,utc_now()))

    def create(self,request: PriceRequest,file_id: str,key: str):
        if request.mode!='VERIFY':raise GenerationError('PRICE_VERIFICATION_ONLY')
        return self._create(request,file_id,key)

    def create_adjustment_preview(self,request: PriceRequest,file_id: str,key: str):
        if request.mode not in ('DIRECT','PROMOTION'):raise GenerationError('PRICE_ADJUSTMENT_ONLY')
        return self._create(request,file_id,key)

    def _create(self,request: PriceRequest,file_id: str,key: str):
        self.upload_started(key)
        source_hash=file_hash(Path(request.source_path))
        digest=plan_hash({'file_id':file_id,'source_hash':source_hash,'request':request.model_dump(mode='json')})
        with self.store.ledger.transaction() as db:
            saved=db.execute('SELECT * FROM price_verification_keys WHERE request_key=?',(key,)).fetchone()
            if saved:
                if saved['request_hash']!=digest:raise GenerationError('IDEMPOTENCY_CONFLICT')
                return self.store.fetch(db,saved['batch_id']),False
            if db.execute("SELECT 1 FROM price_verification_runs WHERE phase NOT IN ('COMPLETE','FAILED','BLOCKED')").fetchone():
                raise GenerationError('BRAND_VERIFICATION_BUSY')
            upload=db.execute('SELECT * FROM price_verification_uploads WHERE request_key=?',(key,)).fetchone()
            if upload['file_id'] is not None and upload['file_id']!=file_id:raise GenerationError('IDEMPOTENCY_CONFLICT')
            if upload['file_id'] is None:
                db.execute('UPDATE price_verification_uploads SET file_id=?,sha256=?,size=? WHERE request_key=?',
                           (file_id,source_hash,Path(request.source_path).stat().st_size,key))
            batch=self.store.insert_batch(db,self.service.store_id,request,source_hash)
            ident=uuid.uuid4().hex
            started=upload['started_at'] if upload else utc_now()
            db.execute('INSERT INTO price_verification_runs(id,batch_id,started_at,phase) VALUES(?,?,?,?)',
                       (ident,batch['id'],started,'QUEUED'))
            db.execute('INSERT INTO price_verification_keys VALUES(?,?,?,?)',(key,digest,batch['id'],ident))
        self.schedule(ident,0)
        return batch,True

    def get(self,ident: str,*,verification_only: bool=False):
        if not isinstance(ident,str) or not re.fullmatch(r'[0-9a-f]{32}',ident):
            raise GenerationError('RESOURCE_NOT_AVAILABLE')
        with self.store.ledger.transaction() as db:
            row=db.execute('SELECT * FROM price_verification_runs WHERE id=?',(ident,)).fetchone()
            if row is not None and verification_only and self.store.fetch(db,row['batch_id'])['request']['mode']!='VERIFY':
                raise GenerationError('RESOURCE_NOT_AVAILABLE')
        if row is None:raise GenerationError('RESOURCE_NOT_AVAILABLE')
        return dict(row)

    def for_batch(self,batch_id: str):
        with self.store.ledger.transaction() as db:
            row=db.execute('SELECT id FROM price_verification_runs WHERE batch_id=?',(batch_id,)).fetchone()
        return self.get(row[0]) if row else None

    def public(self,run):
        intent=json.loads(run['intent_json']) if run['intent_json'] else None
        files=json.loads(run['files_json'])
        task_count=catalog_export_task_count(self._intent(run)) if intent else 0
        elapsed=_elapsed(run['started_at'],run['completed_at'])
        return {'id':run['id'],'source_kind':'BACKEND_CATALOG_EXPORT','phase':run['phase'],
                'started_at':run['started_at'],'elapsed_ms':elapsed,'sla_exceeded':elapsed>120000,
                'collection_started_at':intent['submitted_after'] if intent else None,
                'collection_completed_at':run['collection_completed_at'],
                'export_parts_total':intent['expected_parts'] if intent else 0,
                'export_parts_downloaded':sum(f.get('workbook_count',1) for f in files),
                'export_tasks_total':task_count,'export_tasks_downloaded':len(files),
                'report_kinds':list(json.loads(run['reports_json'])) if run['phase']=='COMPLETE' else [],
                'blocker':run['blocker'],
                'export_submission':json.loads(run['submission_json']) if run['submission_json'] else None}

    def _phase(self,ident: str,phase: str,blocker: str | None=None):
        with self.store.ledger.transaction() as db:
            self.transition(db,ident,phase,blocker)

    @staticmethod
    def transition(db,ident,phase,blocker=None,at=None):
        row=db.execute('SELECT phase,timings_json FROM price_verification_runs WHERE id=?',(ident,)).fetchone()
        history=json.loads(row['timings_json'])
        if row['phase']!=phase:history.append({'phase':phase,'at':at or utc_now()})
        db.execute('UPDATE price_verification_runs SET phase=?,blocker=?,timings_json=? WHERE id=?',
                   (phase,blocker,canonical_json(history),ident))

    def _fail(self,ident,reason,phase='FAILED'):
        run=self.get(ident)
        with self.store.ledger.transaction() as db:
            db.execute('UPDATE price_verification_runs SET phase=?,blocker=?,completed_at=? WHERE id=?',(phase,reason,utc_now(),ident))
            db.execute("UPDATE price_batches SET state=CASE WHEN state='NEEDS_INPUT' THEN state ELSE 'FAILED' END,error=?,updated_at=? WHERE id=?",
                       (reason,utc_now(),run['batch_id']))
        LOG.warning('Catalog verification stopped: %s',reason)

    def schedule(self,ident,delay):
        with self.timer_lock:
            if self.stopped.is_set() or ident in self.timers:return
            if delay==0:
                # Keep one sentinel until the task has begun; no duplicate browser operation.
                self.timers[ident]=None
                self.service.pool.submit(self._step,ident)
                return
            timer=Timer(delay,self._enqueue,args=(ident,))
            timer.daemon=True
            self.timers[ident]=timer
            timer.start()

    def _enqueue(self,ident):
        with self.timer_lock:
            if self.stopped.is_set():return
            self.timers[ident]=None
            self.service.pool.submit(self._step,ident)

    def stop(self):
        with self.timer_lock:
            self.stopped.set()
            for timer in self.timers.values():
                if timer is not None:timer.cancel()
            self.timers.clear()

    def resume(self):
        with self.store.ledger.transaction() as db:
            rows=list(db.execute("SELECT id,batch_id,phase FROM price_verification_runs WHERE phase NOT IN ('COMPLETE','FAILED','BLOCKED')"))
            for row in rows:
                if row['phase'] in ('QUEUED','PARSING'):
                    db.execute('DELETE FROM price_rows WHERE batch_id=?',(row['batch_id'],))
                    db.execute("UPDATE price_batches SET state='QUEUED',progress=0,error=NULL WHERE id=?",(row['batch_id'],))
                    db.execute("UPDATE price_verification_runs SET phase='QUEUED' WHERE id=?",(row['id'],))
        for row in rows:self.schedule(row['id'],0)

    def _directory(self,ident):
        root=self.service.runtime.absolute()
        path=root/'price-verifications'/ident
        if root.resolve()!=root or path.resolve()!=path or any(p.is_symlink() for p in (path,*path.parents)):
            raise GenerationError('CATALOG_EXPORT_UNSAFE_PATH')
        path.mkdir(parents=True,exist_ok=True)
        return path

    @staticmethod
    def _intent(run):
        value=json.loads(run['intent_json'])
        value['baseline_ids']=tuple(value['baseline_ids'])
        return CatalogExportIntent(**value)

    def _files(self,run):
        directory=self._directory(run['id'])/'downloads'
        intent=self._intent(run)
        expected_workbooks=intent.expected_parts if intent.container_format=='ZIP' else 1
        result=[]
        for value in json.loads(run['files_json']):
            path=Path(value['path'])
            if path.parent!=directory or path.resolve()!=path or not path.is_file() or path.is_symlink() or path.stat().st_nlink!=1:
                raise GenerationError('CATALOG_EXPORT_UNSAFE_PATH')
            if path.stat().st_size!=value['size'] or file_hash(path)!=value['sha256']:
                raise GenerationError('CATALOG_EXPORT_FILE_CHANGED')
            if type(value.get('workbook_count',1)) is not int or value.get('workbook_count',1)!=expected_workbooks:
                raise GenerationError('CATALOG_EXPORT_PARTS_INCOMPLETE')
            result.append(CatalogExportFile(**{**value,'path':path}))
        return result

    def _step(self,ident):
        try:
            if self.stopped.is_set():return
            self._advance(ident)
        except Exception as exc:
            reason=self.service._reason(exc)
            run=self.get(ident)
            login=reason in ('PRICE_BROWSER_NOT_CONNECTED','LOGIN_REQUIRED','PRICE_LOGIN_REQUIRED','WAITING_FOR_OPERATOR_LOGIN')
            if reason=='CATALOG_EXPORT_LOGIN_CHANGED':self._fail(ident,reason)
            elif login and run['phase'] not in ('PARSING','PARSING_EXPORT','COMPARING','REPORTING'):
                self._phase(ident,'WAITING_FOR_OPERATOR',reason)
            elif run['phase'] in ('EXPORT_SUBMITTING','EXPORT_CONFIRMATION_UNKNOWN','WAITING_EXPORT','WAITING_FOR_OPERATOR','DOWNLOADING'):
                # No broad retry of the write-like submit. Only poll/readback can follow.
                self._phase(ident,'EXPORT_CONFIRMATION_UNKNOWN',reason)
            else:self._fail(ident,reason)
        finally:
            with self.timer_lock:self.timers.pop(ident,None)
            if not self.stopped.is_set():
                run=self.get(ident)
                if run['phase'] not in TERMINAL_PHASES:self.schedule(ident,5 if _elapsed(run['started_at'])>120000 else 2)

    def _advance(self,ident):
        run=self.get(ident)
        if run['phase'] in TERMINAL_PHASES:return
        batch_id=run['batch_id']
        if run['phase']=='WAITING_FOR_OPERATOR' and run['intent_json'] is None:
            self._phase(ident,'PREPARING_EXPORT')
            run=self.get(ident)
        if run['phase'] in ('QUEUED','PARSING'):
            self._phase(ident,'PARSING')
            self.service._parse(batch_id)
            batch=self.store.get(batch_id)
            if batch['state']!='PARSED':
                self._fail(ident,batch['error'] or 'TARGET_FILE_REQUIRES_CORRECTION','BLOCKED');return
            if not batch['counts'].get('VALID'):
                self.store.transition(batch_id,('PARSED',),'NEEDS_INPUT')
                self._fail(ident,'TARGET_FILE_REQUIRES_CORRECTION','BLOCKED');return
            self._phase(ident,'PREPARING_EXPORT')
            run=self.get(ident)
        if run['phase']=='PREPARING_EXPORT':
            capability=self.service.backend.catalog_export_capability()
            if not capability['available']:
                self._fail(ident,','.join(capability['blockers']) or 'CATALOG_EXPORT_CONTRACT_NOT_VERIFIED','BLOCKED');return
            intent=self.service.backend.prepare_catalog_export(ident,self._directory(ident))
            if (intent.run_id!=ident or intent.brand_code!=self.service.brand_code or intent.store_name!=self.service.store_name
                    or intent.expected_products<=0 or intent.expected_skus<=0 or intent.expected_parts<=0):
                raise GenerationError('CATALOG_EXPORT_INTENT_INVALID')
            with self.store.ledger.transaction() as db:
                db.execute('UPDATE price_verification_runs SET intent_json=? WHERE id=? AND intent_json IS NULL',(canonical_json(asdict(intent)),ident))
                self.transition(db,ident,'EXPORT_SUBMITTING')
            # Intent is durable before invoking the only operation that creates an export.
            try:
                receipt=self.service.backend.submit_catalog_export(intent)
                if receipt.acknowledged is not True or len(set(receipt.platform_ids))!=len(receipt.platform_ids):
                    raise GenerationError('CATALOG_EXPORT_RECEIPT_INVALID')
                with self.store.ledger.transaction() as db:
                    db.execute('UPDATE price_verification_runs SET platform_ids_json=?,submission_json=? WHERE id=?',
                               (canonical_json(receipt.platform_ids),canonical_json(asdict(receipt)),ident))
                    self.transition(db,ident,'WAITING_EXPORT')
            except Exception as exc:
                reason=self.service._reason(exc)
                if reason=='CATALOG_EXPORT_LOGIN_CHANGED':self._fail(ident,reason)
                else:self._phase(ident,'EXPORT_CONFIRMATION_UNKNOWN',reason)
            return
        if run['phase'] in ('EXPORT_SUBMITTING','WAITING_EXPORT','EXPORT_CONFIRMATION_UNKNOWN','WAITING_FOR_OPERATOR','DOWNLOADING'):
            intent=self._intent(run)
            expected_tasks=catalog_export_task_count(intent)
            ids=tuple(json.loads(run['platform_ids_json']))
            status=self.service.backend.poll_catalog_export(intent,ids)
            if status.state=='FAILED':self._fail(ident,status.reason or 'CATALOG_EXPORT_FAILED');return
            if status.state=='WAITING_FOR_OPERATOR':self._phase(ident,'WAITING_FOR_OPERATOR',status.reason or 'LOGIN_REQUIRED');return
            if status.state=='AMBIGUOUS':self._phase(ident,'EXPORT_CONFIRMATION_UNKNOWN',status.reason or 'CATALOG_EXPORT_ASSOCIATION_UNKNOWN');return
            observed=tuple(p.task_id for p in status.parts)
            if (len(set(observed))!=len(observed) or len(observed)>expected_tasks or
                    (ids and observed and set(ids)!=set(observed))):
                raise GenerationError('CATALOG_EXPORT_RECEIPT_CHANGED')
            if len(observed)==expected_tasks:
                with self.store.ledger.transaction() as db:
                    db.execute('UPDATE price_verification_runs SET platform_ids_json=? WHERE id=?',(canonical_json(observed),ident))
            if status.state!='COMPLETE':self._phase(ident,'WAITING_EXPORT');return
            if len(status.parts)!=expected_tasks or any(p.status!='COMPLETE' for p in status.parts):
                raise GenerationError('CATALOG_EXPORT_PARTS_INCOMPLETE')
            self._phase(ident,'DOWNLOADING')
            files=self._files(self.get(ident))
            for part in status.parts:
                if any(f.task_id==part.task_id for f in files):continue
                if self.stopped.is_set():return
                item=self.service.backend.download_catalog_export(intent,part,self._directory(ident)/'downloads')
                if item.task_id!=part.task_id or item.file_name!=part.file_name:
                    raise GenerationError('CATALOG_EXPORT_FILE_IDENTITY_CONFLICT')
                expected_workbooks=intent.expected_parts if intent.container_format=='ZIP' else 1
                if type(item.workbook_count) is not int or item.workbook_count!=expected_workbooks:
                    raise GenerationError('CATALOG_EXPORT_PARTS_INCOMPLETE')
                files.append(item)
                serialized=[{**asdict(f),'path':str(f.path)} for f in files]
                with self.store.ledger.transaction() as db:
                    db.execute('UPDATE price_verification_runs SET files_json=? WHERE id=?',(canonical_json(serialized),ident))
                self._files(self.get(ident))
            with self.store.ledger.transaction() as db:
                db.execute('UPDATE price_verification_runs SET collection_completed_at=? WHERE id=?',(utc_now(),ident))
                self.transition(db,ident,'PARSING_EXPORT')
            run=self.get(ident)
        if run['phase'] in ('PARSING_EXPORT','COMPARING','REPORTING'):
            self._compare(ident)

    def _compare(self,ident):
        run=self.get(ident)
        batch=self.store.get(run['batch_id'])
        self.store.verify_sources(batch)
        request=PriceRequest.model_validate(batch['request'])
        rows=self.store.source_rows(batch['id'])
        self._phase(ident,'PARSING_EXPORT')
        intent=self._intent(run)
        workbooks=expand_catalog_export_archives(self._files(run),intent,self._directory(ident)/'workbooks')
        snapshot=parse_catalog_exports(workbooks,intent,{r.code for r in rows if r.state=='VALID'},request.mapping.grain)
        self._phase(ident,'COMPARING')
        targets,issues=match_price_targets(rows,snapshot.prices,request.mode)
        self.store.verify_sources(batch)
        self._phase(ident,'REPORTING')
        if request.mode!='VERIFY':
            if batch['state']=='PARSED':self.store.transition(batch['id'],('PARSED',),'MATCHING')
            self.store.save_preview(batch['id'],targets,issues,'BACKEND_CATALOG_EXPORT',catalog_run_id=ident)
            LOG.info('Catalog preview complete brand=%s targets=%s issues=%s',self.service.brand_code,len(targets),len(issues))
            return
        reports=self._reports(self.get(ident),batch,rows,targets,issues,snapshot)
        if batch['state']!='MATCHING':self.store.begin_verification(batch['id'])
        self.store.save_preview(batch['id'],targets,issues,'BACKEND_CATALOG_EXPORT',catalog_run_id=ident,
                                verification_reports=reports)
        # Sample after the transaction committed: report writes, hashes and bulk SQLite
        # persistence are included. The downloaded summary overlays this durable clock.
        published=utc_now()
        with self.store.ledger.transaction() as db:
            db.execute('UPDATE price_verification_runs SET completed_at=? WHERE id=?',(published,ident))
            self.transition(db,ident,'COMPLETE',at=published)
        LOG.info('Catalog verification complete brand=%s targets=%s issues=%s',self.service.brand_code,len(targets),len(issues))

    def _reports(self,run,batch,rows,targets,issues,snapshot):
        directory=self._directory(run['id'])/'reports'
        if directory.resolve()!=directory:raise GenerationError('CATALOG_EXPORT_UNSAFE_PATH')
        directory.mkdir(exist_ok=True)
        result={}
        def record(kind,path):
            if path.is_symlink() or path.stat().st_nlink!=1:raise GenerationError('CATALOG_EXPORT_UNSAFE_PATH')
            result[kind]={'file':path.name,'sha256':file_hash(path),'size':path.stat().st_size}
        def csv_report(kind,fields,records):
            path=directory/(kind+'.csv')
            if path.exists() and (path.is_symlink() or path.stat().st_nlink!=1):raise GenerationError('CATALOG_EXPORT_UNSAFE_PATH')
            with path.open('w',encoding='utf-8-sig',newline='') as stream:
                writer=csv.DictWriter(stream,fields,extrasaction='ignore');writer.writeheader()
                for item in records:
                    # Spreadsheet injection is escaped on text fields, prices remain strings.
                    writer.writerow({k:("'"+v if isinstance(v,str) and v.startswith(('=','+','-','@','\t','\r')) else v) for k,v in item.items()})
            record(kind,path)
        fields=list(asdict(targets[0])) if targets else ['source_row','product_code','sku_code','product_id','sku_id','current_price','target_price','tag_price','state']
        fields+=['reason','export_task_id','export_file','spu_row','sku_row','spu_task_id','spu_file_name',
                 'archive_file_name','archive_member','archive_sha256',
                 'spu_archive_file_name','spu_archive_member','spu_archive_sha256']
        def detail(target):
            proof=snapshot.lineage[target.sku_code]
            return {**asdict(target),'export_task_id':proof.task_id,'export_file':proof.file_name,'spu_row':proof.spu_row,'sku_row':proof.sku_row,
                    'spu_task_id':proof.spu_task_id,'spu_file_name':proof.spu_file_name,
                    'archive_file_name':proof.archive_file_name,'archive_member':proof.archive_member,
                    'archive_sha256':proof.archive_sha256,'spu_archive_file_name':proof.spu_archive_file_name,
                    'spu_archive_member':proof.spu_archive_member,'spu_archive_sha256':proof.spu_archive_sha256}
        details=[detail(t) for t in targets]
        observed={p.sku_code:p for p in snapshot.prices}
        sources={r.row_number:r for r in rows}
        for issue in issues:
            item=observed.get(issue['code'])
            proof=snapshot.lineage.get(issue['code'])
            details.append({'source_row':issue['source_row'],'product_code':item.product_code if item else issue['code'],
                'sku_code':item.sku_code if item else '', 'product_id':item.product_id if item else '',
                'sku_id':item.sku_id if item else '', 'current_price':str(item.sale_price) if item and item.sale_price is not None else '',
                'tag_price':str(item.tag_price) if item and item.tag_price is not None else '',
                'target_price':sources[issue['source_row']].target_price,
                'state':'INCOMPLETE','reason':issue['reason'],'export_task_id':proof.task_id if proof else '',
                'export_file':proof.file_name if proof else '', 'spu_row':proof.spu_row if proof else '', 'sku_row':proof.sku_row if proof else '',
                'spu_task_id':proof.spu_task_id if proof else '', 'spu_file_name':proof.spu_file_name if proof else '',
                'archive_file_name':proof.archive_file_name if proof else '',
                'archive_member':proof.archive_member if proof else '',
                'archive_sha256':proof.archive_sha256 if proof else '',
                'spu_archive_file_name':proof.spu_archive_file_name if proof else '',
                'spu_archive_member':proof.spu_archive_member if proof else '',
                'spu_archive_sha256':proof.spu_archive_sha256 if proof else ''})
        details.extend({'source_row':r.row_number,'product_code':r.product_code or r.code,'sku_code':'','target_price':r.target_price,
                        'state':r.state,'reason':','.join(r.issues) or r.exclusion_reason} for r in rows if r.state!='VALID')
        csv_report('details',fields,details)
        csv_report('differences',fields,(detail(t) for t in targets if t.state=='MISMATCH'))
        exceptions=[{**d,'code':d['sku_code'] or d['product_code'],'category':'TARGET'} for d in details if d['state']=='INCOMPLETE']
        exceptions.extend({'source_row':r.row_number,'code':r.code,'reason':','.join(r.issues),'category':'INPUT'} for r in rows if r.state=='INVALID')
        exceptions.extend({'code':i['sku_code'],'reason':i['kind'],'category':'TARGET_DIAGNOSTIC' if i['target'] else 'NON_TARGET_DIAGNOSTIC'} for i in snapshot.diagnostics)
        csv_report('exceptions',['category','code',*fields],exceptions)
        incomplete=bool(issues) or any(r.state=='INVALID' for r in rows) or not targets
        summary={'name':'本次导出时点销售价核验','brand_code':self.service.brand_code,'run_id':run['id'],'batch_id':batch['id'],
                 'source_kind':'BACKEND_CATALOG_EXPORT','source_hash':batch['source_hash'],
                 'result':'INCOMPLETE' if incomplete else 'DIFFERENCES' if any(t.state=='MISMATCH' for t in targets) else 'PASS',
                 'input_rows':len(rows),'excluded_rows':sum(r.state=='EXCLUDED' for r in rows),'unique_target_codes':len({r.code for r in rows if r.state=='VALID'}),
                 'catalog_products':snapshot.products,'catalog_skus':snapshot.skus,'target_skus':len(snapshot.prices),'compared_skus':len(targets),
                 'matched_skus':sum(t.state=='MATCHED' for t in targets),'different_skus':sum(t.state=='MISMATCH' for t in targets),
                 'issues':len(issues),'non_target_diagnostics':sum(not d['target'] for d in snapshot.diagnostics),
                 'timing':self.public(run),'stages':json.loads(run['timings_json']),
                 'files':[{k:v for k,v in f.items() if k not in ('path','archive_path')} for f in json.loads(run['files_json'])]}
        path=directory/'summary.json'
        if path.exists() and (path.is_symlink() or path.stat().st_nlink!=1):raise GenerationError('CATALOG_EXPORT_UNSAFE_PATH')
        path.write_text(canonical_json(summary),encoding='utf-8');record('summary',path)
        return result

    def report(self,ident: str,kind: str):
        if kind not in REPORT_KINDS:raise GenerationError('RESOURCE_NOT_AVAILABLE')
        run=self.get(ident,verification_only=True)
        if run['phase']!='COMPLETE':raise GenerationError('REPORT_NOT_READY')
        value=json.loads(run['reports_json']).get(kind)
        if value is None:raise GenerationError('RESOURCE_NOT_AVAILABLE')
        directory=self._directory(ident)/'reports'
        path=directory/value['file']
        if path.parent!=directory or path.resolve()!=path or not path.is_file() or path.is_symlink() or path.stat().st_nlink!=1:
            raise GenerationError('RESOURCE_NOT_AVAILABLE')
        if file_hash(path)!=value['sha256'] or path.stat().st_size!=value['size']:
            raise GenerationError('VERIFICATION_REPORT_CHANGED')
        return path

    def summary(self,ident: str):
        """Deliver persisted business evidence with the post-commit availability clock."""
        path=self.report(ident,'summary')
        value=json.loads(path.read_text(encoding='utf-8'))
        run=self.get(ident)
        value['timing']=self.public(run)
        stages=json.loads(run['timings_json'])
        value['stages']=[s for s in stages if s['phase']!='COMPLETE']+[{'phase':'COMPLETE','at':run['completed_at']}]
        value['performance_measurement']='SERVER_POST_PUBLISH; EXTERNAL_CLIENT_REQUIRED_FOR_A20'
        return value


