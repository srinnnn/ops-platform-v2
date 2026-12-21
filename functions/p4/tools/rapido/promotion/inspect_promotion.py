"""Private input pipe for an operator-initiated read. Never opens a merchant session."""
import hashlib
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[4]))

from p4.rapido_readonly import CaptureError, inspect_capture


# The owner's shared-brand approval is specific to a single SOP activity.
# Fingerprint covers its ID, name, type and both timestamps, never item titles.
_REGISTER = json.loads(Path(__file__).with_name("activities.json").read_text(encoding="utf8"))


def unique(items):
    obj = dict(items)
    if len(obj) != len(items):
        raise ValueError()
    return obj


def review(data, *, allow_partial=False):
    if data.keys() != {"scope", "packet"}:
        raise ValueError()
    scope, packet = data["scope"], data["packet"]
    target = json.dumps(scope, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
    coverage = _REGISTER.get(hashlib.sha256(target).hexdigest())
    if coverage not in ("RAPIDO_BEANPOLE", "UNCONFIRMED"):
        raise CaptureError("未登记的活动，停止复查。")
    facts = inspect_capture(scope, packet, allow_partial=allow_partial)
    stamp = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    report = {**facts, "source": "MERCHANT_READ_ONLY", "captured_at": stamp, "coverage": coverage}
    fingerprints = {name: hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True,
                    separators=(",", ":")).encode()).hexdigest() for name, value in packet.items()}
    return {"report": report, "digests": fingerprints}


if __name__ == "__main__":
    try:
        result = review(json.load(sys.stdin, object_pairs_hook=unique), allow_partial=sys.argv[1:] == ["--workstation"])
    except CaptureError as exc:
        result = {"error": str(exc)}
    except (AttributeError, KeyError, TypeError, ValueError, RecursionError):
        result = {"error": "商家响应无法核实，未生成核对结果。"}
    print(json.dumps(result, ensure_ascii=True))
