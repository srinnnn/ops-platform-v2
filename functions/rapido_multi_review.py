"""Local, operator-scoped P3 streams and fresh P4 results over the private worker pipe."""
import base64
import getpass
from datetime import datetime, timezone
from pathlib import Path

from p3.rapido_activity import Activity
from p3.rapido_file import read_standard_file
from p3.rapido_versions import InvalidStandard, digest
from p4.rapido_brand import brand_counts
from p4.rapido_readonly import _read, inspect_capture
from p4.rapido_selection import compare_live_selection
from p4.tools.rapido.promotion.inspect_promotion import _REGISTER


def require(value):
    if not value:
        raise InvalidStandard()


class MultiReview:
    def __init__(self, directory, seed):
        self.mode = seed["mode"]
        require(self.mode in ("SAMPLE", "LOCAL") and set(seed) == {"mode", "activities"})
        require(isinstance(seed["activities"], list) and 0 < len(seed["activities"]) <= 500)
        self.activities = {}
        owner = digest(getpass.getuser())
        for scope in seed["activities"]:
            # Only the exact shop activity identity carries prior brand approval
            # across a merchant schedule change. Legacy snapshots keep all five fields.
            identity = digest({k: scope[k] for k in ("rule_id", "name", "kind")})
            approved = _REGISTER.get("identity:" + identity, _REGISTER.get(digest(scope), "UNCONFIRMED"))
            activity = Activity(Path(directory).resolve(), self.mode, scope, owner, approved)
            require(scope["rule_id"] not in self.activities)
            self.activities[scope["rule_id"]] = activity
        self.pending = None
        self.inflight = None

    def request(self, action, body, session, activity=None, run=None):
        require(isinstance(session, str) and session)
        if action in ("activities", "reviewActivities") and body == {}:
            result = []
            for item in self.activities.values():
                row = item.current()
                coverage = row["binding"]["coverage"] if row else item.approved
                result.append({**item.scope, "coverage": coverage})
            return {"mode": self.mode, "activities": result}
        require(activity in self.activities)
        item = self.activities[activity]
        if action == "current" and body == {}:
            record = item.record(item.current())
        elif action == "preview":
            self.pending = None
            content = read_standard_file(base64.b64decode(body, validate=True), item.scope,
                                         sample=self.mode == "SAMPLE", coverage=item.approved)
            draft = item.preview(content)
            self.pending = (session, activity, draft)
            record = {**item.record(draft), "state": "PREVIEW", "confirmed_at": None}
        elif action == "confirm":
            draft = self.pending
            require(draft and draft[:2] == (session, activity))
            self.pending = None
            record = item.record(item.confirm(draft[2], body))
        elif action == "prepare" and body == {} and run:
            self.inflight = (session, activity, run, item.record(item.current()))
            return {"mode": self.mode}
        elif action == "review":
            pending = self.inflight
            require(pending and pending[:3] == (session, activity, run))
            self.inflight = None
            row = item.current()
            require(pending[3] == item.record(row))
            report = self._review(item, row, body)
            require(pending[3] == item.record(item.current()))
            return report
        else:
            raise InvalidStandard()
        return {"mode": self.mode, "record": record}

    def _review(self, item, row, body):
        require(set(body) == {"scope", "packet", "listing", "evidence"})
        scope, packet, listing = body["scope"], body["packet"], body["listing"]
        require(all(scope[k] == item.scope[k] for k in ("rule_id", "name", "kind")))
        require(all(type(listing[k]) is int and listing[k] > 0 for k in ("total", "pages")))
        facts = inspect_capture(scope, packet, allow_partial=True)
        brand = brand_counts(packet["selection"], body["evidence"]) if facts["selected_count"] else None
        stamp = datetime.now(timezone.utc).isoformat(timespec="microseconds")
        coverage = row["binding"]["coverage"] if row else item.approved
        comparison = None
        if row:
            actual, *_ = _read(scope, packet, selection_errors=[])
            comparison = compare_live_selection(row["content"], actual, stamp, coverage=coverage, brand_evidence=brand)
            comparison["record"] = item.record(row)
        return {**facts, "mode": self.mode, "coverage": coverage, "comparison": comparison,
                "captured_at": stamp, "brand_evidence": brand,
                "source": "MERCHANT_READ_ONLY" if self.mode == "LOCAL" else "SAMPLE_READ_ONLY"}
