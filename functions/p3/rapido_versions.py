"""Local operator confirmations only. No merchant adapter, task dispatch or Core test identity."""

import hashlib
import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

from .api import RAPIDO_BRAND, _json_bytes
from .rapido_preview import REQUEST_FIELDS, rapido_preview


class InvalidStandard(ValueError):
    """A corrupt confirmation or an outdated preview must not become the basis of a review."""


def digest(obj):
    return hashlib.sha256(_json_bytes(obj)).hexdigest()


def _require(condition):
    if not condition:
        raise InvalidStandard()


def _validate(content, scope):
    _require(set(content) == {"standard", "exclusion", "excluded_codes"})
    standard = content["standard"]
    rebuilt = rapido_preview({k: standard[k] for k in REQUEST_FIELDS}, RAPIDO_BRAND)["standard"]
    _require(_json_bytes(standard) == _json_bytes(rebuilt))
    _require(standard["name"] == scope["name"] and standard["kind"] == scope["kind"])
    excluded = content["excluded_codes"]
    state = content["exclusion"]
    _require(state in ("UNKNOWN", "NONE", "LIST") and isinstance(excluded, list))
    _require((state == "LIST") == bool(excluded) and not set(excluded).intersection(standard["codes"]))
    if excluded:
        check = {k: standard[k] for k in REQUEST_FIELDS}
        check.update(scope="SELECTED", codes=excluded)
        _require(rapido_preview(check, RAPIDO_BRAND)["standard"]["codes"] == excluded)


def summary(row):
    data = row["content"]
    standard = data["standard"]
    return {
        **{k: row[k] for k in ("state", "version", "standard_sha256", "confirmed_at")},
        **{k: standard[k] for k in ("name", "kind", "starts_at", "ends_at", "tiers", "scope")},
        "code_count": len(standard["codes"]), "exclusion": data["exclusion"],
        "excluded_count": len(data["excluded_codes"]),
    }


class Confirmations:
    """Append only in the local application. Each stream is bound to one owner and activity."""

    def __init__(self, directory, mode, scope, owner):
        _require(mode in ("LOCAL", "SAMPLE") and bool(owner))
        self.scope = dict(scope)
        self.binding = dict(mode=mode, owner=owner, activity=self.scope, brand=RAPIDO_BRAND,
                            shop="sit-rapido-review", coverage="RAPIDO_BEANPOLE")
        self.stream = digest(self.binding)
        self.db = sqlite3.connect(Path(directory) / ("rapido-" + mode.lower() + ".sqlite3"), timeout=3)
        self.db.execute("""CREATE TABLE IF NOT EXISTS standard_versions (
            stream TEXT NOT NULL, version INTEGER NOT NULL, payload BLOB NOT NULL, checksum TEXT NOT NULL,
            PRIMARY KEY (stream, version))""")

    def _content_hash(self, content):
        return digest({"binding": self.binding, "content": content})

    def current(self):
        cursor = self.db.execute(
            "SELECT version,payload,checksum FROM standard_versions WHERE stream=? ORDER BY version DESC LIMIT 1",
            (self.stream,))
        item = cursor.fetchone()
        if not item:
            return None
        number, payload, checksum = item
        row = json.loads(payload)
        _require(_json_bytes(row) == payload and digest(row) == checksum)
        _require(row["state"] == "CONFIRMED" and row["binding"] == self.binding and
                 type(row["version"]) is int and row["version"] == number and number > 0 and
                 row["standard_sha256"] == self._content_hash(row["content"]))
        _require(datetime.fromisoformat(row["confirmed_at"]).tzinfo is not None)
        _validate(row["content"], self.scope)
        return row

    def preview(self, content):
        _validate(content, self.scope)
        prior = self.current()
        sha = self._content_hash(content)
        if prior and sha == prior["standard_sha256"]:
            return prior
        return dict(state="PREVIEW", version=prior["version"] + 1 if prior else 1,
                    standard_sha256=sha, confirmed_at=None, content=content, binding=self.binding)

    def confirm(self, pending, reference):
        _require(isinstance(reference, dict) and set(reference) == {"version", "standard_sha256"}
                 and type(reference["version"]) is int and reference["version"] > 0)
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            prior = self.current()
            if prior and all(prior[k] == v for k, v in reference.items()):
                return prior
            _require(pending is not None and pending["state"] == "PREVIEW" and
                     pending["binding"] == self.binding and all(pending[k] == v for k, v in reference.items()))
            _require(pending["version"] == (prior["version"] + 1 if prior else 1))
            content = pending["content"]
            _validate(content, self.scope)
            _require(pending["standard_sha256"] == self._content_hash(content))
            row = {**pending, "state": "CONFIRMED", "confirmed_at": datetime.now(timezone.utc).isoformat()}
            self.db.execute("INSERT INTO standard_versions VALUES (?,?,?,?)",
                            (self.stream, row["version"], _json_bytes(row), digest(row)))
            result = self.current()
            _require(result == row)
        return result
