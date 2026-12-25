"""Exercise the approved promotion contract in memory, without issuing receipts."""
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
import tempfile
import unittest

import check_acceptance as checker
from check_governance import DEMO, archived_reference


ROOT = Path(__file__).resolve().parent.parent


class PromotionScopeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Feed the unchanged checker its original inputs without restoring the
        # historical design to the public product tree or issuing a receipt.
        task = Path("governance/afhco-acceptance")
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for name in (task / "REQUIREMENTS.md", task / "ACCEPTANCE.yaml", Path("UI.md")):
                path = checker.relative(ROOT, name.as_posix())
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_bytes(path.read_bytes())
            (root / DEMO).parent.mkdir(parents=True)
            (root / DEMO).write_bytes(archived_reference(ROOT, DEMO))
            cls.plan, _, _ = checker.contract(root, root / task / "ACCEPTANCE.yaml")
        cls.cases = {case["id"]: case for case in cls.plan["cases"]}

    def test_existing_evidence_and_reviews_still_required(self):
        self.assertEqual(set(self.cases), {
            "ENTRY", "SCHEDULE", "NOTICE", "HISTORY", "POPUP", "VERDICT",
            "RULES", "EXEC", "HCO", "AF", "LAYOUT",
        })
        self.assertTrue(self.plan["technical_review"])
        self.assertEqual(self.plan["environment"], "SHANGHAI_SIT")
        for name, case in self.cases.items():
            required = {"screenshot"}
            if name not in {"ENTRY", "POPUP", "LAYOUT"}:
                required.add("record")
            self.assertEqual(set(case["proof"]), required, name)
        self.assertFalse(self.cases["VERDICT"]["expect"]["green_with_issues"])

    def test_only_participation_and_time_evidence_satisfies_rules(self):
        facts = dict.fromkeys((
            "brand_full_kic_dedup", "two_columns_without_price_filter",
            "missing_and_extra_identified", "multiple_windows_preserved",
            "promotion_start_and_end_checked", "overlap_checked_without_expected_time",
            "reviewing_active_scheduled_checked", "inactive_and_shipping_excluded",
            "same_store_distinct_activities", "discount_discount_detected",
            "reduction_reduction_detected", "discount_reduction_detected",
            "gift_overlap_detected", "activity_pair_window_and_kics_visible",
            "overlap_not_conflict", "uncertainty_explicit",
        ), True)
        facts.update(price_checked=False, nonparticipants_counted_as_time_errors=False,
                     consecutive_windows_flagged=False, disjoint_products_flagged=False,
                     stacking_assumed=False, incomplete_reported_clear=False)
        with redirect_stdout(StringIO()):
            other_cases = checker.evaluate(self.plan, {"RULES": facts})
            self.assertEqual(set(other_cases), set(self.cases) - {"RULES"})
            for name, value in facts.items():
                with self.subTest(field=name):
                    missing = facts.copy()
                    del missing[name]
                    self.assertIn("RULES", checker.evaluate(self.plan, {"RULES": missing}))
                    self.assertIn("RULES", checker.evaluate(self.plan, {"RULES": {**facts, name: not value}}))
            for obsolete in ("tag_validity_verified", "rule_evidence_complete"):
                with self.assertRaises(ValueError):
                    checker.evaluate(self.plan, {"RULES": {**facts, obsolete: True}})

    def test_task_progress_stays_in_portal_and_connection_in_popup(self):
        portal = dict(split_list=False, same_execution=True, old_history_visible=True,
                      filters_work=True, stages_visible=True, todo_visible=True,
                      history_entry_reachable=True)
        popup = dict(aligned_with_design=True, connection_visible=True,
                     platform_page_distinct=True, login_distinct=True,
                     installed_version_visible=True, update_prompt_visible=True,
                     duplicate_task_ui=False, actions_clear=True)
        with redirect_stdout(StringIO()):
            for case, facts in (("HISTORY", portal), ("POPUP", popup)):
                self.assertEqual(self.cases[case]["expect"], facts)
                self.assertNotIn(case, checker.evaluate(self.plan, {case: facts}))
                for key, expected in facts.items():
                    with self.subTest(case=case, field=key):
                        partial = facts.copy()
                        del partial[key]
                        self.assertIn(case, checker.evaluate(self.plan, {case: partial}))
                        partial[key] = not expected
                        self.assertIn(case, checker.evaluate(self.plan, {case: partial}))
            with self.assertRaises(ValueError):
                checker.evaluate(self.plan, {"POPUP": dict(popup, stages_visible=True)})

    def test_deferred_tag_is_not_a_failure_but_current_only_selection_is(self):
        with tempfile.TemporaryDirectory() as directory, redirect_stdout(StringIO()):
            root = Path(directory)
            report = root / "frontend/frontend/src/workspace/AnfJobHistory.tsx"
            report.parent.mkdir(parents=True)
            report.write_text("展示标签的独立有效期待确认。{overlaps.length > 0", encoding="utf-8")
            self.assertNotIn("RULES", checker.known_regressions(root, self.plan))
            script = root / "frontend/anf-extension/extension/review.js"
            script.parent.mkdir(parents=True)
            original = """    const active = rows.filter(row => row.status === 2 && row.finalStatus === 6);
    const selected = active.find(row => row.bizId === activityId);
    if (!selected) throw new Error('当前店铺没有找到生效中的目标活动，请核对活动编号和状态。');
    const target = promotion(selected, data);
    const peers = active.filter(row => row !== selected &&
      row.beginTime <= selected.endTime && row.endTime >= selected.beginTime);"""
            script.write_text(original, encoding="utf-8")
            self.assertIn("RULES", checker.known_regressions(root, self.plan))
            revised = original.replace("peers = active.filter", "peers = rows.filter(eligible).filter")
            script.write_text(revised, encoding="utf-8")
            self.assertNotIn("RULES", checker.known_regressions(root, self.plan))
