"""A local, single-operator stdio worker. Raw merchant observations never leave this process on stdout."""
import base64
import getpass
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from p3.rapido_file import StandardFileError, read_standard_file
from p3.rapido_versions import Confirmations, InvalidStandard, StandardChanged, digest, summary
from p4.rapido_readonly import _read, inspect_capture
from p4.rapido_selection import compare_selection
from p4.tools.rapido.promotion.inspect_promotion import _REGISTER, review, unique


def require(ok):
    if not ok:
        raise InvalidStandard()


def _observation(seed):
    scope = seed["scope"]
    require(_REGISTER.get(digest(scope)) == "RAPIDO_BEANPOLE")
    packet = seed["packet"]
    if seed["mode"] == "SAMPLE":
        require(set(seed) == {"scope", "mode", "packet"})
        report = {**inspect_capture(scope, packet, allow_partial=True), "source": "SAMPLE_READ_ONLY", "coverage": "RAPIDO_BEANPOLE",
                  "captured_at": datetime.now(timezone.utc).isoformat()}
    else:
        require(seed["mode"] == "LOCAL" and set(seed) == {"scope", "mode", "packet", "observation"})
        received = seed["observation"]
        current = review({"scope": scope, "packet": packet}, allow_partial=True)
        steps = [("GET", "edit")]
        if packet["selection"] is not None:
            steps.append(("POST", "goods_query"))
        steps.append(("GET", "edit"))
        require(received["requests"] == [dict(method=m, action=a, status=200) for m, a in steps])
        report = received["report"]
        stamp = datetime.fromisoformat(report["captured_at"].replace("Z", "+00:00"))
        require(abs((datetime.now(timezone.utc) - stamp).total_seconds()) < 120)
        require(current["digests"] == received["digests"] and
                {**current["report"], "captured_at": report["captured_at"]} == report)
    actual, *_ = _read(scope, packet, selection_errors=[])
    return report, actual


class Review:
    def __init__(self, directory, seed):
        self.mode = seed["mode"]
        self.scope = seed["scope"]
        self.report, self.actual = _observation(seed)
        self.versions = Confirmations(directory, self.mode, self.scope, digest(getpass.getuser()))
        self.pending = self.session = None

    def request(self, action, body, session):
        if action == "preview":
            self.pending = self.session = None
            content = read_standard_file(base64.b64decode(body, validate=True), self.scope, sample=self.mode == "SAMPLE")
            row = self.versions.preview(content)
            self.pending, self.session = row, session
            # Re-selecting the current file still previews it. A repeated confirmation is idempotent.
            return {"mode": self.mode, "record": {**summary(row), "state": "PREVIEW", "confirmed_at": None}}
        elif action == "confirm":
            row = self.versions.confirm(self.pending if session == self.session else None, body)
            self.pending = self.session = None
        elif action in ("current", "review") and body == {}:
            row = self.versions.current()
            if action == "review":
                comparison = None
                if row:
                    details = compare_selection(row["content"], self.actual, self.report["captured_at"])
                    comparison = {"record": summary(row), **details}
                return {**self.report, "mode": self.mode, "comparison": comparison}
        else:
            raise InvalidStandard()
        return {"mode": self.mode, "record": summary(row) if row else None}


def respond(status, data):
    print(json.dumps({"status": status, "data": data}, ensure_ascii=False, separators=(",", ":")), flush=True)


def main():
    try:
        seed = json.loads(sys.stdin.readline(), object_pairs_hook=unique)
        if "activities" in seed:
            from rapido_multi_review import MultiReview
            service = MultiReview(sys.argv[1], seed)
        else:
            service = Review(sys.argv[1], seed)
    except Exception:
        respond(503, {"error": {"code": "OBSERVATION_UNAVAILABLE"}})
        return
    respond(200, {"mode": service.mode})
    for line in sys.stdin:
        try:
            payload = json.loads(line, object_pairs_hook=unique)
            data = service.request(**payload)
            respond(200, data)
        except StandardFileError as exc:
            respond(422, {"error": {"code": "INVALID_FILE", "message": str(exc)}})
        except StandardChanged:
            respond(409, {"error": {"code": "STANDARD_CHANGED"}})
        except InvalidStandard:
            respond(409, {"error": {"code": "STANDARD_CONFLICT"}})
        except Exception:
            respond(503, {"error": {"code": "STANDARD_UNAVAILABLE"}})


if __name__ == "__main__":
    main()
