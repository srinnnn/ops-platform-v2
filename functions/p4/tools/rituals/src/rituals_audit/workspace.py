"""Mutable work in progress, separate from the immutable business audit records."""
import json
import re
import time
import uuid

from .models import canonical

FIELDS = {"schema_version", "documents", "pageRanges", "selectedPages", "scopeAttested", "reviewed",
    "pageNotes", "manualPageNotes", "currentNote", "manualCode", "manualText", "decisions", "selected",
    "sourcePage", "batch", "name", "spec", "amount", "mini", "wechat", "excludeReason", "standard",
    "sessionId", "manager", "bulkDraft", "batchDraft"}


class Workspaces:
    def __init__(self, audit):
        self.audit = audit
        self.db = audit.db
        self.db.executescript("""
          CREATE TABLE IF NOT EXISTS workspace_drafts(
            id TEXT PRIMARY KEY, revision INTEGER NOT NULL, updated_at REAL NOT NULL, data TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS workspace_current(
            slot INTEGER PRIMARY KEY CHECK(slot=1), work_id TEXT NOT NULL REFERENCES workspace_drafts(id));
        """)

    def current(self):
        return self.db.execute("SELECT d.* FROM workspace_drafts d JOIN workspace_current c ON c.work_id=d.id WHERE c.slot=1").fetchone()

    def response(self, row):
        previous = self.db.execute("SELECT id,data,updated_at FROM workspace_drafts WHERE id!=? ORDER BY updated_at DESC LIMIT 1", (row["id"],)).fetchone()
        return {"work_id": row["id"], "revision": row["revision"], "updated_at": row["updated_at"],
                "data": json.loads(row["data"]), "persisted": True,
                "previous": {"work_id": previous["id"], "batch": json.loads(previous["data"]).get("batch", "未命名工作")} if previous else None}

    def load(self):
        self.db.execute("BEGIN IMMEDIATE")
        try:
            row = self.current()
            if row is None:
                identifier = uuid.uuid4().hex
                self.db.execute("INSERT INTO workspace_drafts VALUES(?,?,?,?)", (identifier, 0, time.time(), "{}"))
                self.db.execute("INSERT INTO workspace_current VALUES(1,?)", (identifier,))
            result = self.response(self.current())
            self.db.commit()
            return result
        except Exception:
            self.db.rollback(); raise

    def expected(self, payload):
        row = self.current()
        if row is None or row["id"] != payload.get("work_id") or row["revision"] != payload.get("expected_revision"):
            raise ValueError("WORKSPACE_CONFLICT")
        return row

    def save(self, payload):
        data = payload.get("data")
        if set(payload) != {"work_id", "expected_revision", "data"} or type(payload.get("expected_revision")) is not int or \
                not isinstance(data, dict) or set(data)-FIELDS or data.get("schema_version") != 1 or len(canonical(data)) > 700000:
            raise ValueError("INVALID_WORKSPACE_DATA")
        self.db.execute("BEGIN IMMEDIATE")
        try:
            current = self.current()
            # A response can be lost after commit. An identical retry is safe.
            if current is not None and current["id"] == payload["work_id"] and \
                    current["revision"] == payload["expected_revision"] + 1 and current["data"] == canonical(data).decode():
                result = self.response(current); self.db.commit(); return result
            row = self.expected(payload)
            self.db.execute("UPDATE workspace_drafts SET revision=?,updated_at=?,data=? WHERE id=?",
                (row["revision"]+1, time.time(), canonical(data).decode(), row["id"]))
            result = self.response(self.current()); self.db.commit(); return result
        except Exception:
            self.db.rollback(); raise

    def start(self, payload):
        if set(payload)-{"work_id", "expected_revision", "target_id"}: raise ValueError("INVALID_WORKSPACE_DATA")
        self.db.execute("BEGIN IMMEDIATE")
        try:
            previous = self.expected(payload)
            identifier = payload.get("target_id")
            if identifier:
                if not isinstance(identifier, str) or not re.fullmatch(r"[a-f0-9]{32}", identifier) or self.db.execute(
                        "SELECT id FROM workspace_drafts WHERE id=?", (identifier,)).fetchone() is None:
                    raise ValueError("WORKSPACE_NOT_FOUND")
            else:
                identifier=uuid.uuid4().hex
                self.db.execute("INSERT INTO workspace_drafts VALUES(?,?,?,?)", (identifier,0,time.time(),"{}"))
            self.db.execute("UPDATE workspace_current SET work_id=? WHERE slot=1",(identifier,))
            self.db.execute("UPDATE workspace_drafts SET revision=revision+1,updated_at=? WHERE id=?", (time.time(), identifier))
            self.audit.append("workspace.switched" if payload.get("target_id") else "workspace.started",
                {"previous_work_id":previous["id"],"work_id":identifier},commit=False)
            result=self.response(self.current());self.db.commit();return result
        except Exception:
            self.db.rollback();raise
