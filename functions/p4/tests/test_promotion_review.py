"""Independent approved snapshots and merchant replies, using synthetic data only."""

from copy import deepcopy
from unittest import TestCase
from urllib.parse import quote

from p4.promotion_review import review_promotion


def approved(kind="COUPON"):
    plan = dict(kind=kind, store_id="15", activity_id="A1", batch_id="B1", version="V1", name="测试活动",
                codes=["0001", "0002"])
    if kind == "SALE":
        plan.update(import_codes={"banners": ["0001"], "prices": ["0002"]},
                    import_batches={"banners": "I2", "prices": "I3"})
        plan["attribute_id"] = "123"
        plan["values"] = [dict(name=name, id=str(i))
                          for i, name in enumerate(("旧", "五折", "女装", "男装"), 1)]
        plan["products"] = [
            dict(plu="0001", current_price="19.90", banners=["旧", "五折", "女装"]),
            dict(plu="0002", current_price="25.00", banners=["五折", "男装"]),
        ]
        plan["navigation"] = [
            dict(zone="五折", banner=tag, title=title, image_ref=f"图{i}", visible=i != 3,
                 link=f'/pages/plp/plp?title={quote(title, safe="")}&propIds=123-{i}')
            for i, (tag, title) in enumerate((("五折", "折扣区"), ("女装", "女士 / 上装"), ("男装", "男士")), 2)
        ]
    else:
        plan.update(import_codes={"goods": ["0001", "0002"]}, import_batches={"goods": "I1"}, qr_id="QR1")
        plan["rules"] = dict(
            claim=dict(start="2027-05-01T00:00:00+08:00", end="2027-05-02T00:00:00+08:00"),
            use=dict(start="2027-05-03T00:00:00+08:00", end="2027-05-05T00:00:00+08:00"),
            distribution="PRIVATE_QR", scope="ALL_SKUS", quantity=80, per_person=1,
            policy=dict(audience="ALL", stores="ALL", payment="ALL", stacking=False, cap=None),
            benefit="REDUCTION", unit="AMOUNT", tiers=[dict(threshold="100.00", value="20.00")],
        )
        if kind == "COUPON":
            plan["rules"]["channel"] = "MINI_PROGRAM"
        else:
            plan["rules"].update(unit="COUNT", benefit="DISCOUNT", replace_activity="A1",
                                 tiers=[dict(threshold=2, value="9.00"), dict(threshold=3, value="8.50")])
    return plan


def reply(plan):
    data = deepcopy(plan)
    data["import_result"] = dict(store_id="15", activity_id="A1", batch_id="B1",
                                 codes=["0002", "0001"], status="success")
    del data["import_codes"], data["import_batches"]
    if data["kind"] == "SALE":
        data["imports"] = {
            "banners": dict(store_id="15", activity_id="A1", batch_id="I2", status="success", codes=["0001"]),
            "prices": dict(store_id="15", activity_id="A1", batch_id="I3", status="success", codes=["0002"]),
        }
        for menu, codes in zip(data["navigation"], (["0002", "0001"], ["0001"], ["0002"])):
            menu["landing_codes"] = codes
    else:
        del data["qr_id"]
        data["imports"] = {"goods": dict(store_id="15", activity_id="A1", batch_id="I1",
                                          codes=["0002", "0001"], status="success")}
        data["qr"] = dict(id="QR1", store_id="15", activity_id="A1", distribution="PRIVATE_QR",
                          target="/pages/coupon/claim?id=A1")
    return data


class PromotionReviewTests(TestCase):
    def test_reordered_lists_do_not_change_evidence_or_mutate_input(self):
        for kind in ("COUPON", "LADDER", "SALE"):
            with self.subTest(kind=kind):
                plan = approved(kind)
                actual = reply(plan)
                for key in ("codes", "products", "values", "navigation"):
                    actual.get(key, []).reverse()
                before = deepcopy((plan, actual))
                self.assertEqual(review_promotion(plan, actual), [])
                self.assertEqual((plan, actual), before)

    def test_same_count_mismatch_identifies_codes_and_changed_price(self):
        plan = approved()
        actual = reply(plan)
        actual["codes"] = ["0002", "0999"]
        self.assertEqual(review_promotion(plan, actual),
                         ["商城实际清单缺少商品 0001", "商城实际清单多出商品 0999"])
        sale = approved("SALE")
        actual = reply(sale)
        actual["products"][0]["current_price"] = "12.34"
        message = " ".join(review_promotion(sale, actual))
        self.assertIn(actual["products"][0]["plu"], message)
        self.assertIn("12.34", message)

    def test_scope_batch_and_unknown_or_failed_import(self):
        plan = approved()
        for field in ("store_id", "activity_id", "batch_id", "version", "name", "kind"):
            with self.subTest(field=field):
                failures = review_promotion(plan, reply(plan) | {field: "敏感数据"})
                self.assertTrue(failures)
                self.assertNotIn("敏感数据", str(failures))
        for change in (dict(store_id="16"), dict(activity_id="A2"), dict(batch_id="B2"),
                       dict(status="unknown"), dict(status="partial"), dict(status=True), dict(failed_count=1)):
            actual = reply(plan)
            actual["import_result"].update(change)
            self.assertTrue(review_promotion(plan, actual))

    def test_both_activity_and_import_need_exact_unique_codes(self):
        plan = approved()
        for codes in ([], ["0002"], ["0001", "0003"], ["0001", "0001", "0002"],
                      ["1", "0002"], [1, "0002"], ["0001", {}]):
            for path in ("activity", "import_result"):
                with self.subTest(codes=codes, path=path):
                    actual = reply(plan)
                    actual.get(path, actual)["codes"] = codes
                    self.assertTrue(review_promotion(plan, actual))

    def test_missing_or_corrupt_data_never_passes(self):
        for kind in ("COUPON", "LADDER", "SALE"):
            plan = approved(kind)
            for field in reply(plan):
                incomplete = reply(plan)
                del incomplete[field]
                self.assertTrue(review_promotion(plan, incomplete), field)
            for invalid in (None, [], "success", {}, {"kind": []}):
                self.assertTrue(review_promotion(plan, invalid))
                self.assertTrue(review_promotion(invalid, reply(plan)))

    def test_coupon_fields_and_private_collection_must_be_verified(self):
        plan = approved()
        for changes in (dict(per_person=True), dict(distribution="PUBLIC"), dict(channel="OFFLINE"),
                        dict(quantity=99), dict(claim=plan["rules"]["use"]), dict(scope="SKU"),
                        dict(excluded=["0001"]), dict(audience="vip"), dict(payment="card")):
            actual = reply(plan)
            actual["rules"].update(changes)
            self.assertTrue(review_promotion(plan, actual))
        actual = reply(plan)
        del actual["qr"]
        self.assertTrue(review_promotion(plan, actual | dict(qr_verified=True)))

    def test_coupon_code_record_must_match_receipt_and_private_landing(self):
        for kind in ("COUPON", "LADDER"):
            plan = approved(kind)
            for change in (dict(id="QR2"), dict(activity_id="A2"), dict(store_id="25"), dict(distribution="PUBLIC"),
                           dict(target="/pages/coupon/claim?id=A2"), dict(target="/pages/coupon/claim?id=A1&id=A2")):
                actual = reply(plan)
                actual["qr"].update(change)
                self.assertTrue(review_promotion(plan, actual))
            del plan["qr_id"]
            self.assertTrue(review_promotion(plan, actual))

    def test_import_details_and_receipts_are_required_even_when_final_products_match(self):
        for kind, step in (("COUPON", "goods"), ("LADDER", "goods"), ("SALE", "banners"), ("SALE", "prices")):
            plan = approved(kind)
            actual = reply(plan)
            del actual["imports"][step]
            self.assertTrue(review_promotion(plan, actual))
            for change in (dict(batch_id="B1"), dict(store_id="16"), dict(activity_id="A2"), dict(status="partial"),
                           dict(codes=[]), dict(codes=["0009"]), dict(codes=["0001", "0001"])):
                actual = reply(plan)
                actual["imports"][step].update(change)
                self.assertTrue(review_promotion(plan, actual), (kind, step, change))
            for key in ("import_codes", "import_batches"):
                incomplete = deepcopy(plan)
                del incomplete[key][step]
                self.assertTrue(review_promotion(incomplete, reply(plan)))

    def test_sale_imports_can_be_empty_only_if_approved_and_distinct(self):
        plan = approved("SALE")
        actual = reply(plan)
        plan["import_codes"]["prices"] = []
        self.assertTrue(review_promotion(plan, actual))
        actual["imports"]["prices"]["codes"] = []
        self.assertEqual(review_promotion(plan, actual), [])
        plan["import_batches"]["prices"] = actual["imports"]["prices"]["batch_id"] = "I2"
        self.assertTrue(review_promotion(plan, actual))

    def test_unknown_payment_store_audience_or_stacking_policy_cannot_pass(self):
        for change in (dict(payment="UNKNOWN"), dict(stores=None), dict(audience=""), dict(stacking=0), dict(cap=0)):
            plan = approved()
            plan["rules"]["policy"].update(change)
            self.assertTrue(review_promotion(plan, reply(plan)))
        plan = approved("LADDER")
        del plan["rules"]["policy"]
        self.assertTrue(review_promotion(plan, reply(plan)))

    def test_ladder_must_keep_each_tier_and_target_activity(self):
        plan = approved("LADDER")
        actual = reply(plan)
        actual["rules"]["tiers"][1]["value"] = "8.00"
        self.assertTrue(review_promotion(plan, actual))
        plan["rules"]["tiers"].reverse()
        self.assertTrue(review_promotion(plan, reply(plan)))
        plan = approved("LADDER")
        plan["rules"]["replace_activity"] = "A2"
        self.assertTrue(review_promotion(plan, reply(plan)))

    def test_sale_detects_changes_in_price_and_original_banners(self):
        plan = approved("SALE")
        actual = reply(plan)
        actual["products"][0]["banners"].remove("旧")
        actual["products"][1]["current_price"] = "24.99"
        self.assertEqual(len(review_promotion(plan, actual)), 2)
        for row in (dict(plu="0002"), dict(current_price=19.90), dict(banners=None), dict(status="仓库中")):
            actual = reply(plan)
            actual["products"][0].update(row)
            self.assertTrue(review_promotion(plan, actual))

    def test_even_hidden_navigation_requires_exact_landing(self):
        plan = approved("SALE")
        for change in (dict(landing_codes=["0002"]), dict(landing_codes=["0001", "0001"]),
                       dict(landing_codes=[]), dict(zone="其他专区"), dict(banner="男装"),
                       dict(title="其他"), dict(visible=0), dict(visible=True), dict(image_ref="其他图"),
                       dict(link=plan["navigation"][2]["link"])):
            actual = reply(plan)
            actual["navigation"][1].update(change)
            self.assertTrue(review_promotion(plan, actual), change)

    def test_approved_link_cannot_point_to_an_unrelated_or_ambiguous_property(self):
        for suffix in ("123-1", "123-4", "134-3", "123-3&propIds=123-4", "123-3#other"):
            plan = approved("SALE")
            menu = plan["navigation"][1]
            menu["link"] = menu["link"].replace("123-3", suffix)
            self.assertTrue(review_promotion(plan, reply(plan)))
        for change in (dict(id="1"), dict(name="旧"), dict(id=None)):
            plan = approved("SALE")
            plan["values"][2].update(change)
            self.assertTrue(review_promotion(plan, reply(plan)))
