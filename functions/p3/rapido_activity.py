"""Resolve one confirmed stream without using current merchant dates as its identity."""
import sqlite3
from pathlib import Path

from .api import RAPIDO_BRAND
from .rapido_file import COVERAGE
from .rapido_versions import (Confirmations, InvalidStandard, check_registration, checked_payload,
                              digest, read_confirmation, stream_binding, summary)


class Activity:
    def __init__(self, directory, mode, scope, owner, approved):
        check_registration(mode, scope, owner)
        if approved not in (*COVERAGE, "UNCONFIRMED"):
            raise InvalidStandard()
        self.scope = dict(scope)
        self.approved = approved
        self.mode = mode
        self.owner = owner
        self.directory = Path(directory).resolve()
        self.path = self.directory / ("rapido-" + mode.lower() + ".sqlite3")

    def _check(self, binding):
        scope = binding.get("activity")
        coverage = binding.get("coverage")
        if (binding != stream_binding(self.mode, scope, self.owner, coverage) or
                self.approved not in ("UNCONFIRMED", coverage) or
                any(scope[k] != self.scope[k] for k in ("rule_id", "name", "kind"))):
            raise InvalidStandard()

    def _prior(self, db):
        # A changed merchant window must still resolve to the original registration.
        prior = None
        for stream, version, payload, checksum in db.execute("""
                SELECT stream, version, payload, checksum FROM standard_versions AS v
                WHERE version = (SELECT MIN(version) FROM standard_versions WHERE stream=v.stream)"""):
            binding = checked_payload(payload, checksum)["binding"]
            if version != 1 or digest(binding) != stream:
                raise InvalidStandard()
            if (binding["owner"] != self.owner or binding["mode"] != self.mode or
                    binding["brand"] != RAPIDO_BRAND or binding["shop"] != "sit-rapido-review" or
                    binding["activity"]["rule_id"] != self.scope["rule_id"]):
                continue
            self._check(binding)
            if prior is not None or read_confirmation(db, binding, 1) is None:
                raise InvalidStandard()
            prior = binding
        return prior

    def current(self):
        if not self.path.is_file():
            return None
        db = sqlite3.connect(self.path.as_uri() + "?mode=ro", uri=True)
        try:
            db.execute("BEGIN")
            binding = self._prior(db)
            return read_confirmation(db, binding) if binding else None
        finally:
            db.close()

    def _open(self, binding):
        return Confirmations(self.directory, self.mode, binding["activity"], self.owner, binding["coverage"])

    def preview(self, content):
        content = dict(content)
        chosen = content.pop("coverage", self.approved)
        if self.approved not in ("UNCONFIRMED", chosen) or chosen not in tuple(COVERAGE):
            raise InvalidStandard()
        prior = self.current()
        if prior and prior["binding"]["coverage"] != chosen:
            raise InvalidStandard()
        versions = self._open(prior["binding"] if prior else {"activity": self.scope, "coverage": chosen})
        try:
            return versions.preview(content)
        finally:
            versions.db.close()

    def _check_locked(self, db, binding):
        # Recheck all competing brand/date streams under the same write lock as the INSERT.
        prior = self._prior(db)
        if (prior and binding != prior) or (not prior and binding["activity"] != self.scope):
            raise InvalidStandard()

    def confirm(self, draft, body):
        if not isinstance(draft, dict) or not isinstance(draft.get("binding"), dict):
            raise InvalidStandard()
        self._check(draft["binding"])
        versions = self._open(draft["binding"])
        try:
            return versions.confirm(draft, body, check_binding=self._check_locked)
        finally:
            versions.db.close()

    @staticmethod
    def record(row):
        if not row:
            return None
        return {**summary(row), "rule_id": row["binding"]["activity"]["rule_id"],
                "coverage": row["binding"]["coverage"]}
