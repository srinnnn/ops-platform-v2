"""Single-writer local journal. Integrity evidence, not an independent trust anchor."""
from __future__ import annotations

import getpass
import hashlib
import json
import os
import platform
import shutil
import sqlite3
import threading
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path


def canonical(value) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def digest(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def identity() -> dict:
    result = {"windows_user": getpass.getuser(), "windows_sid": None, "device": platform.node()}
    if os.name == "nt":
        import win32api
        import win32con
        import win32security
        token = win32security.OpenProcessToken(win32api.GetCurrentProcess(), win32con.TOKEN_QUERY)
        sid = win32security.GetTokenInformation(token, win32security.TokenUser)[0]
        result["windows_sid"] = win32security.ConvertSidToStringSid(sid)
        token.Close()
    return result


class IntegrityError(RuntimeError):
    pass


class Store:
    def __init__(self, root: Path, minimum_free: int = 1024**3):
        self.root = root
        self.root.mkdir(parents=True, exist_ok=True)
        (root / "objects").mkdir(exist_ok=True)
        (root / "backups").mkdir(exist_ok=True)
        self.minimum_free = minimum_free
        self.lock = threading.RLock()
        self.actor = identity()
        self.session = uuid.uuid4().hex
        self.db = sqlite3.connect(root / "review.sqlite3", check_same_thread=False, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.execute("PRAGMA busy_timeout=5000")
        self.db.executescript("""
        CREATE TABLE IF NOT EXISTS events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
          payload TEXT NOT NULL, previous TEXT NOT NULL, hash TEXT UNIQUE NOT NULL);
        CREATE TABLE IF NOT EXISTS entities (
          kind TEXT NOT NULL, id TEXT NOT NULL, document TEXT NOT NULL, event_hash TEXT NOT NULL,
          PRIMARY KEY(kind,id));
        CREATE TABLE IF NOT EXISTS received (
          event_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, sequence INTEGER NOT NULL,
          hash TEXT NOT NULL, UNIQUE(run_id,sequence));
        CREATE TRIGGER IF NOT EXISTS no_event_update BEFORE UPDATE ON events
          BEGIN SELECT RAISE(ABORT,'audit events are append only'); END;
        CREATE TRIGGER IF NOT EXISTS no_event_delete BEFORE DELETE ON events
          BEGIN SELECT RAISE(ABORT,'audit events are append only'); END;
        """)
        self.verify()

    def space(self):
        if shutil.disk_usage(self.root).free < self.minimum_free:
            raise OSError("磁盘剩余空间不足1GB，停止写入和新任务，不删除历史证据")

    @contextmanager
    def transaction(self):
        with self.lock:
            self.space()
            self.db.execute("BEGIN IMMEDIATE")
            try:
                yield
                self.db.execute("COMMIT")
            except BaseException:
                self.db.execute("ROLLBACK")
                raise

    def _event(self, action: str, data: dict, run_id: str | None = None) -> str:
        previous_row = self.db.execute("SELECT hash,payload FROM events ORDER BY seq DESC LIMIT 1").fetchone()
        previous = previous_row["hash"] if previous_row else "0" * 64
        timestamp = now()
        clock_backwards = bool(previous_row and timestamp < json.loads(previous_row["payload"])["received_at"])
        event = {"action": action, "data": data, "run_id": run_id, "actor": self.actor,
                 "received_at": timestamp, "monotonic_ns": time.monotonic_ns(),
                 "process_session": self.session, "clock_backwards": clock_backwards}
        payload = canonical(event)
        value = digest((previous + "\n" + payload).encode())
        self.db.execute("INSERT INTO events(id,payload,previous,hash) VALUES(?,?,?,?)",
                        (uuid.uuid4().hex, payload, previous, value))
        return value

    def event(self, action: str, data: dict, run_id: str | None = None):
        with self.transaction():
            return self._event(action, data, run_id)

    def _put(self, kind, identifier, document, action, run_id=None, detail=None):
        encoded = canonical(document)
        event_hash = self._event(action, {"entity": {"kind": kind, "id": identifier,
                                "sha256": digest(encoded.encode())}, **(detail or {})}, run_id)
        self.db.execute("INSERT INTO entities VALUES(?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET "
                        "document=excluded.document,event_hash=excluded.event_hash",
                        (kind, identifier, encoded, event_hash))

    def put(self, kind, identifier, document, action, run_id=None, detail=None):
        with self.transaction():
            self._put(kind, identifier, document, action, run_id, detail)

    def get(self, kind, identifier):
        with self.lock:
            row = self.db.execute("SELECT * FROM entities WHERE kind=? AND id=?", (kind, identifier)).fetchone()
            if row is None:
                raise KeyError(identifier)
            event = self.db.execute("SELECT payload FROM events WHERE hash=?", (row["event_hash"],)).fetchone()
            if not event or json.loads(event[0])["data"]["entity"]["sha256"] != digest(row["document"].encode()):
                raise IntegrityError(f"数据完整性异常：{kind}/{identifier}")
            return json.loads(row["document"])

    def list(self, kind):
        with self.lock:
            ids = [r[0] for r in self.db.execute("SELECT id FROM entities WHERE kind=? ORDER BY rowid DESC", (kind,))]
            return [self.get(kind, identifier) for identifier in ids]

    def events(self, run_id=None):
        with self.lock:
            values = [{"seq": r["seq"], "hash": r["hash"], "previous": r["previous"],
                       **json.loads(r["payload"])} for r in self.db.execute("SELECT * FROM events ORDER BY seq")]
            return [v for v in values if run_id is None or v["run_id"] == run_id]

    def object(self, content: bytes, name: str, media_type="application/octet-stream"):
        self.space()
        sha = digest(content)
        dest = self.root / "objects" / sha
        with self.lock:
            if not dest.exists():
                temporary = dest.with_suffix(".tmp")
                with temporary.open("wb") as target:
                    target.write(content)
                    target.flush()
                    os.fsync(target.fileno())
                temporary.replace(dest)
            if digest(dest.read_bytes()) != sha:
                raise IntegrityError("证据对象哈希异常")
            try:
                self.get("artifact", sha)
            except KeyError:
                self.put("artifact", sha, {"id": sha, "name": Path(name).name,
                         "size": len(content), "media_type": media_type}, "EVIDENCE_STORED")
        return sha

    def read_object(self, sha):
        self.get("artifact", sha)
        if len(sha) != 64 or any(c not in "0123456789abcdef" for c in sha):
            raise IntegrityError("无效证据哈希")
        content = (self.root / "objects" / sha).read_bytes()
        if digest(content) != sha:
            raise IntegrityError("证据缺失或已更改")
        return content

    def verify(self):
        with self.lock:
            return self._verify_database(self.db)

    @staticmethod
    def _verify_database(db):
        previous = "0" * 64
        last_seq = 0
        heads = {}
        for row in db.execute("SELECT * FROM events ORDER BY seq"):
            if row["seq"] != last_seq + 1 or row["previous"] != previous or digest((previous + "\n" + row["payload"]).encode()) != row["hash"]:
                raise IntegrityError("审计事件链断裂或内容改变")
            previous, last_seq = row["hash"], row["seq"]
            entity = json.loads(row["payload"])["data"].get("entity")
            if entity:
                heads[(entity["kind"], entity["id"])] = row["hash"]
        actual = {(r["kind"], r["id"]): r["event_hash"] for r in db.execute("SELECT * FROM entities")}
        if actual != heads:
            raise IntegrityError("实体记录缺失或回滚，与事件链最新版本不一致")
        for row in db.execute('SELECT e.kind,e.id,e.document,a.payload FROM entities e LEFT JOIN events a ON e.event_hash=a.hash'):
            if not row['payload'] or json.loads(row['payload'])["data"]["entity"]["sha256"] != digest(row['document'].encode()):
                raise IntegrityError(f"数据完整性异常：{row['kind']}/{row['id']}")
        return {"events": last_seq, "head": previous,
                "limitation": "本地完整性检查不提供独立时间戳或抵抗整库回滚的证明"}

    def backup(self, progress=None):
        with self.lock:
            self.space()
            target = self.root / "backups" / (datetime.now().strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:8])
            target.mkdir()
            connection = sqlite3.connect(target / "review.sqlite3")
            connection.row_factory=sqlite3.Row
            try:
                self.db.backup(connection)
            except BaseException:
                connection.close();raise
        # Validate the fixed SQLite snapshot and copy immutable objects without
        # holding the live writer lock. UI reads and heartbeats remain available.
        try:
            integrity = self._verify_database(connection)
            refs=[json.loads(r[0]) for r in connection.execute("SELECT document FROM entities WHERE kind='artifact' ORDER BY rowid DESC")]
            (target / "objects").mkdir()
            if progress:progress(0,len(refs))
            for index,artifact in enumerate(refs):
                sha=artifact['id']
                if len(sha)!=64 or any(c not in '0123456789abcdef' for c in sha):raise IntegrityError('无效证据哈希')
                content = (self.root/'objects'/sha).read_bytes()
                if digest(content)!=sha:raise IntegrityError('证据缺失或已更改')
                (target / "objects" / artifact["id"]).write_bytes(content)
                if progress:progress(index+1,len(refs))
            (target / "manifest.json").write_text(canonical({"integrity": integrity, "artifacts": refs}), encoding="utf-8")
            return target.name
        finally:
            connection.close()
