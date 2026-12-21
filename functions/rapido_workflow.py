"""Compose P3 and P4 through an immutable Core version. No default transport.

The isolated workbench supplies a single-employee Core session and a synthetic
merchant. This entry is deliberately not registered in the deployed listener.
"""
import hashlib
import json
import re
from datetime import datetime, timezone
from urllib.parse import urlencode

from p3.api import RAPIDO_BRAND, _json_bytes
from p3.rapido_merchant import build_forms, parse_fields
from p3.rapido_preview import REQUEST_FIELDS, rapido_preview
from p3.validation import PreviewError, fields
from p4.rapido_promotion import compare_promotion

SHOP = "sit-rapido-review"
REF = ("activity_id", "version", "standard_sha256")
VALIDATE = "/inno/promotion_rule.php?act=validate_goods_id&is_ajax=1"
UPDATE = "/inno/promotion_rule.php"


def check_ref(data):
    if (not isinstance(data, dict) or type(data.get("version")) is not int or not 1 <= data["version"] < 2**31
            or not isinstance(data.get("activity_id"), str) or not re.fullmatch("[0-9a-f]{32}", data["activity_id"])
            or not isinstance(data.get("standard_sha256"), str)
            or not re.fullmatch("[0-9a-f]{64}", data["standard_sha256"])):
        raise PreviewError("INVALID_REFERENCE")
    return f'/{data["activity_id"]}/{data["version"]}'


def verify_standard(data, digest):
    standard = rapido_preview(data, RAPIDO_BRAND)["standard"]
    if hashlib.sha256(_json_bytes(standard)).hexdigest() != digest:
        raise PreviewError("PREVIEW_CHANGED", status=409)
    return standard


class PromotionWorkflow:
    """Use one scoped instance per isolated Core and merchant session, with serialized requests."""

    def __init__(self, core, merchant, employee):
        self.core = core
        self.merchant = merchant
        self.employee = employee
        self.rules = {}
        self.bindings = {}
        self.receipts = set()
        self.attempts = {}
        self.history = {}

    def versions(self):
        path = ""
        items = []
        while True:
            page = self.core("GET", path)
            for row in page["items"]:
                key = check_ref(row)
                if row.get("confirmed_by") != self.employee or not row.get("confirmed_at"):
                    raise PreviewError("INVALID_VERSION", status=409)
                items.append({**row, "configuration": self.attempts.get(key, "NOT_SENT")})
            cursor = page["next_cursor"]
            if cursor is None:
                return {"items": items}
            if not re.fullmatch("[0-9]+", str(cursor)) or (path and int(cursor) >= int(path.split("=")[1])):
                raise PreviewError("INVALID_PAGE", status=502)
            path = f"?cursor={cursor}"

    def confirmed(self, ref):
        row = self.core("GET", check_ref(ref))
        if (row.get("confirmed_by") != self.employee or not row.get("confirmed_at")
                or any(row.get(k) != ref[k] for k in REF) or not isinstance(row.get("standard"), dict)):
            raise PreviewError("INVALID_VERSION", status=409)
        standard = row["standard"]
        rebuilt = verify_standard({k: standard.get(k) for k in REQUEST_FIELDS}, ref["standard_sha256"])
        if _json_bytes(rebuilt) != _json_bytes(standard):
            raise PreviewError("INVALID_VERSION", status=409)
        return row

    def detail(self, ref):
        fields(ref, "reference", REF)
        key = check_ref(ref)
        return {**self.confirmed(ref), "configuration": self.attempts.get(key, "NOT_SENT"),
                "reviews": self.history.get(key, [])}

    def observe(self, ref, standard):
        activity = ref["activity_id"]
        rule = self.rules.get(activity)
        actual, reason = {}, ""
        try:
            if not rule:
                raise PreviewError("NO_BINDING")
            reading = self.merchant.read(rule)
            if (not isinstance(reading, dict) or reading.get("shop") != SHOP or reading.get("brand") != RAPIDO_BRAND
                    or reading.get("activity_id") != activity or reading["fields"]["rule_id"] != rule):
                raise PreviewError("WRONG_RULE")
            # Retain independently readable dates when the tier or product section is incomplete.
            for raw, name in (("start_time", "starts_at"), ("end_time", "ends_at")):
                value = reading["fields"].get(raw)
                if isinstance(value, str):
                    actual[name] = value.replace(" ", "T") + "+08:00"
            actual = parse_fields(reading["fields"], ranks=reading["ranks"], products=reading["products"],
                                  complete=reading.get("complete") is True)
            if reading.get("complete") is not True:
                reason = "商品范围或活动字段未取全，请核对后重新复查。"
            elif standard["scope"] == "SELECTED":
                bound = self.bindings.get(check_ref(ref))
                catalog = self.merchant.catalog(standard["codes"])
                if (not bound or not isinstance(catalog, dict) or not isinstance(catalog.get("goods"), dict)
                        or catalog.get("brand") != RAPIDO_BRAND or catalog.get("shop") != SHOP
                        or any(catalog["goods"].get(code) != [item] for code, item in bound.items())
                        or any(code in bound and bound[code] != item for item, code in reading["products"].items())):
                    reason = "货号与商品编号的对应关系已变化或不唯一，请核对商品后再复查。"
        except (PreviewError, KeyError, TypeError, ValueError, OSError):
            reason = "未能核实店铺、活动或完整配置，请核实后重新复查。"
        result = compare_promotion(standard, actual, complete=not reason, reason=reason)
        if reason and actual.keys() <= {"starts_at", "ends_at"}:
            result["issues"] = [reason]
        return result

    def configure(self, body):
        fields(body, "promotion", (*REF, "input"))
        key = check_ref(body)
        activity = body["activity_id"]
        ref = {k: body[k] for k in REF}
        standard = verify_standard(body["input"], ref["standard_sha256"])
        if key in self.attempts:
            return self.detail(ref)
        if key in self.bindings:
            # A lost PUT response can leave a newer version in Core with no shop attempt.
            if any(r["activity_id"] == activity and r["version"] > body["version"]
                   for r in self.versions()["items"]):
                raise PreviewError("STALE_VERSION", status=409)
        if any(k.startswith("/" + activity + "/") and v == "UNKNOWN" for k, v in self.attempts.items()):
            raise PreviewError("PREVIOUS_WRITE_UNKNOWN", status=409)
        if body["version"] > 1 and activity not in self.rules:
            raise PreviewError("NO_BINDING", status=409)
        if body["version"] > 1:
            prior = self.core("GET", f'/{activity}/{body["version"] - 1}')
            if prior.get("standard_sha256") == ref["standard_sha256"]:
                raise PreviewError("UNCHANGED", status=409)
        rule = self.rules.get(activity, "0")
        info = self.merchant.catalog(standard["codes"])
        if not isinstance(info, dict) or info.get("shop") != SHOP or info.get("brand") != RAPIDO_BRAND:
            raise PreviewError("WRONG_SHOP")
        forms = build_forms(standard, ranks=info["ranks"], goods=info["goods"], rule_id=rule)
        binding = {code: ids[0] for code, ids in info["goods"].items()}
        if self.bindings.get(key, binding) != binding:
            raise PreviewError("INVALID_GOODS_MAPPING", status=409)
        valid = self.merchant.post(VALIDATE, urlencode(forms["validate"]))
        if valid != {"error": 0} or type(valid.get("error")) is not int:
            raise PreviewError("PREFLIGHT_REJECTED")
        self.bindings[key] = binding
        self.core("PUT", key, {"standard": standard, "standard_sha256": ref["standard_sha256"]})
        saved = self.confirmed(ref)
        self.attempts[key] = "UNKNOWN"
        try:
            receipt = self.merchant.post(UPDATE, urlencode(forms["update"], doseq=True), activity_id=activity)
            assigned = receipt.get("rule_id") if isinstance(receipt, dict) else None
            if (isinstance(assigned, str) and re.fullmatch("[1-9][0-9]*", assigned)
                    and (rule == assigned or (rule == "0" and assigned not in self.rules.values()))
                    and receipt.get("status") == "APPLIED" and receipt.get("activity_id") == activity
                    and receipt.get("shop") == SHOP and receipt.get("brand") == RAPIDO_BRAND):
                self.rules[activity] = assigned
                self.receipts.add(key)
                result = self.observe(ref, saved["standard"])
                self.attempts[key] = {"PASS": "VERIFIED", "FAIL": "DIFFERENT", "UNKNOWN": "UNKNOWN"}[result["outcome"]]
        except (OSError, ValueError, PreviewError):
            # An uncertain write must never become a second create.
            pass
        return {**saved, "configuration": self.attempts[key], "reviews": []}

    def review(self, ref):
        fields(ref, "reference", REF)
        key = check_ref(ref)
        row = self.confirmed(ref)
        result = self.observe(ref, row["standard"])
        if key in self.receipts and self.attempts.get(key) == "UNKNOWN" and result["outcome"] == "PASS":
            self.attempts[key] = "VERIFIED"
        record = {**ref, "checked_at": datetime.now(timezone.utc).isoformat(), **result}
        self.history.setdefault(key, []).insert(0, record)
        return self.detail(ref)
