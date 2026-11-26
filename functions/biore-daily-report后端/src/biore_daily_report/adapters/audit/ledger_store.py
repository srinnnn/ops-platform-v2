"""One transactional ledger; legacy JSON files are compatibility exports only."""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any


class LedgerStore:
    def __init__(self, root: Path) -> None:
        self.path = root / "ledger.sqlite3"
        root.mkdir(parents=True, exist_ok=True)
        with self.connection() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS documents(
                    scope TEXT NOT NULL, key TEXT NOT NULL, payload TEXT NOT NULL,
                    updated_at TEXT NOT NULL, PRIMARY KEY(scope,key));
                CREATE TABLE IF NOT EXISTS run_submissions(
                    owner_id TEXT NOT NULL, request_key TEXT NOT NULL, job_id TEXT NOT NULL,
                    fingerprint TEXT NOT NULL, PRIMARY KEY(owner_id,request_key));
                CREATE TABLE IF NOT EXISTS daily_facts(
                    day TEXT NOT NULL, entity TEXT NOT NULL, metric TEXT NOT NULL,
                    value TEXT, version TEXT NOT NULL, provenance TEXT NOT NULL,
                    status TEXT NOT NULL, PRIMARY KEY(day,entity,metric));
                CREATE TABLE IF NOT EXISTS daily_versions(
                    day TEXT NOT NULL, version TEXT NOT NULL, payload TEXT NOT NULL,
                    PRIMARY KEY(day,version));
                PRAGMA user_version=1;
            """)

    @contextmanager
    def connection(self) -> Iterator[sqlite3.Connection]:
        db = sqlite3.connect(self.path, timeout=30)
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA synchronous=FULL")
        try:
            with db:
                yield db
        finally:
            db.close()

    def load(self, scope: str, key: str, legacy: Path | None = None) -> dict[str, Any] | None:
        with self.connection() as db:
            row = db.execute(
                "SELECT payload FROM documents WHERE scope=? AND key=?", (scope, key)
            ).fetchone()
        if row:
            return dict(json.loads(row[0]))
        if legacy is not None and legacy.is_file():
            value = dict(json.loads(legacy.read_text("utf-8")))
            self.save(scope, key, value)
            return value
        return None

    def all(self, scope: str) -> dict[str, dict[str, Any]]:
        with self.connection() as db:
            return {
                key: json.loads(value)
                for key, value in db.execute(
                    "SELECT key,payload FROM documents WHERE scope=?", (scope,)
                )
            }

    def save(
        self,
        scope: str,
        key: str,
        value: dict[str, Any],
        *,
        mirror: Callable[[], None] | None = None,
    ) -> None:
        payload = json.dumps(value, ensure_ascii=False, allow_nan=False)
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            previous = db.execute(
                "SELECT payload FROM documents WHERE scope=? AND key=?", (scope, key)
            ).fetchone()
            # Mirror failure must not commit a new authoritative pointer. If a process
            # dies after the mirror, the old database pointer still wins on restart.
            if mirror:
                mirror()
            db.execute(
                "INSERT OR REPLACE INTO documents VALUES(?,?,?,?)",
                (scope, key, payload, datetime.now(UTC).isoformat()),
            )
            if scope == "shared":
                old_days = json.loads(previous[0]).get("days", {}) if previous else {}
                for removed in old_days.keys() - value.get("days", {}).keys():
                    db.execute("DELETE FROM daily_facts WHERE day=?", (removed,))
                for day, record in value.get("days", {}).items():
                    if old_days.get(day) == record:
                        continue
                    db.execute("DELETE FROM daily_facts WHERE day=?", (day,))
                    version = str(record.get("version", "imported"))
                    db.execute(
                        "INSERT OR REPLACE INTO daily_versions VALUES(?,?,?)",
                        (day, version, json.dumps(record, ensure_ascii=False)),
                    )
                    snapshot = record.get("snapshot", {})
                    for barcode, quantity in snapshot.get("__sku_day__", []):
                        self._fact(db, day, f"sku:{barcode}", "quantity", quantity, record)
                    for sheet, fields in record.get("semantic", {}).items():
                        for field, number in fields.items():
                            self._fact(db, day, sheet, field, number, record)

    @staticmethod
    def _fact(
        db: sqlite3.Connection,
        day: str,
        entity: str,
        metric: str,
        value: Any,
        record: dict[str, Any],
    ) -> None:
        db.execute(
            "INSERT OR REPLACE INTO daily_facts VALUES(?,?,?,?,?,?,?)",
            (
                day,
                entity,
                metric,
                json.dumps(value, ensure_ascii=False),
                str(record.get("version", "imported")),
                record.get("provenance", "uploaded_report"),
                record.get("status", "current"),
            ),
        )

    def backup(self, target: Path) -> None:
        target.parent.mkdir(parents=True, exist_ok=True)
        with self.connection() as source, sqlite3.connect(target) as destination:
            source.backup(destination)
