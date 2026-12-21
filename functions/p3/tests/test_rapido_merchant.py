import json
import unittest
from copy import deepcopy

from p3.rapido_merchant import build_forms, parse_fields
from p3.rapido_preview import rapido_preview
from p3.validation import PreviewError


BRAND = "842552234f8c9496f6c55ba2359ae221"
RANKS = ["1", "4", "18"]
GOODS = {"001": ["75"], "xY": ["126"]}
PRODUCTS = {"75": "001", "126": "xY"}


def draft(**changes):
    return rapido_preview({
        "name": "常规促销", "starts_at": "2026-12-31T22:01:30+08:00", "ends_at": "2027-01-01T00:00:01+08:00",
        "kind": "AMOUNT_OFF", "tiers": [{"threshold": "10.01", "value": "0.01"}, {"threshold": "20011", "value": "15"}],
        "scope": "SELECTED", "codes": ["xY", "001"], **changes,
    }, BRAND)["standard"]


def observed():
    # Independent synthetic edit form. Non-contiguous rows and stale unchecked values are intentional.
    return {
        "act": "update", "rule_id": "512", "rule_type": "0", "condition_type": "2", "rule_name": "满件折",
        "rule_nick_name": "", "activity_name": "", "remark": "", "rule_remark": "",
        "time_type": "0", "start_time": "2026-12-31 22:01:31", "end_time": "2027-01-01 00:00:02",
        "valid_start_time": "09:00:00", "valid_end_time": "16:00:00", "limit_weekdays": "[]", "limit_days": "[]",
        "user_rank[]": ["18", "1"], " is_allow_point": "1", "is_allow_cashcoupon": "1",
        "restore_market_price": "1", "is_allow_redpack": "1", "is_allow_balance": "1",
        "is_all_goods": "0", "goods_ids": '{"126":"126","75":"75"}',
        "condition_number[0][11]": "3", "gift_type[0][11][6]": "6", "gift_val[0][11][6][0]": "7",
        "condition_number[0][4]": "2", "gift_type[0][4][6]": "6", "gift_val[0][4][6][0]": "8.50",
        "gift_val[0][4][8][0]": "100", "gift_val[0][11][8][0]": "",
    }


class RapidoMerchantTests(unittest.TestCase):
    def test_new_amount_forms_exact_merchant_keys_and_values(self):
        standard = draft()
        before = deepcopy(standard)
        forms = build_forms(standard, ranks=RANKS, goods=GOODS)
        self.assertEqual(standard, before)
        common = {"rule_id": "0", "start_time": "2026-12-31 22:01:30", "end_time": "2027-01-01 00:00:01",
                  "is_all_goods": "0"}
        goods = '{"75":"75","126":"126"}'
        self.assertEqual(forms, {
            "validate": {**common, "avlid_begin_time": "", "avlid_end_time": "", "goods_ids_str": goods},
            "update": {
                **common, "act": "update", "rule_type": "0", "condition_type": "1", "rule_name": "常规促销",
                "rule_nick_name": "", "activity_name": "", "remark": "", "rule_remark": "",
                "is_enable": "on", "time_type": "0", "valid_start_time": "", "valid_end_time": "",
                "limit_weekdays": "[]", "limit_days": "[]", "user_rank[]": RANKS, "is_allow_coupon": "1",
                "goods_ids": goods, "condition_number[0][1]": "10.01", "gift_type[0][1][8]": "8",
                "gift_val[0][1][8][0]": "0.01", "condition_number[0][2]": "20011.00",
                "gift_type[0][2][8]": "8", "gift_val[0][2][8][0]": "15.00",
            },
        })
        self.assertIsNot(forms["update"]["user_rank[]"], RANKS)
        result = parse_fields(forms["update"], ranks=RANKS[::-1], products=PRODUCTS)
        self.assertEqual(result, {k: v for k, v in standard.items() if k not in ("schema", "state", "brand_id", "shop_id")})

    def test_edit_all_goods_quantity_discount_and_exact_decimal(self):
        tiers = [{"threshold": "2", "value": "8.5"}, {"threshold": "10", "value": "7.1234567890123456789"}]
        standard = draft(kind="QUANTITY_DISCOUNT", tiers=tiers, scope="ALL", codes=[])
        forms = build_forms(standard, ranks=RANKS, goods={}, rule_id="152")
        validate, update = forms["validate"], forms["update"]
        for body in forms.values():
            self.assertEqual(body["rule_id"], "152")
            self.assertEqual(body["is_all_goods"], "1")
        self.assertEqual(validate["goods_ids_str"], "")
        self.assertEqual(update["goods_ids"], "")
        self.assertEqual(update["condition_type"], "2")
        self.assertEqual(update["gift_type[0][1][6]"], "6")
        self.assertEqual(update["gift_val[0][1][6][0]"], "8.5")
        self.assertNotIn("gift_type[0][1][8]", update)
        for raw in ("", "{}"):
            result = parse_fields({**update, "goods_ids": raw}, ranks=RANKS, products={})
            self.assertEqual((result["scope"], result["codes"], result["tiers"]), ("ALL", [], tiers))

    def test_parse_sparse_actual_form_keeps_all_differences_and_ignores_unchecked_values(self):
        fields = observed()
        actual = parse_fields(fields, ranks=RANKS, products={"126": "XY", "75": "002"})
        self.assertEqual(fields, observed())
        self.assertEqual(actual, {
            "name": "满件折", "starts_at": "2026-12-31T22:01:31+08:00", "ends_at": "2027-01-01T00:00:02+08:00",
            "kind": "QUANTITY_DISCOUNT", "tiers": [{"threshold": "2", "value": "8.5"}, {"threshold": "3", "value": "7"}],
            "scope": "SELECTED", "codes": ["002", "XY"], "members": "PARTIAL",
            "enabled": False, "period": "DAILY", "time_limit": False, "allow_coupon": False, "allow_points": True,
            "allow_cash_coupon": True, "restore_market_price": True, "allow_red_packet": True, "allow_balance": True,
        })
        fields["is_limit"] = "1"
        self.assertTrue(parse_fields(fields, ranks=RANKS, products=PRODUCTS)["time_limit"])

    def test_reject_forged_or_noncanonical_draft_and_wrong_rule(self):
        for key, value in (("brand_id", "another"), ("shop_id", "another"), ("enabled", 1), ("state", "APPROVED"),
                           ("schema", "v2"), ("unknown", True), ("codes", ["xY", "001"]), ("allow_points", True),
                           ("tiers", [{"threshold": "10", "value": "1"}])):
            with self.subTest(key=key), self.assertRaises(PreviewError):
                build_forms({**draft(), key: value}, ranks=RANKS, goods=GOODS)
        for rule in ("", "00", "0012", 0, None, "1.0", "１", "-1", "1\n", [], {}):
            with self.subTest(rule=rule), self.assertRaises(PreviewError):
                build_forms(draft(), ranks=RANKS, goods=GOODS, rule_id=rule)
        build_forms(draft(name="中" * 20), ranks=RANKS, goods=GOODS)
        for name in ("中" * 21, "中" * 19 + "🌟"):
            with self.assertRaises(PreviewError):
                build_forms(draft(name=name), ranks=RANKS, goods=GOODS)

    def test_empty_duplicate_ambiguous_or_out_of_scope_ids_rejected(self):
        for ranks in ([], ["1", "1"], ["0"], ["-1"], ["01"], [1], [" "], [[]], "1", None):
            with self.subTest(ranks=ranks), self.assertRaises(PreviewError):
                build_forms(draft(), ranks=ranks, goods=GOODS)
            with self.assertRaises(PreviewError):
                parse_fields(observed(), ranks=ranks, products=PRODUCTS)
        for matches in ([], ["75", "76"], ["75", "75"], ["126"], [0], ["0"], ["-5"], ["05"], [""], "9", {}):
            with self.subTest(matches=matches), self.assertRaises(PreviewError):
                build_forms(draft(), ranks=RANKS, goods={**GOODS, "001": matches})
        for goods in (None, {}, {"001": ["75"]}, {**GOODS, "002": ["70"]}):
            with self.assertRaises(PreviewError):
                build_forms(draft(), ranks=RANKS, goods=goods)
        with self.assertRaises(PreviewError):
            build_forms(draft(scope="ALL", codes=[]), ranks=RANKS, goods=GOODS)

    def test_malformed_or_incomplete_goods_readback_never_means_all(self):
        for raw in ("", "{}", "[]", "null", "not json", '{"75":75}', '{"75":"127","126":"126"}',
                    '{"75":"75","75":"75","126":"126"}', '{"75":["75"]}', '{"75":""}', "[" * 5000 + "]" * 5000):
            with self.subTest(goods=raw[:35]), self.assertRaises(PreviewError):
                parse_fields({**observed(), "goods_ids": raw}, ranks=RANKS, products=PRODUCTS)
        for products in (None, {}, {"75": "001"}, {"75": "001", "130": "xY"}, {**PRODUCTS, "9": "extra"},
                         {**PRODUCTS, "75": "xY"}, {**PRODUCTS, "75": " "}, {**PRODUCTS, "75": None}):
            with self.subTest(products=products), self.assertRaises(PreviewError):
                parse_fields(observed(), ranks=RANKS, products=products)
        with self.assertRaises(PreviewError):
            parse_fields({**observed(), "is_all_goods": "1"}, ranks=RANKS, products={})

    def test_incomplete_or_contradictory_form_and_mixed_gifts_are_blocked(self):
        for key in ("rule_name", "rule_id", "rule_type", "condition_type", "user_rank[]", "start_time", "end_time",
                    "time_type", "goods_ids", "is_all_goods", "gift_type[0][4][6]", "condition_number[0][11]",
                    "gift_val[0][11][6][0]"):
            fields = observed()
            del fields[key]
            with self.subTest(missing=key), self.assertRaises(PreviewError):
                parse_fields(fields, ranks=RANKS, products=PRODUCTS)
        for key, value in (
            ("act", "copy"), ("rule_id", "-2"), ("rule_type", "1"), ("time_type", "2"), ("condition_type", "1"),
            ("limit_weekdays", "[1]"), ("limit_days", "[5]"),
            ("start_time", "2026-12-31 22:01"), ("end_time", "2026-12-31 22:01:31"), ("rule_name", "a" * 21),
            ("user_rank[]", []), ("user_rank[]", ["1", "1"]), ("user_rank[]", ["999"]), ("is_all_goods", "2"),
            ("is_allow_point", "1"), ("is_allow_coupon", "0"), ("is_enable", "1"), ("is_limit", True),
            ("condition_number[1][4]", "10"), ("condition_number[0][11]", "2"), ("condition_number[0][4]", "1.1"),
            ("gift_type[0][4][6]", "8"), ("gift_type[0][4][8]", "8"), ("gift_val[0][4][6][0]", "10.01"),
            ("gift_val[1][4][6][0]", "3"), ("gift_val[0][4][6][1]", "7"), ("gift_type[0][9][6]", "6"),
        ):
            with self.subTest(key=key, value=value), self.assertRaises(PreviewError):
                parse_fields({**observed(), key: value}, ranks=RANKS, products=PRODUCTS)

    def test_large_selection_full_identity_check_in_both_directions(self):
        codes = [f"00A-{n:05d}" for n in range(12000)]
        goods = {code: [str(n)] for n, code in enumerate(codes, 1)}
        products = {value[0]: code for code, value in goods.items()}
        forms = build_forms(draft(codes=codes), ranks=RANKS, goods=goods)
        update = forms["update"]
        self.assertEqual(forms["validate"]["goods_ids_str"], update["goods_ids"])
        self.assertEqual(json.loads(update["goods_ids"]), {k: k for k in products})
        self.assertEqual(parse_fields(update, ranks=RANKS, products=products)["codes"], codes)
        products["99999"] = products.pop("12000")
        with self.assertRaises(PreviewError):
            parse_fields(update, ranks=RANKS, products=products)
