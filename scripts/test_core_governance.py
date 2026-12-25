"""Exercise scope checks with a real Git index, independent of the caller's checkout."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import core_governance as checker
from core_governance import CATALOG, check_delta, check_scope, validate_catalog


ROOT = Path(__file__).resolve().parents[1]
CORE = "backend/internal/core/jobs.go"
JOINT, = (name for name, scopes in checker.BRANDS.items() if len(scopes) == 2)
FIRST, SECOND = sorted(checker.BRANDS[JOINT])
OTHER, THIRD, *_ = sorted(name for name in checker.BRANDS if name != JOINT)
BRANCH = "brand/" + JOINT
LEGACY = 'package core\nfunc old(brand string) bool { return brand == "' + FIRST.upper() + '" }\n'
SPECIAL = 'func extra(shop string) bool { return shop == "22" }\n'


class CatalogTests(unittest.TestCase):
    def test_actual_checkout_includes_both_scopes(self):
        scopes = validate_catalog(ROOT)
        self.assertEqual(scopes, {"core", "project", "plugin"}.union(*checker.BRANDS.values()))
        self.assertEqual((len(checker.BRANDS), len(scopes)), (8, 12))
        self.assertNotIn(JOINT, scopes)
        self.assertTrue({FIRST, SECOND}.issubset(scopes))

    def test_original_trees_are_pinned_and_joint_scope_stays_together(self):
        self.assertEqual(len(checker.RETAINED_TREES), 3)
        self.assertTrue({FIRST, SECOND} <= checker.retained_scopes())
        for replacement in (checker.RETAINED_TREES[:-1], ("0" * 40,) + checker.RETAINED_TREES[1:]):
            with patch.object(checker, "RETAINED_TREES", replacement):
                with self.assertRaisesRegex(ValueError, "原件目录"):
                    checker.retained_scopes()

    def test_missing_or_substituted_entries_fail(self):
        source = (ROOT / CATALOG).read_text(encoding="utf-8")
        data = json.loads(source)
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            paths = [data["agent"], data["memory"], data["catalog"],
                     *data["consumers"].values(), *data["smoke"].values()]
            for pair in data["capabilities"].values():
                paths.extend(pair)
            for item in set(paths) | {"README.md"}:
                target = root / item
                self.assertTrue(target.resolve().is_relative_to(root))
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text("fixture\n", encoding="utf-8")
            catalog = root / CATALOG
            catalog.parent.mkdir(exist_ok=True)
            catalog.write_text(source, encoding="utf-8")
            validate_catalog(root)
            for field, key, replacement in [
                ("retained_trees", 1, "0" * 40),
                ("coverage", "commit", None),
                ("coverage", "commit", checker.EXTRACTION),
                ("coverage", "path", "AGENTS.md"),
                ("coverage", "sha256", "0" * 64),
                ("capabilities", "identity", data["capabilities"]["files"]),
                ("consumers", "p4", "README.md"),
                ("consumers", "p4", "functions/missing.py"),
                ("consumers", "plugin", "../AGENTS.md"),
            ]:
                with self.subTest(field=field, key=key, replacement=replacement):
                    changed = json.loads(source)
                    mapping = changed[field]
                    if replacement is None:
                        del mapping[key]
                    else:
                        mapping[key] = replacement
                    catalog.write_text(json.dumps(changed), encoding="utf-8")
                    with self.assertRaises(ValueError):
                        validate_catalog(root)

    def test_cannot_delete_or_redirect_a_registered_scope(self):
        for key, replacement in ((FIRST, None), (SECOND, None), (SECOND, "AGENTS.md"),
                                 (SECOND, checker.HISTORY["brands"][OTHER][OTHER])):
            data = checker._coverage()
            group = data["brands"][JOINT]
            if replacement is None:
                del group[key]
            else:
                group[key] = replacement
            with patch.object(checker, "_original", return_value=json.dumps(data).encode()):
                with self.assertRaisesRegex(ValueError, "历史登记"):
                    validate_catalog(ROOT)

    def test_missing_historical_smoke_file_is_not_a_skip(self):
        original = checker._original
        target = checker.HISTORY["brands"][JOINT][SECOND]

        def incomplete(path):
            if path == target:
                raise ValueError("missing smoke")
            return original(path)

        with patch.object(checker, "_original", side_effect=incomplete):
            with self.assertRaisesRegex(ValueError, "missing smoke"):
                validate_catalog(ROOT)

    def test_no_cleanup_by_spoofing_branch_or_swapping_base(self):
        for branch, base in (("codex/feature", checker.REFERENCE),
                             (checker.CLEANUP_BRANCH, checker.EXTRACTION)):
            with self.assertRaisesRegex(ValueError, "仅限固定主线"):
                checker._check_extraction(ROOT, branch, base)
        with patch.object(checker, "_git", return_value="codex/feature"):
            with self.assertRaisesRegex(ValueError, "实际工作分支"):
                checker._check_extraction(ROOT, checker.CLEANUP_BRANCH, checker.REFERENCE)

    def test_even_cleanup_may_not_edit_sdk_or_mix_new_project_work(self):
        for changes in ({"sdk/core/client.go"}, {"backend/docs/openapi.json"},
                        {"brands/" + FIRST + "/a", "brands/" + OTHER + "/b"}):
            with self.assertRaises(ValueError):
                check_scope(checker.CLEANUP_BRANCH, changes, cleanup=True)

    def test_profile_batch_matches_only_the_reviewed_originals(self):
        from check_delivery_source import tree
        before, after = tree(checker.PROFILE_BASE), tree(checker.PROFILE_SOURCE)
        checker._check_profile_batch(before, after)
        changed = sorted(p for p in before if before[p] != after.get(p))
        self.assertEqual(len(changed), 10)
        first, second = changed[:2]
        extra = "functions/extra.py"
        for old, new in (
            (before, {**after, extra: after[first]}),
            (before, {k: v for k, v in after.items() if k != first}),
            (before, {**after, first: ("100755", after[first][1])}),
            (before, {**after, first: before[first]}),
            ({**before, first: before[second]}, after),
            ({**before, extra: before[first]}, {**after, first: before[first], extra: after[first]}),
            (before, {**after, "sdk/extra.py": after[first]}),
        ):
            with self.assertRaises(ValueError):
                checker._check_profile_batch(old, new)

    def test_profile_batch_is_not_a_general_exception(self):
        check_scope(checker.CLEANUP_BRANCH, checker.PROFILE_CHECKS, cleanup=True)
        for path in ("functions/p4/pilot.py", "functions/functions_listener.py",
                     "backend/cmd/openapi/main.go", "sdk/entry.py"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                check_scope(checker.CLEANUP_BRANCH, {path}, cleanup=True)

    def test_plugin_split_preserves_the_whole_original_and_only_the_approved_paths(self):
        from check_delivery_source import tree
        history, before, after = map(tree, (checker.REFERENCE, checker.PLUGIN_BASE, checker.PLUGIN_SOURCE))
        removed = checker._check_plugin_batch(history, before, after)
        self.assertEqual(len(removed), 84)
        self.assertEqual(sum(p.startswith(checker.EXT) for p in removed), 79)
        self.assertFalse(any(p.startswith(checker.EXT) for p in after))
        self.assertEqual({p for p in before if p.startswith(checker.PUBLIC_PLUGIN)},
                         {p for p in after if p.startswith(checker.PUBLIC_PLUGIN)})
        self.assertTrue(all(history[p] == before[p] for p in removed))
        first = sorted(removed)[0]
        public = checker.CONSUMERS["plugin"]
        doc = "docs/PLATFORM.md"
        for old, new in (
            ({k: v for k, v in history.items() if k != first}, after),
            ({**history, first: before[public]}, after),
            (history, {**after, first: before[first]}),
            (history, {**after, "frontend/archive/entry.js": before[first]}),
            (history, {**after, public: before[first]}),
            (history, {**after, doc: before[doc]}),
            (history, {**after, doc: ("120000", after[doc][1])}),
            (history, {**{k: v for k, v in after.items() if k != public}, first: before[first]}),
        ):
            with self.assertRaises(ValueError):
                checker._check_plugin_batch(old, before, new)

    def test_plugin_split_never_grants_ongoing_write_access(self):
        for path in (checker.HISTORY["consumers"]["plugin"], checker.CONSUMERS["plugin"],
                     "frontend/tools/package-review-extension.py", "sdk/plugin/src/index.mjs"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                check_scope(checker.CLEANUP_BRANCH, {path}, cleanup=True)

    def test_desktop_archive_preserves_history_and_refuses_partial_removal(self):
        from check_delivery_source import tree
        history, before, after = map(tree, (checker.REFERENCE, checker.DESKTOP_BASE, checker.DESKTOP_SOURCE))
        removed = checker._check_desktop_batch(history, before, after)
        self.assertEqual(len(removed), 128)
        self.assertEqual(len([p for p in removed if p.startswith("employee-agent/")]), 114)
        self.assertEqual({p for p in removed if history[p] != before[p]}, {"employee-agent/README.md"})
        self.assertFalse(any(p.startswith("employee-agent/") for p in after))
        entry = "employee-agent/build.py"
        doc = "employee-agent/README.md"
        manifest = checker.CONSUMERS["plugin"]
        test = "functions/p4/tests/test_web_toolkits.py"
        for original, current in (
            ({k: v for k, v in history.items() if k != entry}, after),
            ({**history, doc: before[doc]}, after),
            ({**history, entry: before[manifest]}, after),
            (history, {**after, entry: before[entry]}),
            (history, {**after, "employee-agent/other.py": before[entry]}),
            (history, {**after, test: before[test]}),
            (history, {**after, test: ("100755", after[test][1])}),
            (history, {**after, manifest: before[entry]}),
            (history, {**after, "sdk/plugin/index.mjs": before[entry]}),
            (history, {**{k: v for k, v in after.items() if k != manifest}, entry: before[entry]}),
        ):
            with self.assertRaises(ValueError):
                checker._check_desktop_batch(original, before, current)

    def test_desktop_archive_does_not_authorize_later_edits(self):
        for path in ("employee-agent/build.py", "frontend/tools/verify-employee-client.py",
                     "functions/delivery/p4/package-pilot-desktop.py", "functions/delivery/p4/runtime/SHA256SUMS",
                     "frontend/deploy/nginx.conf", checker.CONSUMERS["plugin"]):
            with self.subTest(path=path), self.assertRaises(ValueError):
                check_scope(checker.CLEANUP_BRANCH, {path}, cleanup=True)

    def test_tool_split_requires_both_complete_snapshots_and_same_output(self):
        from check_delivery_source import tree
        history, before, after = map(tree, (checker.REFERENCE, checker.TOOL_BASE, checker.TOOL_SOURCE))
        changed = checker._check_tool_split(history, before, after)
        self.assertEqual(len(changed), 391)
        archived = before.keys() - after.keys()
        tools = {p for p in archived if p.startswith('functions/p4/tools/')}
        self.assertEqual(len(tools), 372)
        self.assertEqual(len({p.split('/')[3] for p in tools}), 6)
        doc, = (p for p in tools if before[p] != history[p])
        sample = min(tools)
        shell = 'functions/p4/cli.py'
        for old, new in (
            ({k: v for k, v in history.items() if k != sample}, after),
            ({**history, doc: before[doc]}, after),
            (history, {**after, sample: before[sample]}),
            (history, {**after, shell: before[shell]}),
            (history, {**after, shell: ('100755', after[shell][1])}),
            (history, {**after, shell: before[sample]}),
            (history, {**after, 'functions/p4/tools/new.py': before[sample]}),
            (history, {**after, 'functions/Dockerfile.integration': before[sample]}),
            (history, {**after, CORE: before[sample]}),
        ):
            with self.assertRaises(ValueError):
                checker._check_tool_split(old, before, new)

    def test_tool_split_never_permits_a_later_restore_in_the_cleaning_branch(self):
        for path in ('functions/p4/tools/extra.py', 'functions/p4/cli.py', 'functions/Dockerfile',
                     'functions/delivery/p4/container-entrypoint.sh', 'functions/Dockerfile.integration'):
            with self.subTest(path=path), self.assertRaises(ValueError):
                check_scope(checker.CLEANUP_BRANCH, {path}, cleanup=True)

    def test_service_split_keeps_the_originals_and_the_exact_coordinator(self):
        from check_delivery_source import tree
        history, catalog, before, after = map(tree, (
            checker.REFERENCE, checker.COVERAGE["commit"], checker.SERVICE_BASE, checker.SERVICE_SOURCE))
        verified = checker._check_service_split(history, catalog, before, after)
        old = "functions/p4/pilot.py"
        current = checker.CONSUMERS["p4"]
        self.assertEqual(current, "functions/p4/platform.py")
        self.assertNotIn(old, after)
        self.assertIn(current, after)
        self.assertIn(history[old][1], verified)
        self.assertIn(before[old][1], verified)
        self.assertIn(catalog[CATALOG][1], verified)
        self.assertEqual(len(before.keys() - after.keys()), 206)
        for original, source, staged, candidate in (
            ({p: v for p, v in history.items() if p != old}, catalog, before, after),
            (history, {**catalog, CATALOG: after[CATALOG]}, before, after),
            (history, catalog, {**before, old: history[old]}, after),
            (history, catalog, before, {**after, old: before[old]}),
            (history, catalog, before, {**after, current: before[current]}),
            (history, catalog, before, {**after, current: ("100755", after[current][1])}),
            (history, catalog, before, {**after, "functions/p4/new.py": before[old]}),
            (history, catalog, before, {**after, CATALOG: before[CATALOG]}),
            (history, catalog, before, {**after, CORE: before[old]}),
        ):
            with self.assertRaises(ValueError):
                checker._check_service_split(original, source, staged, candidate)

    def test_service_split_is_not_permission_to_change_project_files(self):
        for path in ("functions/p4/pilot.py", checker.CONSUMERS["p4"],
                     "functions/p4/file_archive.py", "functions/scripts/check-local.py",
                     "frontend/tools/workstation-preview/workstation-preview.mjs"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                check_scope(checker.CLEANUP_BRANCH, {path}, cleanup=True)

    def test_daily_split_locks_originals_and_shared_outputs(self):
        from check_delivery_source import tree
        history, catalog, before, after = map(tree, (
            checker.REFERENCE, checker.COVERAGE["commit"], checker.DAILY_BASE, checker.DAILY_SOURCE))
        verified = checker._check_daily_split(history, catalog, before, after)
        old = "frontend/tools/workstation-preview/daily-preview.mjs"
        current = checker.CONSUMERS["p1"]
        inventory = "docs/SDK-INVENTORY.md"
        shared = "functions/p1_platform/excel/engine.py"
        self.assertNotIn(old, after)
        self.assertNotIn(shared, before)
        self.assertIn(history[old][1], verified)
        self.assertIn(catalog[inventory][1], verified)
        self.assertIn(before[current][1], verified)
        self.assertEqual(len(before.keys() - after.keys()), 142)
        for original, source, staged, candidate in (
            ({p: v for p, v in history.items() if p != old}, catalog, before, after),
            (history, {**catalog, inventory: after[inventory]}, before, after),
            (history, catalog, {**before, old: before[current]}, after),
            (history, catalog, before, {**after, old: before[old]}),
            (history, catalog, before, {**after, current: before[current]}),
            (history, catalog, before, {**after, shared: ("100755", after[shared][1])}),
            (history, catalog, before, {**after, shared: before[old]}),
            (history, catalog, before, {**after, "sdk/new.py": before[old]}),
            (history, catalog, before, {**after, CORE: before[old]}),
        ):
            with self.assertRaises(ValueError):
                checker._check_daily_split(original, source, staged, candidate)

    def test_daily_split_does_not_grant_ongoing_write_access(self):
        for path in (checker.CONSUMERS["p1"], "functions/p1_platform/values.py",
                     "frontend/tools/workstation-preview/workstation-preview.mjs",
                     "functions/scripts/check-local.py", "scripts/check_boundaries.py"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                check_scope(checker.CLEANUP_BRANCH, {path}, cleanup=True)

    def test_summary_fix_locks_both_the_handler_and_its_regression(self):
        from check_delivery_source import tree
        before, after = map(tree, (checker.SUMMARY_BASE, checker.SUMMARY_SOURCE))
        self.assertEqual(len(checker._check_summary_fix(before, after)), 2)
        other = after[checker.CONSUMERS["p1"]]
        for name in ("frontend/tools/workstation-preview/workstation-preview.mjs",
                     "frontend/tools/workstation-review-roles.test.mjs"):
            for candidate in ({**after, name: before[name]}, {**after, name: other},
                              {p: v for p, v in after.items() if p != name}):
                with self.assertRaises(ValueError):
                    checker._check_summary_fix(before, candidate)
        with self.assertRaises(ValueError):
            checker._check_summary_fix(before, {**after, "sdk/new.py": other})

    def test_report_retirement_locks_authorization_and_both_originals(self):
        from check_delivery_source import tree
        history, before, after = map(tree, (checker.REFERENCE, checker.REPORT_BASE, checker.REPORT_SOURCE))
        verified = checker._check_report_retirement(history, before, after)
        old = "backend/internal/core/employee_daily_gateway.go"
        shared = "backend/internal/core/task_workspace.go"
        tests = "backend/internal/core/retired_report_test.go"
        doc = "docs/PLATFORM.md"
        self.assertIn(history[doc][1], verified)
        self.assertIn(before[doc][1], verified)
        self.assertNotIn(old, after)
        self.assertIn(before[old][1], verified)
        for original, staged, result in (
            ({p: v for p, v in history.items() if p != old}, before, after),
            ({**history, doc: before[doc]}, before, after),
            (history, {**before, doc: history[doc]}, after),
            (history, before, {**after, old: before[old]}),
            (history, before, {**after, shared: before[shared]}),
            (history, before, {**after, tests: ("100755", after[tests][1])}),
            (history, before, {p: v for p, v in after.items() if p != tests}),
            (history, before, {**after, "sdk/new.js": before[old]}),
        ):
            with self.assertRaises(ValueError):
                checker._check_report_retirement(original, staged, result)
        for path in (old, shared, tests):
            with self.assertRaises(ValueError):
                check_scope(checker.CLEANUP_BRANCH, {path}, cleanup=True)

    def test_readback_fix_pins_the_first_review_and_corrected_files(self):
        from check_delivery_source import tree
        before, after = map(tree, (checker.READBACK_BASE, checker.READBACK_SOURCE))
        self.assertEqual(len(checker._check_readback_fix(before, after)), 8)
        paths = {p for p in before if before[p] != after[p]}
        self.assertIn("backend/internal/core/operation_receipt_read.go", paths)
        self.assertIn("tests/system/core/fixture.py", paths)
        other = after[checker.CONSUMERS["p1"]]
        for name in paths:
            for candidate in ({**after, name: before[name]}, {**after, name: other},
                              {p: v for p, v in after.items() if p != name}):
                with self.assertRaises(ValueError):
                    checker._check_readback_fix(before, candidate)
        with self.assertRaises(ValueError):
            checker._check_readback_fix(before, {**after, "sdk/new.py": other})

    def test_assembly_split_preserves_publishers_and_pins_every_removed_object(self):
        from check_delivery_source import tree
        history, before, after = map(tree, (checker.REFERENCE, checker.ASSEMBLY_BASE, checker.ASSEMBLY_SOURCE))
        verified = checker._check_assembly_split(history, before, after)
        removed = before.keys() - after.keys()
        self.assertEqual(len(removed), 14)
        other = after[checker.CONSUMERS["p1"]]
        for name in removed:
            self.assertIn(before[name][1], verified)
            for old, start, result in (({**history, name: other}, before, after),
                                       (history, {**before, name: other}, after),
                                       (history, before, {**after, name: before[name]}),
                                       (history, before, {**after, "other/" + name: before[name]})):
                with self.assertRaises(ValueError):
                    checker._check_assembly_split(old, start, result)
        for name in ("backend/delivery/core-release/publish-toolkits.sh",
                     "backend/delivery/core-release/publish-portable-toolkits.sh",
                     "backend/README.md", "backend/docs/DEVELOPMENT.md"):
            self.assertIn(history[name][1], verified)
            self.assertIn(before[name][1], verified)
            for result in ({**after, name: other}, {p: v for p, v in after.items() if p != name}):
                with self.assertRaises(ValueError):
                    checker._check_assembly_split(history, before, result)
        with self.assertRaises(ValueError):
            checker._check_assembly_split(history, before, {**after, "sdk/new.py": other})

    def test_template_split_pins_history_and_exact_result(self):
        from check_delivery_source import tree
        history, before, after = map(tree, (checker.REFERENCE, checker.TEMPLATE_BASE, checker.TEMPLATE_SOURCE))
        verified = checker._check_template_split(history, before, after)
        removed = before.keys() - after.keys()
        changed = {p for p in before.keys() & after.keys() if before[p] != after[p]}
        self.assertEqual((len(removed), len(changed)), (40, 4))
        other = after[checker.CONSUMERS["p1"]]
        for name in removed | changed:
            self.assertIn(history[name][1], verified)
            self.assertIn(before[name][1], verified)
            with self.assertRaises(ValueError):
                checker._check_template_split({**history, name: other}, before, after)
            with self.assertRaises(ValueError):
                checker._check_template_split(history, {**before, name: other}, after)
            with self.assertRaises(ValueError):
                checker._check_template_split(history, before, {**after, name: before[name]})
        for name in changed:
            with self.assertRaises(ValueError):
                checker._check_template_split(history, before, {**after, name: ("100755", after[name][1])})
        with self.assertRaises(ValueError):
            checker._check_template_split({p: v for p, v in history.items() if p in after}, before, after)
        with self.assertRaises(ValueError):
            checker._check_template_split(history, before, {**after, "sdk/new.py": other})

    def test_preview_split_binds_calculators_registry_and_both_listeners(self):
        from check_delivery_source import tree
        history, catalog, before, after = map(tree, (
            checker.REFERENCE, checker.COVERAGE["commit"], checker.PREVIEW_BASE, checker.PREVIEW_SOURCE))
        verified = checker._check_preview_split(history, catalog, before, after)
        removed = before.keys() - after.keys()
        changed = {p for p in before.keys() & after.keys() if before[p] != after[p]}
        self.assertEqual((len(removed), len(changed)), (12, 14))
        self.assertIn(checker.CONSUMERS["p3"], changed)
        other = after[checker.CONSUMERS["p1"]]
        for name in removed | changed:
            self.assertIn(before[name][1], verified)
            self.assertIn((history if name in history else catalog)[name][1], verified)
            with self.assertRaises(ValueError):
                checker._check_preview_split(history, catalog, before, {**after, name: before[name]})
            with self.assertRaises(ValueError):
                checker._check_preview_split(history, catalog, {**before, name: other}, after)
        with self.assertRaises(ValueError):
            checker._check_preview_split(history, {}, before, after)
        with self.assertRaises(ValueError):
            checker._check_preview_split({p: v for p, v in history.items() if p not in removed}, catalog, before, after)
        for name in ("sdk/fixture.js", "functions/p3/another.py", "functions/p3/auth.py"):
            with self.assertRaises(ValueError):
                checker._check_preview_split(history, catalog, before, {**after, name: other})

    def test_local_preview_adapter_cannot_restore_implicit_authorization(self):
        from check_delivery_source import tree
        history, before, after = map(tree, (checker.REFERENCE, checker.ADAPTER_BASE, checker.ADAPTER_SOURCE))
        verified = checker._check_preview_adapter(history, before, after)
        changed = {p for p in before if before[p] != after[p]}
        self.assertEqual(len(changed), 3)
        for name in changed:
            self.assertIn(history[name][1], verified)
            self.assertIn(before[name][1], verified)
            for index, tree_ in enumerate((history, before, after)):
                variants = [history, before, after]
                variants[index] = {**tree_, name: tree_[checker.CONSUMERS["p1"]]}
                with self.assertRaises(ValueError):
                    checker._check_preview_adapter(*variants)
            with self.assertRaises(ValueError):
                checker._check_preview_adapter(history, before, {**after, name: before[name]})
        with self.assertRaises(ValueError):
            checker._check_preview_adapter(history, before, {**after, "sdk/new.py": after[checker.CONSUMERS["p3"]]})

    def test_contract_split_is_one_exact_exception_and_keeps_sdk_frozen(self):
        from check_delivery_source import tree
        history, before, after = map(tree, (checker.REFERENCE, checker.CONTRACT_BASE, checker.CONTRACT_SOURCE))
        verified = checker._check_contract_split(history, before, after)
        # Legacy descriptions can contain UTF-8 names previously decoded as GBK.
        from public_tree import reference_terms
        corrupted = set()
        for term in reference_terms(ROOT):
            if term.isascii() or not term.isalpha() or not term[0].isascii():
                continue
            try:
                corrupted.add(term.encode("utf-8").decode("gbk").casefold())
            except UnicodeDecodeError:
                continue
        self.assertTrue(corrupted)
        snapshot = (ROOT / "backend/docs/openapi.json").read_text("utf-8").casefold()
        self.assertFalse(any(term in snapshot for term in corrupted))
        removed = before.keys() - after.keys()
        changed = {p for p in before.keys() & after.keys() if before[p] != after[p]}
        self.assertEqual((len(removed), len(changed)), (3, 11))
        self.assertIn("backend/docs/openapi.json", changed)
        self.assertTrue(all(p.startswith("backend/cmd/openapi/") or p == "backend/docs/openapi.json"
                            for p in changed))
        for name in removed | changed:
            self.assertIn(history[name][1], verified)
            with self.assertRaises(ValueError):
                checker._check_contract_split({p: v for p, v in history.items() if p != name}, before, after)
            for entry in (before[name], before[checker.CONSUMERS["p1"]]):
                with self.assertRaises(ValueError):
                    checker._check_contract_split(history, before, {**after, name: entry})
        for name in ("sdk/core/index.js", "backend/cmd/openapi/new.go", "backend/internal/core/app.go"):
            with self.assertRaises(ValueError):
                checker._check_contract_split(history, before, {**after, name: after[checker.CONSUMERS["p3"]]})

    def test_roster_removal_preserves_history_and_default_contract_selection(self):
        import re
        from check_delivery_source import tree
        history, before, after = map(tree, (checker.REFERENCE, checker.ROSTER_BASE, checker.ROSTER_SOURCE))
        verified = checker._check_roster_split(history, before, after)
        removed = before.keys() - after.keys()
        changed = {p for p in before.keys() & after.keys() if before[p] != after[p]}
        self.assertEqual((len(removed), len(changed)), (4, 10))
        self.assertFalse(any(p.startswith("backend/data/") for p in after))
        name = "backend/cmd/openapi/review_source_protocol_test.go"
        old = "TestBoundedReviewCollectionRedemptionSourceContract"
        new = "TestReviewStartBoundedCollectionRedemptionSourceContract"
        source = checker._git(ROOT, "cat-file", "blob", before[name][1])
        self.assertEqual(source.count(old), 1)
        self.assertEqual(source.replace(old, new), checker._git(ROOT, "cat-file", "blob", after[name][1]))
        script = checker._git(ROOT, "cat-file", "blob", after["backend/scripts/verify-company-base.sh"][1])
        selected = re.search(r"^base_tests='([^']+)'", script, re.MULTILINE).group(1)
        for test in (new, "TestBrandMasterMissingRosterStopsBothEntrypoints",
                     "TestBrandMasterInitializationCommandFailure"):
            self.assertRegex(test, selected)
        self.assertEqual(verified, {tree[p][1] for tree in (history, before) for p in removed | changed})
        for p in removed | changed:
            with self.assertRaises(ValueError):
                checker._check_roster_split({k: v for k, v in history.items() if k != p}, before, after)
            with self.assertRaises(ValueError):
                checker._check_roster_split(history, before, {**after, p: before[p]})
        with self.assertRaises(ValueError):
            checker._check_roster_split(history, before, {**after, "sdk/roster.js": before[name]})

    def test_archived_references_preserve_materials_and_checker(self):
        from check_delivery_source import tree
        from check_governance import ARCHIVE_DIGESTS
        from public_tree import MATERIALS
        history, before, after = map(tree, (checker.REFERENCE, checker.REFERENCE_BASE, checker.REFERENCE_SOURCE))
        verified = checker._check_reference_split(history, before, after)
        self.assertEqual(before.keys() - after.keys(), set(ARCHIVE_DIGESTS))
        self.assertEqual(len(verified), 17)
        for p in (*MATERIALS, "UI.md", "scripts/check_acceptance.py", "scripts/local_acceptance.py"):
            self.assertEqual(before[p], after[p])
            with self.assertRaises(ValueError):
                checker._check_reference_split(history, before, {**after, p: before["README.md"]})
        for p in ARCHIVE_DIGESTS:
            with self.assertRaises(ValueError):
                checker._check_reference_split({k: v for k, v in history.items() if k != p}, before, after)
            with self.assertRaises(ValueError):
                checker._check_reference_split(history, before, {**after, p: before[p]})
        for p in before.keys() & after.keys():
            if before[p] != after[p]:
                with self.assertRaises(ValueError):
                    checker._check_reference_split(history, before, {**after, p: before[p]})

    def test_historical_delivery_cannot_restore_old_release_claims(self):
        from check_delivery_source import archived_delivery_files, tree
        history, before, after = map(tree, (checker.REFERENCE, checker.LEDGER_BASE, checker.LEDGER_SOURCE))
        verified = checker._check_ledger_split(history, before, after)
        removed = before.keys() - after.keys()
        self.assertEqual(len(verified), 40)
        self.assertEqual({p: before[p] for p in removed}, archived_delivery_files())
        inputs = {p for p in after if p.startswith("governance/evidence/")}
        self.assertEqual(len(inputs), 7)
        for p in inputs:
            self.assertEqual(history[p], after[p])
        for p in removed:
            with self.assertRaises(ValueError):
                checker._check_ledger_split({k: v for k, v in history.items() if k != p}, before, after)
            with self.assertRaises(ValueError):
                checker._check_ledger_split(history, before, {**after, p: before[p]})
        for p in before.keys() & after.keys():
            if before[p] != after[p]:
                with self.assertRaises(ValueError):
                    checker._check_ledger_split(history, before, {**after, p: before[p]})

    def test_receipt_reuse_fix_only_changes_the_checker_and_its_regressions(self):
        from check_delivery_source import tree
        before, after = map(tree, (checker.REUSE_BASE, checker.REUSE_SOURCE))
        allowed = {"scripts/check_delivery_source.py", "scripts/test_public_delivery_source.py"}
        self.assertEqual(checker._check_receipt_reuse(before, after), {before[p][1] for p in allowed})
        for p in allowed:
            with self.assertRaises(ValueError):
                checker._check_receipt_reuse(before, {**after, p: before[p]})
        with self.assertRaises(ValueError):
            checker._check_receipt_reuse(before, {**after, "receipt.json": after["README.md"]})

    def test_joint_batch_binds_each_module_and_both_originals(self):
        from check_delivery_source import tree
        history, before, after = map(tree, (checker.REFERENCE, checker.MODULE_BASE, checker.MODULE_SOURCE))
        record, objects = checker._module_record(
            checker.MODULE_BASE, checker.MODULE_SOURCE, history, before, after, before.keys())
        actual = checker._read(ROOT / checker.MODULE_LOG)["batches"][0]
        self.assertEqual(checker._module_bytes([record]), checker._module_bytes([actual]))
        paths = {p for p in before if before[p] != after.get(p)}
        self.assertEqual((len(paths), len(paths & history.keys()), len(paths - after.keys())), (109, 104, 18))
        self.assertEqual(objects, {t[p][1] for t in (history, before, after) for p in paths & t.keys()})
        for path in paths:
            with self.subTest(path=path):
                restored = {**after, path: before[path]}
                changed, _ = checker._module_record(
                    checker.MODULE_BASE, checker.MODULE_SOURCE, history, before, restored, before.keys())
                self.assertNotEqual(changed, record)

    def test_module_updates_cannot_expand_the_initial_scope(self):
        from check_delivery_source import tree
        allowed = checker._module_scope(tree(checker.MODULE_SOURCE))
        self.assertTrue(allowed)
        self.assertFalse(allowed & checker.MODULE_CHECKS)
        self.assertFalse(allowed & {"backend/docs/openapi.json", ".gitleaks.toml"})
        self.assertFalse(any(p.startswith(("sdk/", "backend/cmd/openapi/")) for p in allowed))
        path = sorted(allowed)[0]
        old, new = ("100644", "1" * 40), ("100644", "2" * 40)
        before = {path: old, "sdk/core.go": old}
        for history, after in (
                (before, before), (before, {**before, "extra": old}),
                (before, {**before, path: ("100755", old[1])}),
                (before, {**before, "sdk/core.go": new}),
                ({}, {"sdk/core.go": old})):
            with self.assertRaises(ValueError):
                checker._module_record("start", "source", history, before, after, allowed)
        record, _ = checker._module_record("start", "source", before, before, {**before, path: new}, allowed)
        self.assertEqual(sum(row["edited"] for row in record["modules"].values()), 1)
        self.assertEqual(checker.MODULE_UPDATES, {checker.MODULE_LOG, "governance/public-platform-candidate.json"})

    @patch.object(checker, "MODULE_BOOTSTRAP", (checker.MODULE_SOURCE,))
    def test_cleaned_file_cannot_be_reopened_by_later_records(self):
        # Real ledger reconstruction over three small in-memory module trees.
        first, second, third = checker.MODULE_SOURCE, "second", "third"
        earlier, path = "backend/old.go", "backend/job.go"
        a, b = ("100644", "1" * 40), ("100644", "2" * 40)
        before = {earlier: a, path: a}
        one = {earlier: b, path: a}
        two = {**one, path: b}
        log = checker.MODULE_LOG
        saved = {**one, log: a}
        last = {**two, log: b}
        trees = {first: one, "r1": saved, second: last | {log: a}, "r2": last, third: {**last, path: a}}
        r1, _ = checker._module_record(checker.MODULE_BASE, first, before, before, one, before.keys())
        r2, _ = checker._module_record("r1", second, before, saved, trees[second], {path})
        blobs = [checker._module_bytes([r1]), checker._module_bytes([r1, r2])]
        with patch.object(checker, "_module_scope", return_value={path}), \
                patch.object(checker, "_module_hits", return_value=set()), \
                patch("check_delivery_source.tree", side_effect=trees.__getitem__), \
                patch("check_delivery_source.source_git", side_effect=blobs), \
                self.assertRaisesRegex(ValueError, "模块范围"):
            checker._check_modules([first, "r1", second, "r2", third, "r3"], before, before, {}, [], set())

    @patch.object(checker, "MODULE_BOOTSTRAP", (checker.MODULE_SOURCE,))
    def test_module_ledger_rejects_missing_versions_and_rewritten_results(self):
        from check_delivery_source import tree
        before = tree(checker.MODULE_BASE)
        current = {checker.MODULE_LOG: ("100644", "0" * 40)}
        source = checker.MODULE_SOURCE
        for chain in ([], [source], [checker.MODULE_BASE, source]):
            with self.assertRaises(ValueError):
                checker._check_modules(chain, before, before, current, [], set())
        original = checker._read(ROOT / checker.MODULE_LOG)["batches"][0]
        original["modules"]["tests"]["edited"] = True
        history = tree(checker.REFERENCE)
        result = tree(source)
        for data in (checker._module_bytes([original]), checker._module_bytes([])):
            with patch("check_delivery_source.tree", return_value=result), \
                    patch("check_delivery_source.source_git", return_value=data), self.assertRaises(ValueError):
                checker._check_modules([source, "registered"], history, before, current, [], set())

    def test_review_is_confined_to_previous_files_and_retired_contracts(self):
        from check_delivery_source import tree
        before, after = tree(checker.MODULE_BOOTSTRAP[-1] + "^"), tree(checker.MODULE_BOOTSTRAP[-1])
        self.assertEqual(before.keys(), after.keys())
        paths = {p for p in before if before[p] != after[p]}
        self.assertEqual(paths, {"backend/docs/API_CONTRACT.md", "backend/docs/ARCHITECTURE.md",
                                 "docs/ADMIN-COVERAGE.md", "frontend/docs/ARCHITECTURE.md",
                                 "functions/scripts/check-local.py"})
        contract = (ROOT / "backend/docs/API_CONTRACT.md").read_text(encoding="utf-8")
        for section in ("工具集授权与下载", "应用工具下载"):
            text = contract.split("## " + section, 1)[1].split("## ", 1)[0]
            self.assertIn("停用", text)
            self.assertNotIn("200", text)
        paths = checker._read(ROOT / "backend/docs/openapi.json")["paths"]
        routes = [route["get"] for name, route in paths.items()
                  if "-toolkits/" in name or name.endswith("/report-rules")]
        self.assertEqual(len(routes), 6)
        for route in routes:
            self.assertEqual(set(route["responses"]), {"401", "403", "404", "503"})

    def test_policy_review_does_not_open_later_batches(self):
        from check_delivery_source import tree
        current = tree("HEAD")
        allowed = {"backend/internal/core/old.go"}
        scope, checks = checker._module_permissions(checker.POLICY_BASE, current, allowed)
        self.assertEqual(scope, allowed | checker.POLICY_PATHS)
        self.assertEqual(checks, checker.MODULE_CHECKS)
        for path in checker.POLICY_PATHS:
            with self.subTest(path=path):
                changed = current.copy()
                changed[path] = ("100644", "1" * 40)
                with self.assertRaises(ValueError):
                    checker._module_permissions(checker.POLICY_BASE, changed, allowed)
                del changed[path]
                with self.assertRaises(ValueError):
                    checker._module_permissions(checker.POLICY_BASE, changed, allowed)
        self.assertEqual(checker._module_permissions("next", current, allowed), (allowed, checker.MODULE_UPDATES))

    def test_retirement_drops_only_the_obsolete_list_and_preserves_other_contracts(self):
        from check_delivery_source import source_git
        path = "backend/docs/openapi.json"
        prior = json.loads(source_git("show", checker.POLICY_BASE + ":" + path))
        endpoint = prior["paths"].pop("/api/core/v1/p3-sort-collections/{brand}")
        self.assertEqual(set(endpoint), {"get"})
        self.assertEqual(prior, checker._read(ROOT / path))

    def test_historical_manifest_exceptions_only_match_same_public_values(self):
        import re
        import tomllib
        from check_delivery_source import source_git
        name = ".gitleaks.toml"
        before = tomllib.loads(source_git("show", checker.POLICY_BASE + ":" + name).decode())
        after = tomllib.loads((ROOT / name).read_text("utf-8"))
        self.assertEqual(before["extend"], after["extend"])
        self.assertEqual(after["allowlists"], [before["allowlists"][i] for i in (0, 1, 3)])
        self.assertEqual([r["id"] for r in after["rules"]], ["generic-api-key"])
        rules = after["rules"][0]["allowlists"]
        self.assertEqual(len(rules), 2)
        old = [before["allowlists"][2], before["rules"][0]["allowlists"][0]]
        for rule, expected, original in zip(rules, (2, 1), old, strict=True):
            self.assertEqual(set(rule), {"description", "condition", "commits", "paths", "regexes"})
            self.assertEqual(rule["condition"], "AND")
            commit, = rule["commits"]
            source_git("merge-base", "--is-ancestor", commit, checker.REFERENCE)
            path_pattern, = rule["paths"]
            field_pattern, = rule["regexes"]
            files = source_git("ls-tree", "-rz", "--name-only", commit).decode().split("\0")
            matches = [p for p in files if re.search(path_pattern, p)]
            self.assertEqual(len(matches), expected)
            for path in matches:
                self.assertRegex(path, original["paths"][0])
                value = json.loads(source_git("show", commit + ":" + path))["key"]
                self.assertRegex(value, field_pattern)
                self.assertRegex(value, original["regexes"][0])

    def test_prototype_keeps_all_public_entries_with_original_hashes(self):
        import runpy
        from check_delivery_source import source_git
        path = "frontend/docs/prototype-baseline.json"
        original = json.loads(source_git("show", checker.MODULE_BASE + ":" + path))
        public = checker._read(ROOT / path)
        self.assertEqual(len(original["files"]), 104)
        self.assertEqual(len(public["files"]), 87)
        paths = {row["path"] for row in public["files"]}
        self.assertEqual(len(paths), 87)
        self.assertEqual(public, {**original, "files": [r for r in original["files"] if r["path"] in paths]})
        retired = {row["path"] for row in original["files"]} - paths
        self.assertEqual(len(retired), 17)
        self.assertTrue(all(p.startswith("src/assets/") for p in retired))
        prototype = runpy.run_path(str(ROOT / "frontend/tools/check-prototype.py"))
        self.assertTrue(prototype["MOTION_FILES"] <= paths)
        for p in paths:
            target = prototype["RENAMED_TARGETS"].get(p, p)
            self.assertTrue((ROOT / "frontend/frontend" / target).is_file(), target)

    def test_complete_extraction_checks_the_actual_checkout(self):
        branch = checker._git(ROOT, "branch", "--show-current").strip()
        if branch == checker.CLEANUP_BRANCH:
            checker._check_extraction(ROOT, branch, checker.REFERENCE)
        else:
            with self.assertRaisesRegex(ValueError, "实际工作分支"):
                checker._check_extraction(ROOT, checker.CLEANUP_BRANCH, checker.REFERENCE)

    def test_fixed_batches_reject_restored_content_and_extra_edits(self):
        from check_delivery_source import tree
        history = tree(checker.REFERENCE)
        for batch in checker.CLEANUP_BATCHES:
            before, after = map(tree, batch[:2])
            actual = checker._check_fixed_batch(history, before, after, batch)
            changed = {p for p in before if before[p] != after.get(p)}
            self.assertEqual(actual, {before[p][1] for p in changed})
            for p in changed:
                with self.assertRaises(ValueError):
                    checker._check_fixed_batch(history, before, {**after, p: before[p]}, batch)
            for p in before.keys() - after.keys():
                with self.assertRaises(ValueError):
                    checker._check_fixed_batch({k: v for k, v in history.items() if k != p}, before, after, batch)
            with self.assertRaises(ValueError):
                checker._check_fixed_batch(history, before, {**after, "added": before["README.md"]}, batch)

    def test_test_cleanup_preserves_runtime_and_shared_checks(self):
        from check_delivery_source import tree
        before, after = map(tree, checker.CLEANUP_BATCHES[1][:2])
        removed = before.keys() - after.keys()
        modified = {p for p in before.keys() & after.keys() if before[p] != after[p]}
        self.assertEqual((len(removed), len(modified)), (9, 9))
        self.assertTrue(all(p.startswith("backend/internal/core/") and p.endswith("_test.go") for p in removed))
        for p in modified:
            self.assertTrue(p.endswith("_test.go") or Path(p).name.startswith("test_"), p)
        for name in ("service_archive", "task_binding", "review_recovery_base",
                     "task_workspace_files", "review_freeze_writes_base"):
            p = f"backend/internal/core/{name}_test.go"
            self.assertEqual(before[p], after[p])

    def test_fixture_names_bind_both_ends_to_unchanged_originals(self):
        from check_delivery_source import tree
        batch, = (b for b in checker.CLEANUP_BATCHES if b[1] == checker.FIXTURE_SOURCE)
        history = tree(checker.REFERENCE)
        before, after = map(tree, batch[:2])
        names = after.keys() - before.keys()
        self.assertEqual(len(names), 8)
        for p in names:
            copies = [q for q in names if Path(q).name == Path(p).name]
            self.assertEqual(len(copies), 2)
            self.assertEqual({after[q] for q in copies}, {after[p]})
            missing = {q: row for q, row in after.items() if q != p}
            with self.assertRaises(ValueError):
                checker._check_fixed_batch(history, before, missing, batch)
            with self.assertRaises(ValueError):
                checker._check_fixed_batch(history, before, {**missing, "other/" + p: after[p]}, batch)

    def test_storage_fix_is_confined_to_local_preview_and_regressions(self):
        from check_delivery_source import tree
        before, after = map(tree, checker.CLEANUP_BATCHES[3][:2])
        self.assertEqual(before.keys(), after.keys())
        files = {p for p in before if before[p] != after[p]}
        self.assertEqual(len(files), 5)
        self.assertTrue(all(p.startswith("frontend/tools/workstation-") and p.endswith(".mjs") for p in files))
        self.assertEqual(sum(p.endswith(".test.mjs") for p in files), 3)

    def test_material_cleanup_keeps_shared_cases_and_removes_only_project_profile(self):
        from check_delivery_source import tree
        before, after = map(tree, checker.CLEANUP_BATCHES[4][:2])
        base = "functions/p2-image/backend/"
        removed, = before.keys() - after.keys()
        self.assertEqual(Path(removed).parent.as_posix(), base + "brand_profiles")
        self.assertEqual(Path(removed).suffix, ".json")
        for name in ("test_brand_registry.py", "test_product_catalog.py", "test_workbench_auth.py",
                     "tests/test_delivery_security.py", "tests/test_brand_auth.py"):
            self.assertIn(base + name, after)
        self.assertFalse(after.keys() - before.keys())
        self.assertTrue(all(p.startswith(("frontend/modules/p2-image/", "functions/p2-image/"))
                            for p in before.keys() & after.keys() if before[p] != after[p]))

    def test_material_upload_fix_cannot_touch_other_controls(self):
        from check_delivery_source import tree
        before, after = map(tree, checker.CLEANUP_BATCHES[5][:2])
        self.assertEqual(before.keys(), after.keys())
        self.assertEqual({p for p in before if before[p] != after[p]},
                         {"functions/p2-image/backend/" + name for name in
                          ("brand_registry.py", "test_brand_registry.py", "image_naming_ui/server.py")})

    def test_project_scope(self):
        check_scope("codex/core-governance", {CATALOG, "docs/SDK-INVENTORY.md"})
        check_scope(BRANCH, {f"brands/{FIRST}/report.py", f"brands/{SECOND}/report.py"})
        for branch, path in [
            ("codex/core-governance", CORE),
            (BRANCH, CATALOG),
            (BRANCH, f"backend/internal/core/{FIRST}_review.go"),
            (BRANCH, f"functions/p4/tools/{OTHER}/prices.py"),
            ("codex/feature", "sdk/core/client.go"),
            ("codex/feature", "frontend/frontend/src/api/CoreSDK.ts"),
            ("codex/feature", "backend/pkg/coreSDK/client.go"),
            ("codex/feature", "backend/pkg/sdkv1/client.go"),
            ("codex/feature", "backend/docs/openapi.json"),
        ]:
            with self.subTest(branch=branch, path=path), self.assertRaises(ValueError):
                check_scope(branch, {path})

    def test_mixed_brand_changes_on_feature_branch(self):
        workspace = "frontend/frontend/src/workspace/"
        for first, second in [
            (workspace + FIRST.title() + "JobHistory.tsx", workspace + OTHER.title() + "Mapping.tsx"),
            (f"backend/internal/core/chrome_{OTHER}.go", f"functions/p4/{FIRST}_preparation.py"),
        ]:
            with self.subTest(first=first, second=second):
                check_scope("codex/feature", {first})
                check_scope("codex/feature", {second})
                with self.assertRaises(ValueError):
                    check_scope("codex/feature", {first, second})


class DeltaTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_") and k != "GITHUB_HEAD_REF"}
        env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)
        # Keep the process environment intact. On Windows restoring an empty
        # GIT_CONFIG_VALUE via putenv removes that key for later Git commands.
        isolated = patch.object(os, "environ", env)
        isolated.start()
        self.addCleanup(isolated.stop)
        self.git("init", "-q", "-b", "codex/feature")
        self.write(CORE, LEGACY)
        self.write(f"brands/{OTHER}/start.py", "pass\n")
        self.git("add", ".")
        self.commit()
        self.base = self.git("rev-parse", "HEAD")

    def git(self, *args):
        return subprocess.check_output(["git", "-C", str(self.root), *args],
                                       env=os.environ, encoding="utf-8").strip()

    def commit(self):
        self.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                 "commit", "-qm", "fixture")

    def write(self, name, text):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8", newline="\n")

    def test_keeps_legacy_line_and_allows_normal_change(self):
        self.write(CORE, LEGACY + "func active(enabled bool) bool { return enabled }\n")
        self.assertEqual(check_delta(self.root, self.base), "codex/feature")

    def test_task_status_switch_is_not_a_brand_rule(self):
        self.write(CORE, LEGACY + 'func wait(state string) {\n switch state {\n case "QUEUED":\n  return\n }\n}\n')
        check_delta(self.root, self.base)

    def test_permission_scope_comparison_is_not_a_brand_rule(self):
        self.write(CORE, LEGACY + "func check(m Membership, targetBrandID string) {\n"
                   " if m.BrandID != targetBrandID {\n  return\n }\n}\n")
        check_delta(self.root, self.base)

    def test_new_brand_or_shop_conditions_are_rejected(self):
        for rule in [
            f"return {FIRST}ToolkitBrand == scope.BrandID",
            "if strings.EqualFold(brand, " + FIRST + "ToolkitBrand) {\n  return true\n }\n return false",
            'switch shopID {\n case "' + FIRST.upper() + '0S01":\n  return true\n }\n return false',
        ]:
            with self.subTest(rule=rule):
                self.write(CORE, LEGACY + "func extra() bool {\n " + rule + "\n}\n")
                with self.assertRaises(ValueError):
                    check_delta(self.root, self.base)

    def test_single_file_cannot_import_another_brands_tool(self):
        name = f"functions/p4/tools/{OTHER}/extra.py"
        self.write(name, f"from p4.tools.{OTHER} import prices\n")
        check_delta(self.root, self.base)
        self.write(name, f"from p4.tools.{THIRD} import prices\n")
        with self.assertRaises(ValueError):
            check_delta(self.root, self.base)

    def test_committed_brand_condition_is_checked_against_base(self):
        self.write(CORE, LEGACY + 'func promo(brand string) bool { return brand == "' + THIRD.upper() + '" }\n')
        self.git("add", CORE)
        self.commit()
        with self.assertRaises(ValueError):
            check_delta(self.root, self.base)

    def test_untracked_shop_rule(self):
        self.write("backend/internal/core/extra.go", "package core\n" + SPECIAL)
        with self.assertRaises(ValueError):
            check_delta(self.root, None)

    def test_unapproved_sdk_in_untracked_file(self):
        self.write("sdk/core/client.go", "package core\n")
        with self.assertRaisesRegex(ValueError, "SDK"):
            check_delta(self.root, self.base)

    def test_brand_pull_request_cannot_rewrite_catalog(self):
        self.write(CATALOG, "{}\n")
        with patch.dict(os.environ, GITHUB_HEAD_REF=BRANCH):
            with self.assertRaises(ValueError):
                check_delta(self.root, self.base)

    def test_unstaged_reversal_does_not_hide_staged_rule(self):
        self.write(CORE, LEGACY + SPECIAL)
        self.git("add", CORE)
        self.write(CORE, LEGACY)
        self.assertEqual(self.git("diff", self.base, "--name-only"), "")
        with self.assertRaises(ValueError):
            check_delta(self.root, self.base)

    def test_rename_keeps_old_brand_in_scope(self):
        self.git("branch", "-m", BRANCH)
        (self.root / f"brands/{FIRST}").mkdir()
        self.git("mv", f"brands/{OTHER}/start.py", f"brands/{FIRST}/start.py")
        with self.assertRaises(ValueError):
            check_delta(self.root, self.base)


if __name__ == "__main__":
    unittest.main()
