"""Durable batch versions, approvals and write intents. UNKNOWN never releases a shop lock."""
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import sqlite3
import uuid

from .domain import GenerationError
from .planning import canonical_json, plan_hash, verify_bound_files


def schedule_gate(mode: str, scheduled_at: str | None, now: datetime) -> str:
    if now.utcoffset() is None:
        raise GenerationError('TIMEZONE_REQUIRED')
    if mode == 'IMMEDIATE' and scheduled_at is None:
        return 'DUE'
    if mode != 'SCHEDULED' or not scheduled_at:
        raise GenerationError('EXPLICIT_SCHEDULE_REQUIRED')
    target = datetime.fromisoformat(scheduled_at)
    if target.utcoffset() != timedelta(hours=8):
        raise GenerationError('BEIJING_TIME_REQUIRED')
    if now < target:
        return 'WAITING_TIME'
    return 'DUE' if now <= target + timedelta(seconds=60) else 'MISSED_WINDOW'


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


class Ledger:
    def __init__(self, path: Path):
        self.path = path
        path.parent.mkdir(parents=True, exist_ok=True)
        with self.transaction() as db:
            db.executescript('''
                CREATE TABLE IF NOT EXISTS batches (
                  id TEXT PRIMARY KEY, store_id TEXT NOT NULL, version INTEGER NOT NULL,
                  plan_json TEXT NOT NULL, plan_hash TEXT NOT NULL, approved_hash TEXT,
                  state TEXT NOT NULL, cancel_requested INTEGER NOT NULL DEFAULT 0,
                  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS versions (
                  batch_id TEXT NOT NULL, version INTEGER NOT NULL, plan_json TEXT NOT NULL,
                  plan_hash TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(batch_id,version));
                CREATE TABLE IF NOT EXISTS approvals (
                  batch_id TEXT NOT NULL, version INTEGER NOT NULL, plan_hash TEXT NOT NULL,
                  operator TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(batch_id,version));
                CREATE TABLE IF NOT EXISTS shop_locks (
                  store_id TEXT PRIMARY KEY, batch_id TEXT UNIQUE NOT NULL, token TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS operations (
                  id TEXT PRIMARY KEY, batch_id TEXT NOT NULL, version INTEGER NOT NULL,
                  product_code TEXT NOT NULL, action TEXT NOT NULL, state TEXT NOT NULL,
                  platform_id TEXT, receipt_json TEXT, created_at TEXT NOT NULL,
                  UNIQUE(batch_id,product_code,action));
                CREATE TABLE IF NOT EXISTS events (
                  id INTEGER PRIMARY KEY, batch_id TEXT NOT NULL, kind TEXT NOT NULL,
                  detail TEXT NOT NULL, created_at TEXT NOT NULL);
            ''')

    @contextmanager
    def transaction(self):
        db = sqlite3.connect(self.path, timeout=10, isolation_level=None)
        db.row_factory = sqlite3.Row
        try:
            db.execute('PRAGMA foreign_keys=ON')
            db.execute('BEGIN IMMEDIATE')
            yield db
            db.commit()
        except BaseException:
            db.rollback()
            raise
        finally:
            db.close()

    @staticmethod
    def event(db, batch_id: str, kind: str, detail: str = ''):
        db.execute('INSERT INTO events(batch_id,kind,detail,created_at) VALUES(?,?,?,?)',
                   (batch_id,kind,detail,utc_now()))

    @staticmethod
    def fetch(db, batch_id: str) -> dict:
        row = db.execute('SELECT * FROM batches WHERE id=?', (batch_id,)).fetchone()
        if row is None:
            raise GenerationError('BATCH_NOT_FOUND')
        result = dict(row)
        result['plan'] = json.loads(result.pop('plan_json'))
        return result

    def get(self, batch_id: str) -> dict:
        with self.transaction() as db:
            return self.fetch(db, batch_id)

    def list_batches(self) -> list[dict]:
        with self.transaction() as db:
            return [dict(r) for r in db.execute('SELECT id,version,state,created_at,updated_at FROM batches ORDER BY created_at DESC')]

    def create(self, plan: dict) -> dict:
        ident = uuid.uuid4().hex
        encoded, digest = canonical_json(plan), plan_hash(plan)
        state = 'NEEDS_INPUT' if plan['issues'] else 'READY_FOR_CONFIRMATION'
        now = utc_now()
        with self.transaction() as db:
            db.execute('INSERT INTO batches(id,store_id,version,plan_json,plan_hash,state,created_at,updated_at) VALUES(?,?,1,?,?,?,?,?)',
                       (ident,plan['store_id'],encoded,digest,state,now,now))
            db.execute('INSERT INTO versions VALUES(?,1,?,?,?)', (ident,encoded,digest,now))
            self.event(db, ident, 'CREATED')
            return self.fetch(db, ident)

    def revise(self, batch_id: str, version: int, plan: dict) -> dict:
        with self.transaction() as db:
            old = self.fetch(db, batch_id)
            if old['version'] != version:
                raise GenerationError('STALE_VERSION')
            if old['state'] not in ('NEEDS_INPUT','READY_FOR_CONFIRMATION','APPROVED'):
                raise GenerationError('EXECUTION_STARTED_REVISION_BLOCKED')
            if old['store_id'] != plan['store_id']:
                raise GenerationError('STORE_CHANGE_FORBIDDEN')
            digest, encoded = plan_hash(plan), canonical_json(plan)
            state = 'NEEDS_INPUT' if plan['issues'] else 'READY_FOR_CONFIRMATION'
            db.execute('UPDATE batches SET version=?,plan_json=?,plan_hash=?,approved_hash=NULL,state=?,updated_at=? WHERE id=?',
                       (version+1,encoded,digest,state,utc_now(),batch_id))
            db.execute('INSERT INTO versions VALUES(?,?,?,?,?)', (batch_id,version+1,encoded,digest,utc_now()))
            self.event(db,batch_id,'APPROVAL_INVALIDATED',str(version+1))
            return self.fetch(db,batch_id)

    def confirm(self, batch_id: str, version: int, digest: str, operator: str):
        if not operator.strip():
            raise GenerationError('CONFIRMING_OPERATOR_REQUIRED')
        with self.transaction() as db:
            batch = self.fetch(db,batch_id)
            if batch['version'] != version or batch['plan_hash'] != digest:
                raise GenerationError('STALE_CONFIRMATION')
            if batch['state'] not in ('READY_FOR_CONFIRMATION','APPROVED') or batch['plan']['issues']:
                raise GenerationError('BATCH_NOT_READY')
            verify_bound_files(batch['plan'])
            if batch['approved_hash'] == digest:
                return
            db.execute('INSERT INTO approvals VALUES(?,?,?,?,?)',(batch_id,version,digest,operator,utc_now()))
            db.execute("UPDATE batches SET approved_hash=?,state='APPROVED',updated_at=? WHERE id=?",(digest,utc_now(),batch_id))
            self.event(db,batch_id,'APPROVED',digest)

    def claim(self, batch_id: str) -> str:
        with self.transaction() as db:
            batch = self.fetch(db,batch_id)
            if batch['state'] != 'APPROVED' or batch['approved_hash'] != batch['plan_hash']:
                raise GenerationError('BATCH_NOT_APPROVED_OR_ALREADY_CLAIMED')
            verify_bound_files(batch['plan'])
            token = uuid.uuid4().hex
            try:
                db.execute('INSERT INTO shop_locks VALUES(?,?,?)',(batch['store_id'],batch_id,token))
            except sqlite3.IntegrityError as exc:
                raise GenerationError('SHOP_BUSY') from exc
            db.execute("UPDATE batches SET state='EXECUTING',updated_at=? WHERE id=?",(utc_now(),batch_id))
            self.event(db,batch_id,'CLAIMED')
            return token

    def owned(self, db, batch_id: str, token: str) -> dict:
        batch = self.fetch(db,batch_id)
        lock = db.execute('SELECT * FROM shop_locks WHERE batch_id=? AND token=?',(batch_id,token)).fetchone()
        if lock is None or batch['state'] != 'EXECUTING' or batch['cancel_requested']:
            raise GenerationError('EXECUTION_OWNER_OR_STATE_CONFLICT')
        if batch['approved_hash'] != batch['plan_hash']:
            raise GenerationError('APPROVAL_DRIFT')
        return batch

    def begin_operation(self, batch_id: str, token: str, product_code: str, action: str) -> str:
        if action not in ('CREATE_DRAFT','PUBLISH','VERIFY_BACKEND','VERIFY_NATIVE'):
            raise GenerationError('UNSUPPORTED_OPERATION')
        with self.transaction() as db:
            batch = self.owned(db,batch_id,token)
            verify_bound_files(batch['plan'])
            if product_code not in {p['product_code'] for p in batch['plan']['products']}:
                raise GenerationError('PRODUCT_OUTSIDE_APPROVED_PLAN')
            if db.execute("SELECT 1 FROM operations WHERE batch_id=? AND state!='VERIFIED'",(batch_id,)).fetchone():
                raise GenerationError('UNRESOLVED_OPERATION_NO_REPLAY')
            if action != 'CREATE_DRAFT':
                required = {'PUBLISH':'CREATE_DRAFT','VERIFY_BACKEND':'PUBLISH','VERIFY_NATIVE':'VERIFY_BACKEND'}[action]
                if not db.execute('SELECT 1 FROM operations WHERE batch_id=? AND product_code=? AND action=? AND state=?',
                                  (batch_id,product_code,required,'VERIFIED')).fetchone():
                    raise GenerationError('OPERATION_PREREQUISITE_MISSING')
            ident = uuid.uuid4().hex
            try:
                db.execute('INSERT INTO operations(id,batch_id,version,product_code,action,state,created_at) VALUES(?,?,?,?,?,?,?)',
                           (ident,batch_id,batch['version'],product_code,action,'IN_FLIGHT',utc_now()))
            except sqlite3.IntegrityError as exc:
                raise GenerationError('DUPLICATE_OPERATION_NO_REPLAY') from exc
            self.event(db,batch_id,'OPERATION_INTENT',ident)
            return ident

    def finish_operation(self, operation_id: str, token: str, state: str, platform_id: str | None, receipt: dict):
        if state not in ('VERIFIED','FAILED','UNKNOWN'):
            raise GenerationError('INVALID_OPERATION_RESULT')
        with self.transaction() as db:
            op = db.execute('SELECT * FROM operations WHERE id=?',(operation_id,)).fetchone()
            if not op or op['state'] != 'IN_FLIGHT':
                raise GenerationError('OPERATION_NOT_IN_FLIGHT')
            self.owned(db,op['batch_id'],token)
            if state == 'VERIFIED':
                required = {'CREATE_DRAFT':{'identity','unlisted','fields','skus','images'},
                            'PUBLISH':{'identity','listed','inventory','approved_content'},
                            'VERIFY_BACKEND':{'identity','fields','skus','images','listed','categories','series','banners'},
                            'VERIFY_NATIVE':{'identity','name','price','visible','images','skus','sellability','entry_paths'}}[op['action']]
                if not platform_id or not receipt.get('evidence_reference') or any(receipt.get(k) is not True for k in required):
                    raise GenerationError('VERIFICATION_INCOMPLETE')
                previous = db.execute('SELECT platform_id FROM operations WHERE batch_id=? AND product_code=? AND action=? AND state=?',
                                      (op['batch_id'],op['product_code'],'CREATE_DRAFT','VERIFIED')).fetchone()
                if previous and previous['platform_id'] != platform_id:
                    raise GenerationError('PLATFORM_ID_CHANGED')
            db.execute('UPDATE operations SET state=?,platform_id=?,receipt_json=? WHERE id=?',
                       (state,platform_id,canonical_json(receipt),operation_id))
            self.event(db,op['batch_id'],'OPERATION_'+state,operation_id)
            if state != 'VERIFIED':
                db.execute('UPDATE batches SET state=?,updated_at=? WHERE id=?',(state,utc_now(),op['batch_id']))
                # Retain lock until read-only reconciliation establishes the remote outcome.

    def complete(self, batch_id: str, token: str):
        with self.transaction() as db:
            batch = self.owned(db,batch_id,token)
            expected = {(p['product_code'],a) for p in batch['plan']['products'] for a in ('CREATE_DRAFT','PUBLISH','VERIFY_BACKEND','VERIFY_NATIVE')}
            actual = {(r['product_code'],r['action']) for r in db.execute("SELECT * FROM operations WHERE batch_id=? AND state='VERIFIED'",(batch_id,))}
            if not expected or expected != actual:
                raise GenerationError('VERIFICATION_INCOMPLETE')
            db.execute("UPDATE batches SET state='COMPLETED',updated_at=? WHERE id=?",(utc_now(),batch_id))
            db.execute('DELETE FROM shop_locks WHERE batch_id=?',(batch_id,))
            self.event(db,batch_id,'COMPLETED')

    def cancel(self, batch_id: str):
        with self.transaction() as db:
            batch = self.fetch(db,batch_id)
            if batch['state'] == 'COMPLETED':
                raise GenerationError('BATCH_ALREADY_COMPLETED')
            inflight = db.execute("SELECT 1 FROM operations WHERE batch_id=? AND state IN ('IN_FLIGHT','UNKNOWN')",(batch_id,)).fetchone()
            state = 'UNKNOWN' if inflight else 'CANCELLED'
            db.execute('UPDATE batches SET cancel_requested=1,state=?,updated_at=? WHERE id=?',(state,utc_now(),batch_id))
            db.execute("UPDATE operations SET state='UNKNOWN' WHERE batch_id=? AND state='IN_FLIGHT'",(batch_id,))
            # An active executor may still be alive; cancellation never releases its shop.
            self.event(db,batch_id,'CANCEL_REQUESTED')

    def recover_interrupted(self):
        """Only call after acquiring the exclusive worker process lock, never on web startup."""
        with self.transaction() as db:
            for row in db.execute("SELECT id FROM batches WHERE state='EXECUTING'").fetchall():
                db.execute("UPDATE batches SET state='UNKNOWN',updated_at=? WHERE id=?",(utc_now(),row['id']))
                db.execute("UPDATE operations SET state='UNKNOWN' WHERE batch_id=? AND state='IN_FLIGHT'",(row['id'],))
                self.event(db,row['id'],'RECOVERY_READ_ONLY_REQUIRED')

    def operations(self, batch_id: str) -> list[dict]:
        with self.transaction() as db:
            return [dict(r) for r in db.execute('SELECT * FROM operations WHERE batch_id=? ORDER BY created_at',(batch_id,))]
