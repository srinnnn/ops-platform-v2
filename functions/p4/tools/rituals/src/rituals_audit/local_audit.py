"""Local, append-only application audit. Detects edits; cannot resist a local administrator."""
import getpass
import math
import json
import sqlite3
import time
import uuid
from pathlib import Path

from .models import canonical, fingerprint


class LocalAudit:
    def __init__(self, home: Path):
        home.mkdir(parents=True, exist_ok=True)
        self.home = home
        self.context = {}
        self.path = home / "audit.sqlite3"
        self.marker = home / "audit-created.json"
        if self.marker.exists() and not self.path.exists():
            raise ValueError("LOCAL_AUDIT_DATABASE_MISSING")
        self.db = sqlite3.connect(self.path)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.execute("PRAGMA foreign_keys=ON")
        self.db.execute("PRAGMA busy_timeout=5000")
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS events(
                seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT UNIQUE NOT NULL,
                at REAL NOT NULL, actor TEXT NOT NULL, kind TEXT NOT NULL,
                payload TEXT NOT NULL, previous_hash TEXT NOT NULL, content_hash TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS standards(id TEXT PRIMARY KEY, batch_id TEXT NOT NULL,
                content TEXT NOT NULL, manifest TEXT NOT NULL, at REAL NOT NULL);
            CREATE TABLE IF NOT EXISTS bindings(id TEXT PRIMARY KEY, standard_id TEXT NOT NULL,
                content TEXT NOT NULL, at REAL NOT NULL);
            CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, binding_id TEXT NOT NULL,
                standard_id TEXT NOT NULL, request TEXT NOT NULL, result TEXT NOT NULL, at REAL NOT NULL);
            CREATE TABLE IF NOT EXISTS batch_runs(id TEXT PRIMARY KEY, standard_id TEXT NOT NULL,
                request TEXT NOT NULL, result TEXT NOT NULL, at REAL NOT NULL);
            CREATE TRIGGER IF NOT EXISTS batch_runs_no_update BEFORE UPDATE ON batch_runs BEGIN SELECT RAISE(ABORT,'APPEND_ONLY'); END;
            CREATE TRIGGER IF NOT EXISTS batch_runs_no_delete BEFORE DELETE ON batch_runs BEGIN SELECT RAISE(ABORT,'APPEND_ONLY'); END;
            CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'APPEND_ONLY'); END;
            CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'APPEND_ONLY'); END;
            CREATE TRIGGER IF NOT EXISTS standards_no_update BEFORE UPDATE ON standards BEGIN SELECT RAISE(ABORT,'APPEND_ONLY'); END;
            CREATE TRIGGER IF NOT EXISTS standards_no_delete BEFORE DELETE ON standards BEGIN SELECT RAISE(ABORT,'APPEND_ONLY'); END;
            CREATE TRIGGER IF NOT EXISTS bindings_no_update BEFORE UPDATE ON bindings BEGIN SELECT RAISE(ABORT,'APPEND_ONLY'); END;
            CREATE TRIGGER IF NOT EXISTS bindings_no_delete BEFORE DELETE ON bindings BEGIN SELECT RAISE(ABORT,'APPEND_ONLY'); END;
            CREATE TRIGGER IF NOT EXISTS runs_no_update BEFORE UPDATE ON runs BEGIN SELECT RAISE(ABORT,'APPEND_ONLY'); END;
            CREATE TRIGGER IF NOT EXISTS runs_no_delete BEFORE DELETE ON runs BEGIN SELECT RAISE(ABORT,'APPEND_ONLY'); END;
        """)
        if not self.marker.exists():
            self.marker.write_text(json.dumps({"audit_id": uuid.uuid4().hex, "created_at": time.time()}), encoding="utf-8")
        self.audit_id = json.loads(self.marker.read_text(encoding="utf-8"))["audit_id"]
        if not self.check()["valid"]:
            raise ValueError("LOCAL_AUDIT_CHAIN_INVALID")

    def check(self):
        previous = "0" * 64
        count = 0
        for row in self.db.execute("SELECT * FROM events ORDER BY seq"):
            count += 1
            body = {"audit_id": self.audit_id, "seq": row["seq"], "event_id": row["event_id"],
                    "at": row["at"], "actor": row["actor"], "kind": row["kind"],
                    "payload": json.loads(row["payload"]), "previous_hash": row["previous_hash"]}
            if row["seq"] != count or row["previous_hash"] != previous or row["content_hash"] != fingerprint(body):
                return {"valid": False, "event_count": count, "tip_hash": previous}
            previous = row["content_hash"]
        return {"valid": True, "event_count": count, "tip_hash": previous}

    def append(self, kind: str, payload: dict, event_id: str | None = None, *, commit: bool = True):
        if self.context:
            payload = {**payload, "audit_context": dict(self.context)}
        own_transaction = not self.db.in_transaction
        if own_transaction: self.db.execute("BEGIN IMMEDIATE")
        try:
            if not self.check()["valid"]:
                raise ValueError("LOCAL_AUDIT_CHAIN_INVALID")
            event_id = event_id or uuid.uuid4().hex
            old = self.db.execute("SELECT * FROM events WHERE event_id=?", (event_id,)).fetchone()
            if old:
                if old["kind"] != kind or json.loads(old["payload"]) != payload:
                    raise ValueError("EVENT_ID_REUSED_WITH_DIFFERENT_CONTENT")
                if commit: self.db.commit()
                return {"event_id": event_id, "sequence": old["seq"], "content_hash": old["content_hash"], "persisted": True}
            last = self.db.execute("SELECT seq,content_hash FROM events ORDER BY seq DESC LIMIT 1").fetchone()
            at = time.time()
            body = {"audit_id": self.audit_id, "seq": 1 if last is None else last["seq"] + 1,
                    "event_id": event_id, "at": at, "actor": getpass.getuser(), "kind": kind,
                    "payload": payload, "previous_hash": "0" * 64 if last is None else last["content_hash"]}
            digest = fingerprint(body)
            self.db.execute("INSERT INTO events(seq,event_id,at,actor,kind,payload,previous_hash,content_hash) VALUES(?,?,?,?,?,?,?,?)",
                            (body["seq"], event_id, at, body["actor"], kind, canonical(payload).decode(), body["previous_hash"], digest))
            if commit: self.db.commit()
            return {"event_id": event_id, "sequence": body["seq"], "recorded_at": at,
                    "content_hash": digest, "persisted": True, "storage": "local"}
        except Exception:
            if own_transaction: self.db.rollback()
            raise

    def put_standard(self, batch_id: str, content: dict, manifest: dict):
        identifier = uuid.uuid4().hex
        self.context.update(standard_id=identifier, batch_id=batch_id, documents=manifest["source_digests"],
                            selected_pages=manifest["selected_pages"])
        try:
            self.db.execute("INSERT INTO standards VALUES(?,?,?,?,?)",
                            (identifier, batch_id, canonical(content).decode(), canonical(manifest).decode(), time.time()))
            self.append("standard.confirmed", {"standard_id": identifier, "batch_id": batch_id,
                        "content_hash": fingerprint(content), "manifest_hash": fingerprint(manifest),
                        "selected_pages": manifest["selected_pages"]}, commit=False)
            self.db.commit()
        except Exception:
            self.db.rollback()
            raise
        return {"standard_id": identifier, "content_hash": fingerprint(content), "active": True}

    def get_standard(self, identifier: str, *, require_active: bool = True):
        row = self.db.execute("SELECT * FROM standards WHERE id=?", (identifier,)).fetchone()
        if row is None: raise ValueError("STANDARD_NOT_FOUND")
        latest = self.db.execute("SELECT id FROM standards WHERE batch_id=? ORDER BY at DESC LIMIT 1", (row["batch_id"],)).fetchone()
        if require_active and latest["id"] != identifier: raise ValueError("STANDARD_STALE")
        return json.loads(row["content"]), json.loads(row["manifest"])

    def put_binding(self, content: dict):
        identifier = uuid.uuid4().hex
        try:
            self.db.execute("INSERT INTO bindings VALUES(?,?,?,?)",
                            (identifier, content["standard_id"], canonical(content).decode(), time.time()))
            self.append("binding.confirmed", {"binding_id": identifier, "binding": content}, commit=False)
            self.db.commit()
        except Exception:
            self.db.rollback()
            raise
        return {"binding_id": identifier, "binding": content}

    def get_binding(self, identifier: str):
        row = self.db.execute("SELECT content FROM bindings WHERE id=?", (identifier,)).fetchone()
        if row is None: raise ValueError("BINDING_NOT_FOUND")
        return json.loads(row["content"])

    def put_run(self, request: dict, result: dict):
        identifier = uuid.uuid4().hex
        self.context.update(run_id=identifier, standard_id=request["standard_id"])
        try:
            self.db.execute("INSERT INTO runs VALUES(?,?,?,?,?,?)", (identifier, request["binding_id"],
                            request["standard_id"], canonical(request).decode(), canonical(result).decode(), time.time()))
            receipt = self.append("verification.completed", {"run_id": identifier,
                "request_hash": fingerprint(request), "result": result}, commit=False)
            self.db.commit()
        except Exception:
            self.db.rollback()
            raise
        return {"run_id": identifier, "verification": result, "allow_submit": False,
                "decision_reason": "POST_LISTING_READ_ONLY_INSPECTION", "audit_event": receipt,
                "storage": "local"}

    def coverage(self, batch_id: str):
        standard = self.db.execute("SELECT * FROM standards WHERE batch_id=? ORDER BY at DESC LIMIT 1", (batch_id,)).fetchone()
        if standard is None: raise ValueError("STANDARD_NOT_FOUND")
        rows = json.loads(standard["content"])["rows"]
        bindings = [(r["id"], json.loads(r["content"])) for r in self.db.execute(
            "SELECT * FROM bindings WHERE standard_id=?", (standard["id"],))]
        latest = {r["binding_id"]: r for r in self.db.execute("SELECT * FROM runs WHERE standard_id=? ORDER BY at", (standard["id"],))}
        output = []
        for item in rows:
            channels = {}
            for channel in item["channels"]:
                matching = [(ident, b) for ident, b in bindings if b["channel"] == channel and item["code"] in b["expected_codes"]]
                if len(matching) != 1:
                    channels[channel] = {"status": "UNMAPPED" if not matching else "AMBIGUOUS_BINDING"}
                else:
                    run = latest.get(matching[0][0])
                    channels[channel] = {"status": json.loads(run["result"])["status"] if run else "NOT_CHECKED",
                                         "run_id": run["id"] if run else None}
            output.append({"code": item["code"], "price_minor": item["price_minor"], "channels": channels})
        self.append("audit.coverage_viewed", {"batch_id": batch_id})
        return {"standard_id": standard["id"], "rows": output, "independent_platform_proof": False}

    def export(self, run_id: str):
        run = self.db.execute("SELECT * FROM runs WHERE id=?", (run_id,)).fetchone()
        if run is None: raise ValueError("RUN_NOT_FOUND")
        self.append("audit.exported", {"run_id": run_id})
        return {"audit_id": self.audit_id, "chain": self.check(),
                "events": [dict(r) for r in self.db.execute("SELECT * FROM events ORDER BY seq")],
                "standards": [dict(r) for r in self.db.execute("SELECT * FROM standards")],
                "bindings": [dict(r) for r in self.db.execute("SELECT * FROM bindings")],
                "runs": [dict(r) for r in self.db.execute("SELECT * FROM runs")],
                "batch_runs": [dict(r) for r in self.db.execute("SELECT * FROM batch_runs")],
                "warning": "Local hash chain detects edits; local administrators can delete or replace all files."}

    def close(self):
        self.db.close()

    def put_batch(self, request, result):
        identifier = uuid.uuid4().hex
        self.context.update(run_id=identifier, standard_id=request["standard_id"])
        try:
            self.db.execute("INSERT INTO batch_runs VALUES(?,?,?,?,?)", (identifier, request["standard_id"],
                canonical(request).decode(), canonical(result).decode(), time.time()))
            receipt = self.append("batch.completed", {"run_id": identifier,
                "request_hash": fingerprint(request), "result_hash": fingerprint(result),
                "status": result["status"], "counts": result["counts"]}, commit=False)
            self.db.commit()
        except Exception:
            self.db.rollback();raise
        return {"run_id": identifier, "standard_id": request["standard_id"], "result": result, "audit_event": receipt}

    def export_batch(self, identifier):
        if self.db.execute("SELECT id FROM batch_runs WHERE id=?", (identifier,)).fetchone() is None:
            raise ValueError("BATCH_RUN_NOT_FOUND")
        return self.archive()

    def archive(self):
        return {"audit_id": self.audit_id, "chain": self.check(),
            "events": [dict(r) for r in self.db.execute("SELECT * FROM events ORDER BY seq")],
            "standards": [dict(r) for r in self.db.execute("SELECT * FROM standards")],
            "bindings": [dict(r) for r in self.db.execute("SELECT * FROM bindings")],
            "runs": [dict(r) for r in self.db.execute("SELECT * FROM runs")],
            "batch_runs": [dict(r) for r in self.db.execute("SELECT * FROM batch_runs")],
            "warning": "Local hash chain detects edits; local administrators can delete or replace all files."}

    @staticmethod
    def validate_filters(filters):
        if not isinstance(filters, dict) or set(filters) - {"actor", "batch_id", "standard_id", "session_id", "run_id", "device_id", "document_sha256", "from_ms", "to_ms"}:
            raise ValueError("INVALID_AUDIT_FILTERS")
        for key, value in filters.items():
            if key in ("from_ms", "to_ms"):
                if type(value) not in (float, int) or not math.isfinite(value) or value < 0:
                    raise ValueError("INVALID_AUDIT_TIME")
            elif not isinstance(value, str) or len(value) > 500:
                raise ValueError("INVALID_AUDIT_FILTERS")
        if filters.get("from_ms", 0) > filters.get("to_ms", float("inf")):
            raise ValueError("INVALID_AUDIT_TIME_RANGE")

    def query(self, request):
        filters = request.get("filters", {})
        self.validate_filters(filters)
        limit, before = request.get("limit", 50), request.get("before_seq", 0)
        snapshot = request.get("snapshot_seq", self.db.execute("SELECT COALESCE(MAX(seq),0) FROM events").fetchone()[0])
        if type(limit) is not int or not 1 <= limit <= 100 or type(before) is not int or before < 0 or type(snapshot) is not int or snapshot < 0:
            raise ValueError("INVALID_AUDIT_PAGE")
        # Build association maps for legacy records that predate audit_context.
        standards = {r["id"]: dict(r) for r in self.db.execute("SELECT * FROM standards ORDER BY at DESC")}
        runs = {r["id"]: r["standard_id"] for table in ("batch_runs", "runs") for r in self.db.execute(f"SELECT id,standard_id FROM {table}")}
        output, total, budget, page_full = [], 0, 0, False
        for record in self.db.execute("SELECT * FROM events WHERE seq<=? ORDER BY seq DESC", (snapshot,)):
            item = dict(record); data = json.loads(item["payload"])
            context = dict(data.get("audit_context", {}))
            run_id = context.get("run_id") or data.get("run_id")
            standard_id = context.get("standard_id") or data.get("standard_id") or runs.get(run_id)
            standard = standards.get(standard_id)
            manifest = json.loads(standard["manifest"]) if standard else {}
            context.update(run_id=run_id, standard_id=standard_id,
                           batch_id=context.get("batch_id") or data.get("batch_id") or (standard["batch_id"] if standard else None))
            context["documents"] = context.get("documents") or manifest.get("source_digests", [])
            context["document_sha256"] = context.get("document_sha256") or data.get("sha256")
            at_ms = round(item["at"] * 1000)
            if any((key == "actor" and value.lower() not in item["actor"].lower()) or
                   (key == "from_ms" and at_ms < value) or (key == "to_ms" and at_ms > value) or
                   (key == "document_sha256" and value != context.get(key) and value not in context["documents"]) or
                   (key not in ("actor", "from_ms", "to_ms", "document_sha256") and context.get(key) != value)
                   for key, value in filters.items() if value != ""):
                continue
            total += 1
            if before and item["seq"] >= before: continue
            if len(output) >= limit or page_full: continue
            item.update(at_ms=at_ms, context=context, phase=data.get("phase", "recorded"))
            if len(item["payload"]) > 60000:
                item["payload"] = {"excerpt": item["payload"][:20000], "full_record": "完整内容在证据副本中"}
                item["payload_truncated"] = True
            else: item["payload"] = data
            size = len(canonical(item))
            if budget + size > 500000: page_full = True; continue
            budget += size; output.append(item)
        self.append("audit.timeline_viewed", {"filters": filters, "snapshot_seq": snapshot,
                    "sequences": [e["seq"] for e in output], "total": total})
        return {"events": output, "total": total, "snapshot_seq": snapshot,
                "next_before_seq": output[-1]["seq"] if output else None,
                "versions": [{"standard_id": s["id"], "batch_id": s["batch_id"], "at_ms": round(s["at"]*1000)}
                             for s in list(standards.values())[:500]],
                "actors": [r[0] for r in self.db.execute("SELECT DISTINCT actor FROM events ORDER BY actor")]}
