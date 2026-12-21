"""Synthetic SALE fixtures without shop or merchant access."""

from copy import deepcopy
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from p3.sale_preview import sale_preview
from p3.validation import PreviewError


def sale_fixture():
    group = {"zone": "低至5折", "gender": "男", "category": "上装"}
    body = {
        "activity_banner": "夏季活动", "sale_banner": "SALE",
        "targets": [{**group, "source_row": 2, "plu": "0000000000001", "target_price": "99.00"}],
        "groups": [{**group, "subcategory": "5折男上装"}],
        "navigation": [
            {"zone": "低至5折", "banner": "低至5折", "title": "低至5折", "image_ref": "wx1", "visible": True},
            {"zone": "低至5折", "banner": "5折男上装", "title": "男上装", "image_ref": "wx2", "visible": False},
        ],
    }
    snapshot = {
        "attribute_id": "123",
        "values": [{"name": name, "id": str(index)}
                   for index, name in enumerate(["夏季活动", "低至5折", "5折男上装", "SALE"], 1)]
                  + [{"name": "旧", "id": "11"}, {"name": "冬季", "id": "12"}],
        "products": [{"plu": "0000000000001", "status": "销售中", "current_price": "199", "banners": ["旧"]}],
        "navigation": [],
    }
    return body, snapshot


class SalePreviewTests(unittest.TestCase):
    def test_preserves_original_order_prices_and_inputs(self):
        body, snapshot = sale_fixture()
        snapshot["products"][0]["banners"] = ["冬季", "旧", "冬季", "夏季活动"]
        snapshot["products"].append({"plu": "NOTINTARGETS"})
        original = deepcopy((body, snapshot))
        with patch("socket.socket.connect", side_effect=AssertionError("network")):
            result = sale_preview(body, snapshot)
            self.assertEqual(result, sale_preview(body, snapshot))
        self.assertEqual(original, (body, snapshot))
        self.assertEqual(result["issues"], [])
        row, = result["rows"]
        self.assertEqual((row["source_row"], row["plu"], row["state"]), (2, "0000000000001", "CHANGED"))
        self.assertEqual(row["before_banners"], ["冬季", "旧", "冬季", "夏季活动"])
        self.assertEqual(row["after_banners"], ["冬季", "旧", "夏季活动", "低至5折", "5折男上装", "SALE"])
        self.assertEqual((row["current_price"], row["target_price"]), ("199.00", "99.00"))

    def test_distinct_zone_links_for_identical_titles(self):
        body, snapshot = sale_fixture()
        body["groups"].append({**body["groups"][0], "zone": "低至6折", "subcategory": "6折男上装"})
        body["targets"].append({**body["targets"][0], "zone": "低至6折", "source_row": 9, "plu": "0002"})
        body["navigation"][1]["title"] = "男 / 上装&配件?A+B#"
        body["navigation"] += [
            {**body["navigation"][0], "zone": "低至6折", "banner": "低至6折", "title": "低至6折"},
            {**body["navigation"][1], "zone": "低至6折", "banner": "6折男上装"},
        ]
        snapshot["values"] += [{"name": "低至6折", "id": "5"}, {"name": "6折男上装", "id": "6"}]
        snapshot["products"].append({**snapshot["products"][0], "plu": "0002", "banners": []})
        result = sale_preview(body, snapshot)
        self.assertEqual(result["issues"], [])
        self.assertEqual(result["rows"][1]["after_banners"], ["夏季活动", "低至6折", "6折男上装", "SALE"])
        self.assertEqual(len(result["navigation"]), 4)
        for menu, prop in zip(result["navigation"][1::2], ("123-3", "123-6")):
            after = menu["after"]
            self.assertFalse(after["visible"])
            self.assertEqual(after["image_ref"], "wx2")
            url = urlsplit(after["link"])
            self.assertEqual(url.path, "/pages/plp/plp")
            self.assertEqual(parse_qs(url.query), {"title": ["男 / 上装&配件?A+B#"], "propIds": [prop]})

    def test_noop_and_change_in_only_one_field(self):
        body, snapshot = sale_fixture()
        first = sale_preview(body, snapshot)
        snapshot["products"][0].update(current_price="99", banners=first["rows"][0]["after_banners"])
        snapshot["navigation"] = [{**item, "link": entry["after"]["link"]}
                                  for item, entry in zip(body["navigation"], first["navigation"])]
        result = sale_preview(body, snapshot)
        self.assertEqual([item["state"] for item in result["rows"] + result["navigation"]], ["UNCHANGED"] * 3)
        body["navigation"][1]["visible"] = True
        body["targets"][0]["target_price"] = "999999999.99"
        result = sale_preview(body, snapshot)
        self.assertEqual(result["rows"][0]["state"], "CHANGED")
        parent, child = result["navigation"]
        self.assertEqual((parent["state"], child["state"]), ("UNCHANGED", "CHANGED"))
        self.assertFalse(child["before"]["visible"])
        self.assertTrue(child["after"]["visible"])

    def assert_blocked(self, body, snapshot, reason):
        result = sale_preview(body, snapshot)
        self.assertIn(reason, [issue["reason"] for issue in result["issues"]])
        for item in result["rows"]:
            self.assertEqual(item["state"], "BLOCKED")
            self.assertIsNone(item["after_banners"])
        return result

    def test_warehouse_and_unknown_original_fields(self):
        for key, value, reason in (("status", "仓库中", "PRODUCT_IN_WAREHOUSE"),
                                   ("status", None, "PRODUCT_STATUS_UNKNOWN"),
                                   ("current_price", None, "INVALID_CURRENT_PRICE"),
                                   ("banners", None, "ORIGINAL_BANNERS_UNKNOWN")):
            with self.subTest(key=key, value=value):
                body, snapshot = sale_fixture()
                product = snapshot["products"][0]
                if value is None:
                    del product[key]
                else:
                    product[key] = value
                row = self.assert_blocked(body, snapshot, reason)["rows"][0]
                if key == "banners":
                    self.assertIsNone(row["before_banners"])
                if key == "status":
                    self.assertEqual(row["product_status"], value)

    def test_missing_and_duplicate_inputs(self):
        body, snapshot = sale_fixture()
        product = snapshot["products"].pop()
        self.assert_blocked(body, snapshot, "PRODUCT_NOT_FOUND")
        snapshot["products"] = [product, product]
        self.assert_blocked(body, snapshot, "AMBIGUOUS_PRODUCT")
        snapshot["products"] = [product]
        body["targets"].append({**body["targets"][0], "source_row": 3})
        self.assert_blocked(body, snapshot, "DUPLICATE_PRODUCT")
        for invalid in ([], body["targets"][:1] * 2, body["targets"][:1] * 10001):
            with self.assertRaises(PreviewError):
                sale_preview({**body, "targets": invalid}, snapshot)

    def test_rejects_bad_amounts_without_guessing_discount(self):
        for value in (None, "", 99, False, "0", "-1", "99.001", "1000000000.00", "1E3", "delete"):
            with self.subTest(value=value):
                body, snapshot = sale_fixture()
                body["targets"][0]["target_price"] = value
                self.assert_blocked(body, snapshot, "INVALID_TARGET_PRICE")
                body["targets"][0]["target_price"] = "10"
                snapshot["products"][0]["current_price"] = value
                self.assert_blocked(body, snapshot, "INVALID_CURRENT_PRICE")

    def test_missing_or_ambiguous_group(self):
        body, snapshot = sale_fixture()
        for field in ("zone", "gender", "category"):
            other = {**body["targets"][0], field: "不同"}
            self.assert_blocked({**body, "targets": [other]}, snapshot, "SALE_GROUP_MISSING")
        for override in ({"subcategory": "重名"}, {"zone": "低至6折"}, {"zone": "5折男上装", "subcategory": "新"}):
            groups = body["groups"] + [{**body["groups"][0], **override}]
            with self.assertRaises(PreviewError):
                sale_preview({**body, "groups": groups}, snapshot)

    def test_incomplete_or_conflicting_attribute_values_cannot_form_links(self):
        body, snapshot = sale_fixture()
        for bad_id in (None, "", "0", "-2", 123, "3&extra=1", "３", []):
            with self.subTest(bad_id=bad_id):
                result = self.assert_blocked(body, {**snapshot, "attribute_id": bad_id}, "BANNER_ATTRIBUTE_ID_MISSING")
                self.assertTrue(all(menu["after"]["link"] is None for menu in result["navigation"]))
        values = snapshot["values"]
        for entries, reason in (
            (values[:2] + values[3:], "BANNER_VALUE_MISSING"),
            (values[:2] + [{"name": "5折男上装"}] + values[3:], "BANNER_VALUE_ID_MISSING"),
            (values + [{"name": "5折男上装", "id": "9"}], "AMBIGUOUS_BANNER_VALUE"),
            (values + [{"name": "另一个值", "id": "3"}], "AMBIGUOUS_BANNER_VALUE"),
        ):
            result = self.assert_blocked(body, {**snapshot, "values": entries}, reason)
            self.assertIsNone(result["navigation"][1]["after"]["link"])
            self.assertEqual(result["navigation"][1]["state"], "BLOCKED")
        snapshot["values"] += [{"name": "旧", "id": "7"}, {"name": "旧", "id": "8"}]
        result = self.assert_blocked(body, snapshot, "AMBIGUOUS_BANNER_VALUE")
        self.assertEqual(result["issues"][0]["banner"], "旧")

    def test_blocked_row_does_not_hide_independent_changes(self):
        body, snapshot = sale_fixture()
        body["targets"].append({**body["targets"][0], "source_row": 8, "plu": "002"})
        result = sale_preview(body, snapshot)
        self.assertEqual([row["state"] for row in result["rows"]], ["CHANGED", "BLOCKED"])
        self.assertEqual(result["issues"], [{"source_row": 8, "plu": "002", "reason": "PRODUCT_NOT_FOUND"}])

    def test_never_reapply_missing_or_cross_group_banners(self):
        body, snapshot = sale_fixture()
        snapshot["values"] += [{"name": "低至6折", "id": "5"}, {"name": "6折男上装", "id": "6"}]
        body["groups"].append({**body["groups"][0], "zone": "低至6折", "subcategory": "6折男上装"})
        for tag, reason in (("过期", "BANNER_VALUE_MISSING"), ("低至6折", "BANNER_GROUP_CONFLICT"),
                            ("6折男上装", "BANNER_GROUP_CONFLICT")):
            snapshot["products"][0]["banners"] = ["旧", tag]
            result = self.assert_blocked(body, snapshot, reason)
            self.assertEqual(result["rows"][0]["before_banners"], ["旧", tag])
            self.assertEqual(result["issues"][0]["banner"], tag)
        for field in ("activity_banner", "sale_banner"):
            for tag in ("低至5折", "6折男上装"):
                with self.assertRaisesRegex(PreviewError, "SALE_GROUP_ROLE_CONFLICT"):
                    sale_preview({**body, field: tag}, snapshot)

    def test_existing_menu_in_another_zone_cannot_reuse_this_banner(self):
        body, snapshot = sale_fixture()
        child = body["navigation"][1]
        for banner in (child["banner"], "另一分区的标签"):
            snapshot["navigation"] = [{**child, "banner": banner, "zone": "低至6折",
                                       "link": "/pages/plp/plp?title=x&propIds=123-3"}]
            result = sale_preview(body, snapshot)
            self.assertEqual(result["navigation"][1]["state"], "BLOCKED")
            self.assertIsNone(result["navigation"][1]["after"]["link"])
            self.assertEqual(result["issues"][-1]["reason"], "NAVIGATION_GROUP_CONFLICT")

    def test_navigation_requires_explicit_scope_image_and_visibility(self):
        body, snapshot = sale_fixture()
        child = body["navigation"].pop()
        result = sale_preview(body, snapshot)
        self.assertEqual(result["navigation"][1]["state"], "BLOCKED")
        self.assertEqual(result["issues"][0]["reason"], "NAVIGATION_MISSING")
        body["navigation"].append({**child, "zone": "其他区"})
        result = sale_preview(body, snapshot)
        self.assertEqual(result["issues"][-1]["reason"], "UNRELATED_NAVIGATION")
        self.assertIsNone(result["navigation"][-1]["after"]["link"])
        for override in ({"visible": 1}, {"image_ref": ""}, {"link": "/guess"}, {"shop_id": "foreign"}):
            body["navigation"][-1] = {**child, **override}
            with self.assertRaises(PreviewError):
                sale_preview(body, snapshot)

    def test_rejects_clear_commands_invalid_codes_and_unexpected_fields(self):
        for code in ("", " 1", "01 2", 1, "a" * 65, "=TEST", "+1", "@bad", "-1", "DELETE", "a\u200b", "a\ufffd"):
            body, snapshot = sale_fixture()
            body["targets"][0]["plu"] = code
            with self.subTest(code=code), self.assertRaises(PreviewError):
                sale_preview(body, snapshot)
        for tag in ("DELETE", "delete", "Delete", "a,delete", "旧，活动", "=A1"):
            body, snapshot = sale_fixture()
            with self.assertRaises(PreviewError):
                sale_preview({**body, "activity_banner": tag}, snapshot)
            snapshot["products"][0]["banners"] = [tag]
            with self.assertRaises(PreviewError):
                sale_preview(body, snapshot)
        for field, value in (("shop_id", "other"), ("brand_id", "other"), ("sku", "123")):
            body, snapshot = sale_fixture()
            snapshot["products"][0][field] = value
            with self.assertRaises(PreviewError):
                sale_preview(body, snapshot)
