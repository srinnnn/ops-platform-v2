import copy
import unittest

from p3.api import BAPE_BRAND, prepare_preview
from p3.promotion_preview import promotion_preview
from p3.validation import PreviewError
from p3.tests.test_sale_preview import sale_fixture


def window(day):
    return {"start": f"2026-05-{day}T00:00:00+08:00", "end": f"2026-05-{day}T23:59:59+08:00"}


def coupon(brand="BAPE"):
    scope = {"brand": brand, "shop": "test-" + brand}
    return {
        **scope, "name": "合成领券预演", "kind": "COUPON",
        "settings": {
            "claim": window("01"), "use": window("03"), "distribution": "PRIVATE_QR",
            "quantity": 100, "per_person": 2, "channel": "MINI_PROGRAM",
            "scope": "ALL_SKUS", "unit": "AMOUNT", "benefit": "REDUCTION",
            "tiers": [{"threshold": "100", "value": "20"}],
            "products": [{"source_row": 9, "plu": "0001"}, {"source_row": 4, "plu": "B2"}],
        },
        "snapshot": {**scope, "observed_at": "2026-04-15T10:00:00+08:00", "data": {}},
    }


def coupon_template():
    return {"brand": "BAPE", "shop": "test-BAPE", "sheet": "商品SKU模板",
            "headers": ["*商品编码\n（请使用文本格式）", "SKU编码", None]}


def preview(request, template=None):
    return promotion_preview(request, brand="BAPE", shop="test-BAPE", template=template)


class CouponTests(unittest.TestCase):
    def test_merchant_placeholder_is_not_an_item_code(self):
        for value in ("{.itemCode}", "{.skuCode}", "{.errorInfo}"):
            body = coupon()
            body["settings"]["products"][0]["plu"] = value
            with self.subTest(value=value), self.assertRaisesRegex(PreviewError, "TEMPLATE_PLACEHOLDER"):
                preview(body)

    def test_both_brands_and_six_rule_combinations(self):
        for brand in ("AAPE", "BAPE"):
            for kind, unit in (("COUPON", "AMOUNT"), ("LADDER", "AMOUNT"), ("LADDER", "COUNT")):
                for benefit, value in (("REDUCTION", "5.01"), ("DISCOUNT", "8.50")):
                    with self.subTest(brand=brand, kind=kind, unit=unit, benefit=benefit):
                        body = coupon(brand)
                        body["kind"] = kind
                        settings = body["settings"]
                        if kind == "LADDER":
                            del settings["channel"]
                        threshold = 2 if unit == "COUNT" else "100.10"
                        tiers = [{"threshold": threshold, "value": value}]
                        settings.update(unit=unit, benefit=benefit, tiers=tiers)
                        for n in range(1, 3 if kind == "LADDER" else 2):
                            if n == 2:
                                tiers.append({"threshold": 4 if unit == "COUNT" else "200.00",
                                              "value": "7.00"})
                            result = promotion_preview(body, brand=brand, shop=body["shop"])
                            self.assertEqual(result["rules"],
                                             {k: v for k, v in settings.items() if k != "products"})
                            self.assertEqual(result["status"], "PREVIEW_READY")
                            self.assertEqual(result["writes_performed"], 0)
                            self.assertEqual(result["delta"]["added"], ["0001", "B2"])

    def test_replacement_keeps_unchanged_products_in_import_and_preserves_source_rows(self):
        body = coupon()
        body["settings"]["replace_activity"] = "existing"
        body["snapshot"]["data"]["previous"] = {
            "activity": "existing", "version": "v1", "scope": "ALL_SKUS", "plu_codes": ["B2", "old"],
        }
        result = preview(body, coupon_template())
        self.assertEqual(result["delta"], {"added": ["0001"], "removed": ["old"], "unchanged": ["B2"]})
        self.assertEqual(result["previous_version"], "v1")
        self.assertEqual(result["template"]["batches"]["whole_plu"], body["settings"]["products"])
        self.assertEqual(result["template"]["columns"], {"plu": 1, "sku": 2})
        self.assertEqual(result["template"]["cell_format"], "TEXT")
        for change in ({"activity": "other"}, {"scope": "SKU"}, {"plu_codes": ["B2", "B2"]}):
            with self.subTest(change=change), self.assertRaises(PreviewError):
                data = copy.deepcopy(body)
                data["snapshot"]["data"]["previous"].update(change)
                preview(data)
        del body["settings"]["replace_activity"]
        with self.assertRaises(PreviewError):
            preview(body)

    def test_missing_previous_is_unknown_and_expiry_risk_blocks_template(self):
        body = coupon()
        body["settings"].update(replace_activity="existing", claim=window("04"))
        result = preview(body, coupon_template())
        self.assertIsNone(result["delta"])
        self.assertEqual(result["status"], "NEEDS_INPUT")
        self.assertEqual({r["state"] for r in result["rows"]}, {"UNKNOWN"})
        self.assertEqual({issue["reason"] for issue in result["issues"]},
                         {"CLAIM_AFTER_EXPIRY", "PREVIOUS_PRODUCTS_UNKNOWN"})
        self.assertEqual(result["template"]["batches"], {"whole_plu": []})

    def test_rejects_invalid_scope_limits_and_values(self):
        row = {"plu": "01", "source_row": 2}
        tier = {"threshold": "100", "value": "10"}
        for change in (
            {"distribution": "PUBLIC"}, {"scope": "ALL"}, {"replace_activity": None}, {"excluded": ["OTHER"]}, {"products": []},
            {"products": [row, dict(row, source_row=3)]}, {"products": [row, dict(row, plu="02")]},
            {"products": [dict(row, sku="one")]}, {"products": [dict(row, plu="A B")]},
            {"products": [dict(row, plu=123)]}, {"products": [dict(row, plu="=B2")]},
            {"products": [dict(row, plu="a\u200b")]}, {"products": [dict(row, plu="delete")]},
            {"quantity": True}, {"quantity": 10_000_001}, {"per_person": 101}, {"per_person": 0},
            {"unit": "COUNT"}, {"tiers": [tier, tier]}, {"tiers": [dict(tier, value="0.001")]},
            {"tiers": [dict(tier, value=1.2)]}, {"tiers": [dict(tier, value="101")]},
            {"benefit": "DISCOUNT", "tiers": [tier]}, {"benefit": "DISCOUNT", "tiers": [dict(tier, value="0")]},
            {"claim": dict(window("01"), end=window("01")["start"])},
            {"use": dict(window("03"), start="2026-05-03T00:00:00+07:60")},
            {"use": dict(window("03"), start="2026-05-03T00:00:00Z")},
        ):
            with self.subTest(change=change), self.assertRaises(PreviewError):
                body = coupon()
                body["settings"].update(change)
                preview(body)

    def test_rejects_ambiguous_ladders(self):
        for unit, steps in (("COUNT", [2, 2]), ("COUNT", [2, 1]), ("COUNT", [True]), ("COUNT", ["1"]),
                            ("COUNT", [2.5]), ("AMOUNT", ["1.0", "1.00"]), ("AMOUNT", ["20", "10"])):
            with self.subTest(steps=steps), self.assertRaises(PreviewError):
                body = coupon()
                body["kind"] = "LADDER"
                del body["settings"]["channel"]
                body["settings"].update(unit=unit, benefit="DISCOUNT",
                                        tiers=[{"threshold": n, "value": "8"} for n in steps])
                preview(body)

    def test_template_limit_never_splits_a_replacement(self):
        body = coupon()
        rows = [{"plu": str(i), "source_row": i + 2} for i in range(10_000)]
        body["settings"]["products"] = rows
        self.assertEqual(preview(body)["summary"]["input_rows"], 10_000)
        rows.append({"plu": "extra", "source_row": 10002})
        with self.assertRaisesRegex(PreviewError, "VERIFY_TEMPLATE_LIMIT"):
            preview(body)

    def test_no_scope_mixup_or_implicit_http_grants(self):
        for key, value in (("shop", "other"), ("brand", "AAPE")):
            for location in ("request", "snapshot", "template"):
                body, template = coupon(), coupon_template()
                with self.subTest(location=location, key=key), self.assertRaisesRegex(PreviewError, "SCOPE_MISMATCH"):
                    {"request": body, "snapshot": body["snapshot"], "template": template}[location][key] = value
                    preview(body, template)
        with self.assertRaisesRegex(PreviewError, "UNSUPPORTED_BRAND"):
            promotion_preview(coupon("OTHER"), brand="OTHER", shop="test-OTHER")
        path = f"/api/p3/v1/brands/{BAPE_BRAND}/promotion-previews"
        with self.assertRaisesRegex(PreviewError, "RESOURCE_NOT_FOUND"):
            prepare_preview({"PATH_INFO": path, "REQUEST_METHOD": "POST"}, lambda *_: True)

    def test_snapshot_version_binding_and_no_aliases(self):
        body = coupon()
        initial = copy.deepcopy(body)
        result = preview(body)
        self.assertEqual(body, initial)
        self.assertEqual(preview(body), result)
        body["settings"]["claim"]["start"] = "2026-05-01T00:00:01+08:00"
        self.assertEqual(result["rules"]["claim"], initial["settings"]["claim"])
        self.assertNotEqual(preview(body)["preview_sha256"], result["preview_sha256"])
        body = copy.deepcopy(initial)
        body["snapshot"]["observed_at"] = "2026-04-16T00:00:00Z"
        self.assertNotEqual(preview(body)["input_sha256"], preview(initial)["input_sha256"])



def sale(brand="BAPE"):
    body = coupon(brand)
    settings, snapshot = sale_fixture()
    body.update(kind="SALE", name="合成专区预演", settings=settings)
    body["snapshot"]["data"] = snapshot
    return body


class TemplateTests(unittest.TestCase):
    def test_sale_matches_moved_columns_and_never_combines_price_and_banner(self):
        for brand in ("BAPE", "AAPE"):
            with self.subTest(brand=brand):
                body = sale(brand)
                template = {"brand": brand, "shop": body["shop"], "sheet": "SPU批量编辑",
                            "headers": ["*商品编码", "其他", "banner系列(多选)", "销售价"]}
                result = promotion_preview(body, brand=brand, shop=body["shop"], template=template)
                self.assertEqual(result["status"], "PREVIEW_READY")
                self.assertEqual(result["template"]["columns"], {"plu": 1, "price": 4, "banner": 3})
                item = {"source_row": 2, "plu": "0000000000001"}
                self.assertEqual(result["template"]["batches"], {
                    "price": [{**item, "price": "99.00"}],
                    "banner": [{**item, "banner": "旧,夏季活动,低至5折,5折男上装,SALE"}],
                })
                product = body["snapshot"]["data"]["products"][0]
                product.update(current_price="99", banners=result["rows"][0]["after_banners"])
                unchanged = promotion_preview(body, brand=brand, shop=body["shop"], template=template)
                self.assertEqual(unchanged["template"]["batches"], {"price": [], "banner": []})
                del product["banners"]
                blocked = promotion_preview(body, brand=brand, shop=body["shop"], template=template)
                self.assertEqual(blocked["status"], "NEEDS_INPUT")
                self.assertEqual(blocked["template"]["batches"], {"price": [], "banner": []})

    def test_header_version_changes_even_if_target_columns_stay_in_place(self):
        template = coupon_template()
        before = preview(coupon(), template)
        template["headers"][2] = "说明"
        after = preview(coupon(), template)
        self.assertNotEqual(before["preview_sha256"], after["preview_sha256"])

    def test_hidden_cross_zone_links_block_all_spu_batches(self):
        template = {"brand": "BAPE", "shop": "test-BAPE", "sheet": "SPU批量编辑",
                    "headers": ["*商品编码", "banner系列(多选)", "销售价"]}
        for pair in ("123-4", "123-1", "123-11", "123%2D4", "123-4%2C123-1", "999-4", ""):
            with self.subTest(pair=pair):
                body = sale()
                snapshot = body["snapshot"]["data"]
                snapshot["values"].append({"name": "旧菜单", "id": "56"})
                snapshot["navigation"] = [{
                    **body["settings"]["navigation"][1], "banner": "旧菜单", "zone": "低至6折",
                    "link": "/pages/plp/plp?title=x&propIds=" + pair,
                }]
                result = preview(body, template)
                self.assertEqual(result["status"], "NEEDS_INPUT")
                self.assertEqual(result["template"]["batches"], {"price": [], "banner": []})
                self.assertEqual(result["rows"][0]["before_banners"], ["旧"])
                if pair in ("123-4", "123-1", "123-11", "123%2D4"):
                    self.assertEqual(result["rows"][0]["state"], "BLOCKED")

    def test_reject_wrong_or_ambiguous_template(self):
        template = coupon_template()
        for request, headers in ((sale(), template["headers"]), (coupon(), ["SKU编码"]),
                                 (coupon(), template["headers"] + ["SKU编码"])):
            with self.assertRaisesRegex(PreviewError, "VERIFY_TEMPLATE"):
                preview(request, dict(template, headers=headers))
