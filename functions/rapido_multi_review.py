"""Local, operator-scoped P3 streams and fresh P4 results over the private worker pipe."""
import base64
import getpass
from datetime import datetime, timezone
from pathlib import Path

from p3.rapido_activity import Activity
from p3.rapido_file import read_standard_file
from p3.rapido_versions import InvalidStandard, StandardChanged, digest
from p4.rapido_brand import brand_counts
from p4.rapido_readonly import _read, inspect_capture
from p4.rapido_selection import compare_live_selection
from p4.tools.rapido.promotion.inspect_promotion import _REGISTER

_ACTIVITY_LIMIT = 500


def require(value):
    if not value:
        raise InvalidStandard()


def approved_coverage(scope):
    # Only the exact shop activity identity carries prior brand approval
    # across a merchant schedule change. Legacy snapshots keep all five fields.
    identity = digest({k: scope[k] for k in ("rule_id", "name", "kind")})
    return _REGISTER.get("identity:" + identity, _REGISTER.get(digest(scope), "UNCONFIRMED"))


class MultiReview:
    def __init__(self, directory, seed):
        self.mode = seed["mode"]
        require(self.mode in ("SAMPLE", "LOCAL") and set(seed) == {"mode", "activities"})
        require(isinstance(seed["activities"], list) and 0 < len(seed["activities"]) <= _ACTIVITY_LIMIT)
        self.activities = {}
        owner = digest(getpass.getuser())
        for scope in seed["activities"]:
            approved = approved_coverage(scope)
            activity = Activity(Path(directory).resolve(), self.mode, scope, owner, approved)
            require(scope["rule_id"] not in self.activities)
            self.activities[scope["rule_id"]] = activity
        self.pending = {}
        self.periods = {}
        self.inflight = None

    def request(self, action, body, session, activity=None, run=None):
        require(isinstance(session, str) and session)
        if action in ("activities", "reviewActivities") and body == {}:
            result = []
            for rule, item in self.activities.items():
                row = item.current()
                coverage = row["binding"]["coverage"] if row else item.approved
                result.append({**item.scope, **self.periods.get(rule, {}), "coverage": coverage})
            return {"mode": self.mode, "activities": result}
        require(activity in self.activities)
        item = self.activities[activity]
        key = (session, activity)
        if action == "current" and body == {}:
            record = item.record(item.current())
        elif action == "preview":
            self.pending.pop(key, None)
            require(len(self.pending) < _ACTIVITY_LIMIT)
            content = read_standard_file(base64.b64decode(body, validate=True), item.scope,
                                         sample=self.mode == "SAMPLE", coverage=item.approved)
            draft = item.preview(content)
            self.pending[key] = draft
            record = {**item.record(draft), "state": "PREVIEW", "confirmed_at": None}
        elif action == "confirm":
            draft = self.pending.get(key)
            require(draft and body == {k: draft[k] for k in ("version", "standard_sha256")}
                    and type(body["version"]) is int)
            del self.pending[key]
            record = item.record(item.confirm(draft, body))
        elif action == "prepare" and body == {} and run:
            self.inflight = (session, activity, run, item.record(item.current()))
            return {"mode": self.mode}
        elif action == "review":
            pending = self.inflight
            require(pending and pending[:3] == (session, activity, run))
            self.inflight = None
            row = item.current()
            if pending[3] != item.record(row):
                raise StandardChanged()
            report = self._review(item, row, body)
            if pending[3] != item.record(item.current()):
                raise StandardChanged()
            # The display period may move. Keep the original registration bound to its standard.
            self.periods[activity] = {k: report[k] for k in ("starts_at", "ends_at")}
            return report
        else:
            raise InvalidStandard()
        return {"mode": self.mode, "record": record}

    def _review(self, item, row, body):
        return review_capture(self.mode, item.scope, item.approved, row, body)


def review_capture(mode, target, approved, row, body):
    require(set(body) == {"scope", "packet", "listing", "evidence"})
    scope, packet, listing = body["scope"], body["packet"], body["listing"]
    require(all(scope[k] == target[k] for k in ("rule_id", "name", "kind")))
    require(all(type(listing[k]) is int and listing[k] > 0 for k in ("total", "pages")))
    facts = inspect_capture(scope, packet, allow_partial=True)
    brand = brand_counts(packet["selection"], body["evidence"]) if facts["selected_count"] else None
    stamp = datetime.now(timezone.utc).isoformat(timespec="microseconds")
    coverage = row["binding"]["coverage"] if row else approved
    comparison = None
    if row:
        actual, *_ = _read(scope, packet, selection_errors=[])
        comparison = compare_live_selection(row["content"], actual, stamp, coverage=coverage, brand_evidence=brand)
        comparison["record"] = Activity.record(row)
    summary = {k: brand[k] for k in ("rapido", "beanpole", "sport", "unknown", "verified")} if brand else None
    return {**facts, "mode": mode, "coverage": coverage, "comparison": comparison,
            "captured_at": stamp, "brand_evidence": summary,
            "source": "MERCHANT_READ_ONLY" if mode in ("LOCAL", "PLATFORM") else "SAMPLE_READ_ONLY"}
