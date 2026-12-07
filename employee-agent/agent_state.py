"""Local execution journal for the Windows employee agent.

This module never grants authorization. Core remains the authority.
"""
import sqlite3
import msvcrt
import os
from contextlib import contextmanager


class Journal:
    def __init__(self, path):
        self.path = str(path)
        self._lock = open(self.path + ".lock", "a+b")
        try:
            self._lock.seek(0)
            if os.fstat(self._lock.fileno()).st_size == 0:
                self._lock.write(b"0")
                self._lock.flush()
            self._lock.seek(0)
            msvcrt.locking(self._lock.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            self._lock.close()
            raise RuntimeError("another agent instance owns this journal") from None
        with self.connect() as db:
            db.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS executions (
                    execution_id TEXT PRIMARY KEY,
                    assignment_digest TEXT NOT NULL,
                    status TEXT NOT NULL,
                    event_revision INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS outbox (
                    execution_id TEXT NOT NULL,
                    event_revision INTEGER NOT NULL,
                    status TEXT NOT NULL,
                    PRIMARY KEY(execution_id,event_revision)
                );
            """)
            # Recovery happens before the instance is returned to callers; the
            # Windows lock excludes another process using this same journal.
            db.execute("BEGIN IMMEDIATE")
            rows = db.execute("SELECT execution_id,event_revision FROM executions WHERE status='RUNNING'").fetchall()
            for execution_id, revision in rows:
                db.execute("UPDATE executions SET status='UNKNOWN',event_revision=? WHERE execution_id=?", (revision + 1, execution_id))
                db.execute("INSERT INTO outbox VALUES (?,?,?)", (execution_id, revision + 1, "UNKNOWN"))
            db.execute("COMMIT")

    def close(self):
        if not self._lock.closed:
            self._lock.seek(0)
            msvcrt.locking(self._lock.fileno(), msvcrt.LK_UNLCK, 1)
            self._lock.close()

    @contextmanager
    def connect(self):
        if self._lock.closed:
            raise RuntimeError("journal is closed")
        db = sqlite3.connect(self.path, timeout=10, isolation_level=None)
        try:
            yield db
        finally:
            db.close()

    def accept(self, execution_id, digest):
        if not execution_id or not digest:
            raise ValueError("execution identity and digest are required")
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT assignment_digest FROM executions WHERE execution_id=?", (execution_id,)).fetchone()
            if row:
                db.execute("COMMIT")
                if row[0] != digest:
                    raise ValueError("conflicting assignment for execution")
                return False
            db.execute("INSERT INTO executions VALUES (?,?,?,1)", (execution_id, digest, "WAITING_CONFIRMATION"))
            db.execute("INSERT INTO outbox VALUES (?,1,?)", (execution_id, "WAITING_CONFIRMATION"))
            db.execute("COMMIT")
            return True

    def transition(self, execution_id, expected, target):
        allowed = {("RECEIVED", "WAITING_CONFIRMATION"), ("WAITING_CONFIRMATION", "RUNNING"),
                   ("WAITING_CONFIRMATION", "CANCELLED"), ("RUNNING", "COMPLETED"),
                   ("RUNNING", "FAILED"), ("RUNNING", "UNKNOWN")}
        if (expected, target) not in allowed:
            raise ValueError("invalid transition")
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            changed = db.execute("UPDATE executions SET status=?, event_revision=event_revision+1 WHERE execution_id=? AND status=?", (target, execution_id, expected)).rowcount
            if changed != 1:
                db.execute("ROLLBACK")
                return False
            rev = db.execute("SELECT event_revision FROM executions WHERE execution_id=?", (execution_id,)).fetchone()[0]
            db.execute("INSERT INTO outbox VALUES (?,?,?)", (execution_id, rev, target))
            db.execute("COMMIT")
            return True

    def pending(self):
        with self.connect() as db:
            return db.execute("SELECT execution_id,event_revision,status FROM outbox ORDER BY execution_id,event_revision").fetchall()

    def status(self, execution_id):
        with self.connect() as db:
            row = db.execute("SELECT status FROM executions WHERE execution_id=?", (execution_id,)).fetchone()
            return row[0] if row else None

    def acknowledge(self, execution_id, revision):
        with self.connect() as db:
            db.execute("DELETE FROM outbox WHERE execution_id=? AND event_revision=?", (execution_id, revision))
