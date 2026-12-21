"""Single-employee integration fixture. Never connect a merchant account here."""
import copy
import json
import os
import subprocess
import sys
from pathlib import Path
from urllib.parse import parse_qs

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from p3.api import RAPIDO_BRAND, _json_object, _invalid_constant
from p3.validation import PreviewError
from rapido_workflow import PromotionWorkflow, SHOP


class TestMerchant:
    __test__ = False

    def __init__(self):
        codes = ["0012", "A010", "AB123", "B009"] + [f"S{i:05}" for i in range(1, 12001)]
        self.codes = {str(i): code for i, code in enumerate(codes, 1)}
        self.products = {v: [k] for k, v in self.codes.items()}
        self.ranks = ["11", "12", "13"]
        self.rows = {}
        self.calls = []
        self.preflight = None

    def catalog(self, codes):
        return {"brand": RAPIDO_BRAND, "shop": SHOP, "ranks": self.ranks,
                "goods": {code: self.products.get(code, []) for code in codes}}

    def post(self, path, encoded, *, activity_id=None):
        self.calls.append(("POST", path))
        raw = parse_qs(encoded, keep_blank_values=True, strict_parsing=True, errors="strict")
        if any(len(values) != 1 for k, values in raw.items() if k != "user_rank[]"):
            return {"error": 1}
        data = {k: values if k == "user_rank[]" else values[0] for k, values in raw.items()}
        if path == "/inno/promotion_rule.php?act=validate_goods_id&is_ajax=1":
            self.preflight = data
            return {"error": 0}
        if path != "/inno/promotion_rule.php" or data.get("act") != "update":
            raise ValueError("invalid merchant operation")
        check, self.preflight = self.preflight, None
        rule = data["rule_id"]
        if not check or check["goods_ids_str"] != data["goods_ids"] or any(
            data[k] != check[k] for k in ("rule_id", "start_time", "end_time", "is_all_goods")
        ):
            raise ValueError("preflight mismatch")
        if rule == "0":
            rule = str(len(self.rows) + 1)
        elif self.rows.get(rule, {}).get("activity_id") != activity_id:
            raise ValueError("wrong activity")
        data["rule_id"] = rule
        self.rows[rule] = {"brand": RAPIDO_BRAND, "shop": SHOP, "activity_id": activity_id, "fields": data}
        return {"status": "APPLIED", "rule_id": rule, "shop": SHOP, "brand": RAPIDO_BRAND, "activity_id": activity_id}

    def read(self, rule):
        self.calls.append(("GET", "/inno/promotion_rule.php?act=edit&rule_id=" + rule))
        row = copy.deepcopy(self.rows[rule])
        ids = json.loads(row["fields"]["goods_ids"] or "{}")
        products = {item: self.codes[item] for item in ids if item in self.codes}
        return {**row, "ranks": self.ranks.copy(), "products": products, "complete": len(products) == len(ids)}


def core_request(process, method, path, body=None):
    msg = {"method": method, "path": path, "body": body}
    process.stdin.write(json.dumps(msg) + "\n")
    process.stdin.flush()
    for line in process.stdout:
        if line.startswith("{"):
            reply = json.loads(line)
            if reply["status"] != 200:
                raise PreviewError("CORE_REFUSED", status=reply["status"])
            return reply["body"]
    raise ConnectionError("Core stopped")


def handle(workflow, message):
    try:
        req = json.loads(message, object_pairs_hook=_json_object, parse_constant=_invalid_constant)
        action = req["action"]
        if action == "list":
            data = workflow.versions()
        elif action == "detail":
            data = workflow.detail(req["body"])
        elif action == "confirm":
            data = workflow.configure(req["body"])
        elif action == "review":
            data = workflow.review(req["body"])
        else:
            raise PreviewError("INVALID_ACTION", status=404)
        return {"status": 200, "body": {"simulation": True, **data}}
    except PreviewError as exc:
        return {"status": exc.status, "body": {"error": {"code": exc.code, "field": exc.field}}}
    except (ValueError, RecursionError, KeyError, TypeError):
        return {"status": 422, "body": {"error": {"code": "INVALID_INPUT"}}}
    except OSError:
        return {"status": 503, "body": {"error": {"code": "UNAVAILABLE"}}}


def main():
    with subprocess.Popen([os.environ["WORKSTATION_RAPIDO_CORE_FIXTURE"],
                           "-test.run=^TestRapidoPromotionLocalBridge$", "-test.timeout=0"],
                          cwd=Path(__file__).resolve().parents[2] / "backend/internal/core",
                          env={**os.environ, "RAPIDO_BRIDGE_TEST": "1"}, text=True, encoding="utf-8",
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as core:
        def call(*args):
            return core_request(core, *args)

        workflow = PromotionWorkflow(call, TestMerchant(), "user")
        for line in sys.stdin:
            print(json.dumps(handle(workflow, line), ensure_ascii=True), flush=True)


if __name__ == "__main__":
    main()
