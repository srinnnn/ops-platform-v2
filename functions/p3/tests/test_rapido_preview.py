import json
import unittest
from hashlib import sha256
from urllib.parse import parse_qs, urlsplit

from p3.api import ANF_BRAND, BAPE_BRAND, HCO_BRAND, MAX_REQUEST_BYTES, create_application
from p3.auth import CoreEmployeeAuthorizer
from p3.tests.test_previews import CoreReply, PORTAL, invoke


BRAND = "842552234f8c9496f6c55ba2359ae221"
APP = "p3-rapido-promotion"
PATH = f"/api/p3/v1/brands/{BRAND}/rapido-promotion-previews"


def promotion(**changes):
    return {
        "name": "跨年促销", "starts_at": "2026-12-31T22:01:30+08:00", "ends_at": "2027-01-01T00:00:01+08:00",
        "kind": "AMOUNT_OFF", "tiers": [{"threshold": "9.1", "value": "0.01"}, {"threshold": "100", "value": "10"}],
        "scope": "SELECTED", "codes": [" xyZ ", "0010", "XyZ", "0009"], **changes,
    }


def digest(body):
    return sha256(json.dumps(body, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


class RapidoPreviewTests(unittest.TestCase):
    def setUp(self):
        self.app = create_application(lambda _, brand, app: (brand, app) == (BRAND, APP))

    def preview(self, **changes):
        status, result, headers = invoke(self.app, PATH, promotion(**changes))
        self.assertEqual(status, 200, result)
        self.assertEqual(headers["Cache-Control"], "no-store")
        return result

    def invalid(self, body, field, code):
        status, result, headers = invoke(self.app, PATH, body)
        self.assertEqual(status, 422, result)
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertEqual(result, {"error": {"code": code, "field": field}})

    def test_fixed_read_only_scope_and_canonical_digests(self):
        standard = promotion(
            schema="rapido-promotion-v1", state="DRAFT", brand_id=BRAND, shop_id="sit-rapido-review",
            tiers=[{"threshold": "9.10", "value": "0.01"}, {"threshold": "100.00", "value": "10.00"}],
            codes=["0009", "0010", "XyZ", "xyZ"], enabled=True, period="DAILY", time_limit=False,
            members="ALL", allow_coupon=True, allow_points=False, allow_cash_coupon=False,
            restore_market_price=False, allow_red_packet=False, allow_balance=False,
        )
        expected = {
            "brand_id": BRAND, "application_id": APP, "source": "SUPPLIED_SNAPSHOT", "writes_performed": 0,
            "status": "PREVIEW_READY", "issues": [], "summary": {"tier_count": 2, "code_count": 4},
            "standard": standard, "standard_sha256": digest(standard),
        }
        expected["preview_sha256"] = digest(expected)
        self.assertEqual(self.preview(), expected)
        self.assertEqual(self.preview(tiers=standard["tiers"], codes=standard["codes"][::-1]), expected)
        for change in ({"name": "新档期"}, {"ends_at": "2027-01-01T00:00:02+08:00"}, {"codes": ["0010"]},
                       {"tiers": [{"threshold": "12001", "value": "12001"}]}, {"scope": "ALL", "codes": []}):
            with self.subTest(change=change):
                result = self.preview(**change)
                for key in ("standard_sha256", "preview_sha256"):
                    self.assertNotEqual(result[key], expected[key])

    def test_all_products_discount_and_numeric_order(self):
        tiers = [{"threshold": "2", "value": "10.0"}, {"threshold": "10", "value": "8.50"},
                 {"threshold": "12500", "value": "0.125"}]
        result = self.preview(kind="QUANTITY_DISCOUNT", tiers=tiers, scope="ALL", codes=[])
        self.assertEqual(result["summary"], {"tier_count": 3, "code_count": 0})
        self.assertEqual(result["standard"]["codes"], [])
        self.assertEqual(result["standard"]["scope"], "ALL")
        self.assertEqual(result["standard"]["kind"], "QUANTITY_DISCOUNT")
        self.assertEqual(result["standard"]["tiers"], [
            {"threshold": "2", "value": "10"}, {"threshold": "10", "value": "8.5"},
            {"threshold": "12500", "value": "0.125"},
        ])

    def test_large_selected_product_set_is_never_truncated(self):
        codes = [f"00Ab-{i:05d}" for i in range(12000)]
        result = self.preview(codes=codes[::-1])
        self.assertEqual(result["standard"]["codes"], codes)
        self.assertEqual(result["summary"]["code_count"], len(codes))
        self.assertEqual(result["standard_sha256"], digest(result["standard"]))

    def test_no_missing_or_injected_rules(self):
        for key in promotion():
            body = promotion()
            del body[key]
            self.invalid(body, key, "INVALID_FIELDS")
        for key in ("brand_id", "shop_id", "members", "state", "allow_points", "period", "enabled", "schema"):
            self.invalid(promotion(**{key: "override"}), "name", "INVALID_FIELDS")
        for body in (None, [], 42, "ALL"):
            self.invalid(body, "name", "INVALID_FIELDS")
        for name in (None, ["A"], "", " ", "活动\n名", "a\u200b", "备注\ud800"):
            self.invalid(promotion(name=name), "name", "INVALID_TEXT")
        for value in (None, "BOTH", {}, ["ALL"]):
            self.invalid(promotion(kind=value), "kind", "INVALID_KIND")
            self.invalid(promotion(scope=value), "scope", "INVALID_SCOPE")

    def test_whole_seconds_beijing_time_and_positive_window(self):
        for time in (None, 1, "2026-12-31T12:00+08:00", "2026-12-31T12:00:00.100+08:00",
                     "2026-02-29T22:00:00+08:00", "2026-12-31T24:00:00+08:00", "2026-12-31T12:00:00"):
            self.invalid(promotion(starts_at=time), "starts_at", "INVALID_TIMESTAMP")
        for offset in ("Z", "+07:00", "-08:00", "+07:60"):
            self.invalid(promotion(ends_at="2027-01-01T12:00:00" + offset), "ends_at", "BEIJING_TIME_REQUIRED")
        for end in (promotion()["starts_at"], "2026-12-31T22:01:29+08:00"):
            self.invalid(promotion(ends_at=end), "ends_at", "PROMOTION_WINDOW_INVALID")

    def test_tier_shape_and_numeric_boundaries(self):
        for rows in (None, [], {}, "[]"):
            self.invalid(promotion(tiers=rows), "tiers", "INVALID_TIERS")
        for row in (None, [], {"value": "1"}):
            self.invalid(promotion(tiers=[row]), "tiers[0].threshold", "INVALID_FIELDS")
        for row in ({"threshold": "1"}, {"threshold": "1", "value": "1", "discount": "8"}):
            self.invalid(promotion(tiers=[row]), "tiers[0].value", "INVALID_FIELDS")
        common = (True, 2, 1.25, None, {}, [], "0", "-1", "+1", "NaN", "1e2", " 1", "２", "")
        for kind, field, reason, extra in (
            ("AMOUNT_OFF", "threshold", "INVALID_AMOUNT", ("10.001", "1,000")),
            ("AMOUNT_OFF", "value", "INVALID_AMOUNT", ("0.0001", "10.000", "0.00")),
            ("AMOUNT_OFF", "value", "REDUCTION_EXCEEDS_THRESHOLD", ("10.01",)),
            ("QUANTITY_DISCOUNT", "threshold", "INVALID_QUANTITY", ("1.0", "2.5", "00")),
            ("QUANTITY_DISCOUNT", "value", "INVALID_DISCOUNT", ("0.0", "10.001", "85%", "8.5折")),
        ):
            for raw in extra + (() if reason == "REDUCTION_EXCEEDS_THRESHOLD" else common):
                with self.subTest(kind=kind, field=field, value=raw):
                    row = {"threshold": "10", "value": "1", field: raw}
                    self.invalid(promotion(kind=kind, tiers=[row]), f"tiers[0].{field}", reason)
        for kind, second in (("AMOUNT_OFF", "9"), ("AMOUNT_OFF", "10.00"), ("QUANTITY_DISCOUNT", "10")):
            tiers = [{"threshold": "10", "value": "1"}, {"threshold": second, "value": "2"}]
            self.invalid(promotion(kind=kind, tiers=tiers), "tiers[1].threshold", "THRESHOLD_NOT_INCREASING")

    def test_bad_codes_and_mixed_scope_never_turn_into_all_products(self):
        self.invalid(promotion(scope="ALL"), "codes", "ALL_WITH_CODES")
        self.invalid(promotion(codes=[]), "codes", "CODES_REQUIRED")
        self.invalid(promotion(codes="a,b"), "codes", "INVALID_CODE")
        self.invalid(promotion(codes=["01", " 01"]), "codes[1]", "DUPLICATE_CODE")
        for item in ("", " ", None, 1, [], {}, "x,y", "x，y", "x；y", "x y", "x|y", "\rx", "x\t", "x\n",
                     "x\x7f", "x\u0085", "x\u200b", "x\u2028", "x\udfff"):
            self.invalid(promotion(codes=["valid", item]), "codes[1]", "INVALID_CODE")

    def test_invalid_json_and_oversize_rejected(self):
        for raw in (b"{", b"\xff", b'{"name":"a","name":"b"}', b'{"tiers":[{"value":1,"value":2}]}',
                    b'{"codes":[NaN]}', b'[' * 5000 + b']' * 5000):
            status, result, _ = invoke(self.app, PATH, raw=raw)
            self.assertEqual((status, result), (400, {"error": {"code": "INVALID_JSON"}}))
        self.assertEqual(invoke(self.app, PATH, raw=b" " * (MAX_REQUEST_BYTES + 1))[0], 413)

    def test_scoped_core_view_and_csrf_are_required(self):
        grant = {"module_id": "P3", "application_id": APP, "action": "view"}
        calls = []

        def core(request, timeout):
            calls.append((request.get_method(), parse_qs(urlsplit(request.full_url).query)))
            return CoreReply({"employee_id": "fixture", "brand_id": BRAND, "permissions": [grant]})

        app = create_application(CoreEmployeeAuthorizer("https://core.example.test", PORTAL, open_request=core))
        for brand in (ANF_BRAND, HCO_BRAND, BAPE_BRAND):
            self.assertEqual(invoke(app, PATH.replace(BRAND, brand), promotion())[0], 404)
        self.assertEqual(invoke(create_application(), PATH, promotion())[0], 503)
        self.assertEqual(invoke(app, PATH, method="GET")[0], 405)
        self.assertEqual(invoke(app, PATH, promotion(), HTTP_COOKIE="")[0], 401)
        self.assertEqual(invoke(app, PATH, promotion(), HTTP_ORIGIN="https://other.example.test")[0], 403)
        self.assertEqual(invoke(app, PATH, promotion(), HTTP_X_CSRF_TOKEN="wrong")[0], 403)
        self.assertFalse(calls)
        self.assertEqual(invoke(app, PATH, promotion())[0], 200)
        self.assertEqual(calls, [("GET", {"brand_id": [BRAND], "module_id": ["P3"], "application_id": [APP]})])
        for key, value in (("module_id", "P4"), ("action", "execute"), ("application_id", "p3-bape-price-adjustment")):
            original = grant[key]
            grant[key] = value
            self.assertEqual(invoke(app, PATH, promotion())[0], 403)
            grant[key] = original
