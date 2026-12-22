"""Local operator confirmations only. No merchant adapter, task dispatch or Core test identity."""

import hashlib
import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

from .api import RAPIDO_BRAND, _json_bytes
from .rapido_file import COVERAGE, valid_registration
from .rapido_preview import REQUEST_FIELDS, rapido_preview


class InvalidStandard(ValueError):
    """A corrupt confirmation or an outdated preview must not become the basis of a review."""


class StandardChanged(InvalidStandard):
    """The confirmed version changed during a fresh read."""


def digest(obj):
    return hashlib.sha256(_json_bytes(obj)).hexdigest()


def _require(condition):
    if not condition:
        raise InvalidStandard()


def check_registration(mode, scope, owner):
    _require(mode in ("LOCAL", "SAMPLE") and isinstance(owner, str) and owner and owner.strip() == owner)
    _require(valid_registration(scope))


def stream_binding(mode, scope, owner, coverage):
    check_registration(mode, scope, owner)
    _require(isinstance(coverage, str) and coverage in COVERAGE)
    # Preserve the original dual-brand binding byte for byte for existing confirmations.
    return dict(mode=mode, owner=owner, activity=dict(scope), brand=RAPIDO_BRAND,
                shop="sit-rapido-review", coverage=coverage)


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


def checked_payload(payload, checksum):
    _require(isinstance(payload, bytes) and hashlib.sha256(payload).hexdigest() == checksum)
    try:
        row = json.loads(payload)
    except ValueError:
        raise InvalidStandard() from None
    _require(isinstance(row, dict) and isinstance(row.get("binding"), dict))
    return row


def read_confirmation(db, binding, version=None):
    if version is None:
        item = db.execute(
            "SELECT version,payload,checksum FROM standard_versions WHERE stream=? ORDER BY version DESC LIMIT 1",
            (digest(binding),)).fetchone()
    else:
        item = db.execute(
            "SELECT version,payload,checksum FROM standard_versions WHERE stream=? AND version=?",
            (digest(binding), version)).fetchone()
    if not item:
        return None
    number, payload, checksum = item
    row = checked_payload(payload, checksum)
    _require(_json_bytes(row) == payload)
    _require(row["state"] == "CONFIRMED" and row["binding"] == binding and
             type(row["version"]) is int and row["version"] == number and number > 0 and
             row["standard_sha256"] == digest({"binding": binding, "content": row["content"]}))
    _require(datetime.fromisoformat(row["confirmed_at"]).tzinfo is not None)
    _validate(row["content"], binding["activity"])
    return row


class Confirmations:
    """Append only in the local application. Each stream is bound to one owner and activity."""

    def __init__(self, directory, mode, scope, owner, coverage="RAPIDO_BEANPOLE"):
        self.binding = stream_binding(mode, scope, owner, coverage)
        self.scope = self.binding["activity"]
        self.stream = digest(self.binding)
        self.db = sqlite3.connect(Path(directory) / ("rapido-" + mode.lower() + ".sqlite3"), timeout=3)
        self.db.execute("""CREATE TABLE IF NOT EXISTS standard_versions (
            stream TEXT NOT NULL, version INTEGER NOT NULL, payload BLOB NOT NULL, checksum TEXT NOT NULL,
            PRIMARY KEY (stream, version))""")

    def _content_hash(self, content):
        return digest({"binding": self.binding, "content": content})

    def current(self):
        return read_confirmation(self.db, self.binding)

    def read(self, version):
        """Read one historical confirmation from this stream without changing the active version."""
        _require(type(version) is int and 0 < version < 2**63)
        return read_confirmation(self.db, self.binding, version)

    def preview(self, content):
        _validate(content, self.scope)
        prior = self.current()
        sha = self._content_hash(content)
        if prior and sha == prior["standard_sha256"]:
            return prior
        return dict(state="PREVIEW", version=prior["version"] + 1 if prior else 1,
                    standard_sha256=sha, confirmed_at=None, content=content,
                    binding=dict(self.binding, activity=self.scope.copy()))

    def confirm(self, pending, reference, *, check_binding=None):
        _require(isinstance(reference, dict) and set(reference) == {"version", "standard_sha256"}
                 and type(reference["version"]) is int and reference["version"] > 0)
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            if check_binding is not None:
                check_binding(self.db, self.binding)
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
