"""P3 task → isolated merchant → independently injected P4 read-back."""

from base64 import b64encode
from unittest import TestCase

from p3.api import BAPE_BRAND
from p3.coupon_tasks import CouponTasks
from p3.promotion_workbook import read_workbook
from p3.validation import PreviewError
from p3.workbook_tests.isolated_merchant import Merchant
from p3.workbook_tests.test_coupon_tasks import Workspace
from p3.workbook_tests.test_promotion_workbook import _mutate, _set, sample
from p4.promotion_review import review_promotion


def _new_coupon(book):
    _set(book, 活动操作="新建", 原活动编号="", 原清单版本="", 原商品总数="")
    book["原清单"].delete_rows(2, 2)


def _sheet_rows(sheet):
    rows = sheet.iter_rows()
    headers = [c.value for c in next(rows)]
    for row in rows:
        yield dict(zip(headers, row))


def _missing_banner(book):
    labels = book["标签对照"]
    for row in _sheet_rows(labels):
        if row["标签名称"].value == "5折男上装":
            labels.delete_rows(row["标签名称"].row)
            break
    for row in _sheet_rows(book["参活商品"]):
        cell = row["原标签"]
        if cell.value:
            cell.value = ",".join(tag for tag in cell.value.split(",") if tag != "5折男上装")


def _unchanged_price(book):
    for row in _sheet_rows(book["参活商品"]):
        row["原售价"].value = row["目标售价"].value


class IsolatedPromotionTests(TestCase):
    def call(self, operation, *, employee="owner", **body):
        return self.bridge.handle(dict(kind=self.kind, operation=operation, **body), employee)

    def start(self, kind="COUPON", *, new=False, missing_tag=False, same_price=False):
        self.kind = kind
        raw = sample("BAPE", BAPE_BRAND, kind)
        if new:
            raw = _mutate(raw, _new_coupon)
        if missing_tag:
            raw = _mutate(raw, _missing_banner)
        if same_price:
            raw = _mutate(raw, _unchanged_price)
        seed = read_workbook(raw, "BAPE", BAPE_BRAND, kind)
        self.merchant = Merchant(seed)
        self.bridge = CouponTasks(Workspace(), "123", reviewer=review_promotion, isolated=True)
        self.state = self.call("prepare", request_id="a" * 32, file_base64=b64encode(raw).decode())
        self.task = self.state["task_id"]
        self.assertEqual(self.state["phase"], "collect")

    def claim(self):
        return self.call("claim", task_id=self.task, revision=self.state["revision"])

    def report(self, lease, observation):
        self.call("report", task_id=self.task, revision=lease["revision"],
                  ticket=lease["ticket"], observation=observation)
        self.state = self.call("task", task_id=self.task)

    def collect(self):
        lease = self.claim()
        self.assertEqual(lease["command"]["action"], "collect")
        self.report(lease, self.merchant.handle(lease["command"]))
        self.assertEqual(self.state["phase"], "preview")

    def approval(self):
        return dict(task_id=self.task, revision=self.state["revision"],
                    preview_sha256=self.state["preview"]["preview_sha256"])

    def confirm(self):
        self.assertTrue(self.state["can_execute"])
        self.state = self.call("confirm", **self.approval())
        self.assertEqual(self.state["phase"], "running")

    def execute(self, *, alter_import=False, before_review=None):
        # Lose every write response, then resolve it using only the original receipt.
        for _ in range(24):
            phase = self.state["phase"]
            if phase == "preview":
                self.confirm()
            elif phase == "collect":
                self.collect()
            elif phase in ("running", "review", "uncertain"):
                lease = self.claim()
                order = lease["command"]
                self.assertEqual(order["action"], {"running": "apply", "review": "verify",
                                                   "uncertain": "reconcile"}[phase])
                if phase == "review" and before_review:
                    before_review(self.merchant)
                reply = self.merchant.handle(order)
                self.assertEqual(reply["state"], "ready")
                if phase == "running":
                    self.assertEqual(self.merchant.handle(order), reply)
                    reply = {"state": "unknown"}
                elif phase == "review" and alter_import:
                    reply["actual"]["import_result"]["codes"][0] = "9999"
                self.report(lease, reply)
            else:
                return phase
        self.fail("The task did not reach a terminal state")

    def test_new_and_replaced_coupon_and_ladder(self):
        for kind in ("COUPON", "LADDER"):
            for new in (True, False):
                with self.subTest(kind=kind, new=new):
                    self.start(kind, new=new)
                    self.assertEqual(self.execute(), "passed")
                    self.assertEqual(self.merchant.completed, ["coupon", "goods", "qr"])
                    self.assertEqual(self.merchant.activity_id == "活动01", not new)
                    self.assertEqual(self.merchant.imports["goods"]["codes"], ["0001", "0002"])
                    self.assertEqual(self.merchant.qr["activity_id"], self.merchant.activity_id)
                    self.assertEqual(self.merchant.qr["distribution"], "PRIVATE_QR")
                    if not new:
                        self.assertEqual(self.merchant.qr["target"], "/pages/coupon/claim?id=%E6%B4%BB%E5%8A%A801")
                    self.assertEqual(self.state["differences"], [])

    def test_sale_import_and_navigation_with_and_without_new_attributes(self):
        for missing in (True, False):
            with self.subTest(missing_tag=missing):
                self.start("SALE", missing_tag=missing)
                self.assertEqual(self.execute(), "passed")
                steps = ["attributes"] if missing else []
                self.assertEqual(self.merchant.completed, [*steps, "banners", "prices", "navigation", "display"])
                self.assertEqual(self.merchant.snapshot["products"][0]["banners"][0], "旧")
                self.assertEqual(self.merchant.snapshot["products"][0]["current_price"], "99.00")
                self.assertEqual([m["visible"] for m in self.merchant.snapshot["navigation"]], [True, False])

    def test_actual_import_rows_are_independent_of_the_full_target_list(self):
        self.start("SALE")
        self.assertEqual(self.execute(), "passed")
        imports = self.merchant.imports
        self.assertNotEqual(imports["banners"]["batch_id"], imports["prices"]["batch_id"])
        self.assertEqual(imports["banners"]["codes"], ["0001", "0002"])
        self.assertEqual(imports["prices"]["codes"], ["0001", "0003"])
        self.assertNotIn("0004", imports["prices"]["codes"])

    def test_price_step_without_changes_keeps_empty_import_and_reads_full_sale_scope(self):
        self.start("SALE", same_price=True)
        self.assertEqual(self.execute(), "passed")
        self.assertEqual(self.merchant.imports["prices"]["codes"], [])
        actual = self.merchant._verify()["actual"]
        self.assertEqual(actual["import_result"]["codes"], ["0001", "0002", "0003", "0004"])

    def test_missing_import_or_qr_record_blocks_success_despite_unchanged_rules_and_final_goods(self):
        for kind, disturb in (
                ("COUPON", lambda m: m.imports.clear()),
                ("LADDER", lambda m: setattr(m, "qr", None)),
                ("COUPON", lambda m: m.qr.update(target="/pages/coupon/claim?id=other")),
                ("SALE", lambda m: m.imports["prices"].update(codes=["0001", "0002"])),
                ("SALE", lambda m: m.imports["banners"].update(batch_id=m.imports["prices"]["batch_id"]))):
            with self.subTest(kind=kind):
                self.start(kind)
                self.assertEqual(self.execute(before_review=disturb), "differences")
                self.assertTrue(self.state["differences"])

    def test_equal_count_different_import_is_never_a_pass(self):
        for kind in ("COUPON", "LADDER", "SALE"):
            with self.subTest(kind=kind):
                self.start(kind)
                self.assertEqual(self.execute(alter_import=True), "differences")
                self.assertTrue(self.state["differences"])
                self.assertFalse(self.state["can_execute"])

    def test_login_retry_requires_explicit_proof_of_non_acceptance_and_uses_original_key(self):
        self.start()
        self.collect()
        self.confirm()
        self.merchant.reject_login_once = True
        original = self.claim()
        key = original["command"]["key"]
        refusal = self.merchant.handle(original["command"])
        self.assertEqual(refusal, {"state": "login"})
        self.report(original, refusal)
        self.assertEqual(self.state["phase"], "uncertain")
        lookup = self.claim()
        order = lookup["command"]
        self.assertEqual((order["action"], order["key"]), ("reconcile", key))
        self.assertEqual(self.merchant.handle(order | {"key": "0" * 64}), {"state": "unknown"})
        proof = self.merchant.handle(order)
        self.assertEqual(proof, dict(state="not_accepted", store_id="123", key=key, version="V1", in_flight=False))
        for change in (dict(key="0" * 64), dict(store_id="other"), dict(version="V2"), dict(in_flight=True)):
            with self.assertRaises(PreviewError):
                self.report(lookup, proof | change)
        self.assertEqual(self.merchant.completed, [])
        self.report(lookup, proof)
        self.assertEqual(self.state["phase"], "running")
        retry = self.claim()
        self.assertEqual((retry["command"]["action"], retry["command"]["key"]), ("apply", key))
        result = self.merchant.handle(retry["command"])
        self.assertEqual(result["state"], "ready")
        self.assertEqual(self.merchant.handle(order), result)
        self.report(retry, result)
        self.assertEqual(self.execute(), "passed")
        self.assertEqual(self.merchant.completed, ["coupon", "goods", "qr"])

    def test_expired_login_rejection_cannot_prove_non_acceptance_after_merchant_version_changes(self):
        self.start()
        self.collect()
        self.confirm()
        self.merchant.reject_login_once = True
        original = self.claim()
        self.report(original, self.merchant.handle(original["command"]))
        self.merchant.version = "V9"
        lookup = self.claim()
        self.assertEqual(lookup["command"]["action"], "reconcile")
        reply = self.merchant.handle(lookup["command"])
        self.assertEqual(reply, {"state": "unknown"})
        self.report(lookup, reply)
        self.assertEqual(self.state["phase"], "uncertain")
        self.assertEqual(self.merchant.completed, [])

    def test_stale_merchant_version_and_unresolved_receipt_cannot_repeat_the_write(self):
        self.start()
        self.collect()
        self.confirm()
        self.merchant.version = "V9"
        lease = self.claim()
        self.assertEqual(self.merchant.handle(lease["command"]), {"state": "mismatch"})
        self.report(lease, {"state": "unknown"})
        for _ in range(2):
            self.assertEqual(self.state["phase"], "uncertain")
            lookup = self.claim()
            self.assertEqual(lookup["command"]["action"], "reconcile")
            self.assertEqual(lookup["command"]["key"], lease["command"]["key"])
            result = self.merchant.handle(lookup["command"])
            self.assertEqual(result, {"state": "unknown"})
            self.report(lookup, result)
        self.assertEqual(self.merchant.completed, [])

    def test_replaced_baseline_rejects_changed_original_version(self):
        self.start()
        self.merchant.snapshot["previous"]["version"] = "V9"
        lease = self.claim()
        with self.assertRaises(PreviewError):
            self.report(lease, self.merchant.handle(lease["command"]))
        self.assertEqual(self.call("task", task_id=self.task)["phase"], "collect")
        self.assertEqual(self.merchant.completed, [])

    def test_confirmation_is_bound_to_employee_revision_and_digest(self):
        self.start()
        self.collect()
        approval = self.approval()
        for change in (dict(employee="other"), dict(revision=approval["revision"] - 1),
                       dict(preview_sha256="0" * 64)):
            with self.assertRaises(PreviewError):
                self.call("confirm", **(approval | change))
        self.confirm()
        for attempt in (approval, self.approval()):
            with self.assertRaises(PreviewError):
                self.call("confirm", **attempt)
        self.assertEqual(self.merchant.completed, [])

    def test_wrong_receipt_ticket_and_batch_preserve_original_command(self):
        self.start()
        self.collect()
        self.confirm()
        first = self.claim()
        self.report(first, self.merchant.handle(first["command"]))
        second = self.claim()
        receipt = self.merchant.handle(second["command"])
        with self.assertRaises(PreviewError):
            self.report(second | dict(ticket=first["ticket"]), receipt)
        with self.assertRaises(PreviewError):
            self.report(second, receipt | dict(batch_id="unrelated"))
        self.state = self.call("task", task_id=self.task)
        self.assertEqual(self.state["phase"], "uncertain")
        lookup = self.claim()
        self.assertEqual(lookup["command"]["action"], "reconcile")
        self.assertEqual(self.merchant.handle(lookup["command"]), receipt)
        self.report(lookup, receipt)
        self.assertEqual(self.merchant.completed, ["coupon", "goods"])


    def test_never_delete_unrelated_navigation(self):
        self.start("SALE")
        snapshot = self.merchant.snapshot
        # A valid pre-existing navigation group must not disappear in a full replacement.
        snapshot["values"].append({"name":"其它分区","id":"6"})
        snapshot["navigation"].append({"zone":"其它分区","banner":"其它分区","title":"其它分区",
            "visible":True,"image_ref":"原图","link":"/pages/plp/plp?title=other&propIds=123-6"})
        def omit(book):
            _set(book, 原导航数量=None)
            book["原导航"].delete_rows(2, 1)
        raw = _mutate(sample("BAPE", BAPE_BRAND, "SALE"), omit)
        self.state = self.call("prepare", request_id="b"*32, file_base64=b64encode(raw).decode())
        self.task = self.state["task_id"]
        lease = self.claim()
        self.report(lease, self.merchant.handle(lease["command"]))
        self.assertEqual(self.state["phase"], "blocked")
        self.assertIn("UNRELATED_NAVIGATION", [i["reason"] for i in self.state["preview"]["issues"]])
        self.assertFalse(self.state["can_execute"])
        self.assertFalse(self.merchant.completed)

    def test_original_values_are_preconditions(self):
        for name in ("current_price","banners","link"):
            with self.subTest(name=name):
                self.start("SALE")
                snapshot = self.merchant.snapshot
                if name=="link":
                    snapshot["navigation"][0]["link"] = "/pages/plp/plp?title=other&propIds=123-5"
                else:
                    snapshot["products"][0][name] = "123" if name=="current_price" else []
                lease = self.claim()
                with self.assertRaises(PreviewError) as error:
                    self.report(lease, self.merchant.handle(lease["command"]))
                self.assertEqual(error.exception.code, "BASELINE_CHANGED")
                self.assertFalse(self.merchant.completed)
