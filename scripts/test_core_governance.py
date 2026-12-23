"""Exercise scope checks with a real Git index, independent of the caller's checkout."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from core_governance import CATALOG, check_delta, check_scope, validate_catalog


ROOT = Path(__file__).resolve().parents[1]
CORE = "backend/internal/core/jobs.go"
LEGACY = 'package core\nfunc old(brand string) bool { return brand == "ANF" }\n'
SPECIAL = 'func extra(shop string) bool { return shop == "22" }\n'


class CatalogTests(unittest.TestCase):
    def test_actual_checkout_includes_both_scopes(self):
        scopes = validate_catalog(ROOT)
        self.assertTrue({"core", "project", "plugin", "anf", "hco"}.issubset(scopes))
        self.assertNotIn("afhco", scopes)

    def test_missing_or_substituted_entries_fail(self):
        source = (ROOT / CATALOG).read_text(encoding="utf-8")
        data = json.loads(source)
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            paths = [data["agent"], data["memory"], data["catalog"],
                     *data["consumers"].values(), *data["smoke"].values()]
            for pair in data["capabilities"].values():
                paths.extend(pair)
            for scopes in data["brands"].values():
                paths.extend(scopes.values())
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
                ("afhco", "anf", None), ("afhco", "hco", None),
                ("afhco", "hco", "AGENTS.md"),
                ("afhco", "hco", data["brands"]["bape"]["bape"]),
                ("capabilities", "identity", data["capabilities"]["files"]),
                ("consumers", "p4", "README.md"),
                ("consumers", "p4", "functions/missing.py"),
                ("consumers", "plugin", "../AGENTS.md"),
            ]:
                with self.subTest(field=field, key=key, replacement=replacement):
                    changed = json.loads(source)
                    mapping = changed["brands"]["afhco"] if field == "afhco" else changed[field]
                    if replacement is None:
                        del mapping[key]
                    else:
                        mapping[key] = replacement
                    catalog.write_text(json.dumps(changed), encoding="utf-8")
                    with self.assertRaises(ValueError):
                        validate_catalog(root)

    def test_project_scope(self):
        check_scope("codex/core-governance", {CATALOG, "docs/SDK-INVENTORY.md"})
        check_scope("brand/afhco", {"brands/anf/report.py", "brands/hco/report.py"})
        for branch, path in [
            ("codex/core-governance", CORE),
            ("brand/afhco", CATALOG),
            ("brand/afhco", "backend/internal/core/anf_review.go"),
            ("brand/afhco", "functions/p4/tools/bape/prices.py"),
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
            (workspace + "AnfJobHistory.tsx", workspace + "BapeMapping.tsx"),
            ("backend/internal/core/chrome_bape.go", "functions/p4/anf_preparation.py"),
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
        self.write("brands/bape/start.py", "pass\n")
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
            "return anfToolkitBrand == scope.BrandID",
            "if strings.EqualFold(brand, anfToolkitBrand) {\n  return true\n }\n return false",
            'switch shopID {\n case "ANF0S01":\n  return true\n }\n return false',
        ]:
            with self.subTest(rule=rule):
                self.write(CORE, LEGACY + "func extra() bool {\n " + rule + "\n}\n")
                with self.assertRaises(ValueError):
                    check_delta(self.root, self.base)

    def test_single_file_cannot_import_another_brands_tool(self):
        name = "functions/p4/tools/bape/extra.py"
        self.write(name, "from p4.tools.bape import prices\n")
        check_delta(self.root, self.base)
        self.write(name, "from p4.tools.rapido import prices\n")
        with self.assertRaises(ValueError):
            check_delta(self.root, self.base)

    def test_committed_brand_condition_is_checked_against_base(self):
        self.write(CORE, LEGACY + 'func promo(brand string) bool { return brand == "RAPIDO" }\n')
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
        with patch.dict(os.environ, GITHUB_HEAD_REF="brand/afhco"):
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
        self.git("branch", "-m", "brand/afhco")
        (self.root / "brands/anf").mkdir()
        self.git("mv", "brands/bape/start.py", "brands/anf/start.py")
        with self.assertRaises(ValueError):
            check_delta(self.root, self.base)


if __name__ == "__main__":
    unittest.main()
