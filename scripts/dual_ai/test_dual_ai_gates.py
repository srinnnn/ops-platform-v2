"""Comprehensive unit tests for Dual-AI Governance gate scripts (Gates 1, 2, 3)."""
from __future__ import annotations

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import yaml

SCRIPTS_DIR = Path(__file__).resolve().parent
ROOT = SCRIPTS_DIR.parents[1]
RISK_CONFIG_PATH = ROOT / "governance" / "risk-paths.yml"

sys.path.insert(0, str(SCRIPTS_DIR))

import check_brand_isolation  # noqa: E402
import check_locked_paths  # noqa: E402
import check_review_gate_app  # noqa: E402
import classify_risk  # noqa: E402


class TestGate1LockedPaths(unittest.TestCase):
    def setUp(self) -> None:
        self.allowed = {"srin-test-bot[bot]"}
        self.patterns = check_locked_paths.load_locked_patterns(str(RISK_CONFIG_PATH))

    def test_verified_test_bot_allowed(self) -> None:
        commits = [
            {
                "sha": "1" * 40,
                "parents": [{"sha": "0" * 40}],
                "author": {"login": "srin-test-bot[bot]"},
                "commit": {"verification": {"verified": True, "reason": "valid"}},
                "files": ["tests/acceptance/test_req01.py", "governance/specs/REQ-01.md"],
            }
        ]
        res = check_locked_paths.evaluate_commits(
            commits, allowed_logins=self.allowed, locked_patterns=self.patterns
        )
        self.assertTrue(res["passed"])
        self.assertEqual(res["locked_commits_passed"], 1)

    def test_worker_modifying_locked_path_rejected(self) -> None:
        commits = [
            {
                "sha": "2" * 40,
                "parents": [{"sha": "0" * 40}],
                "author": {"login": "srinnnn"},
                "commit": {"verification": {"verified": True, "reason": "valid"}},
                "files": ["tests/acceptance/test_req01.py"],
            }
        ]
        res = check_locked_paths.evaluate_commits(
            commits, allowed_logins=self.allowed, locked_patterns=self.patterns
        )
        self.assertFalse(res["passed"])
        self.assertIn("UNAUTHORIZED_AUTHOR", res["violations"][0]["reason"])

    def test_rebased_unverified_bot_commit_rejected(self) -> None:
        commits = [
            {
                "sha": "3" * 40,
                "parents": [{"sha": "0" * 40}],
                "author": {"login": "srin-test-bot[bot]"},
                "commit": {"verification": {"verified": False, "reason": "unsigned"}},
                "files": ["AGENTS.md"],
            }
        ]
        res = check_locked_paths.evaluate_commits(
            commits, allowed_logins=self.allowed, locked_patterns=self.patterns
        )
        self.assertFalse(res["passed"])
        self.assertIn("UNVERIFIED_SIGNATURE", res["violations"][0]["reason"])

    def test_worker_modifying_normal_code_and_unit_tests_allowed(self) -> None:
        commits = [
            {
                "sha": "4" * 40,
                "parents": [{"sha": "0" * 40}],
                "author": {"login": "srinnnn"},
                "commit": {"verification": {"verified": False, "reason": "unsigned"}},
                "files": ["backend/internal/core/helper.go", "tests/unit/test_helper.py"],
            }
        ]
        res = check_locked_paths.evaluate_commits(
            commits, allowed_logins=self.allowed, locked_patterns=self.patterns
        )
        self.assertTrue(res["passed"])

    def test_clean_merge_allowed_and_evil_merge_rejected_with_real_git(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            def run_git(*args: str) -> str:
                return subprocess.check_output(
                    ["git", "-C", tmp, *args], text=True, encoding="utf-8"
                ).strip()

            run_git("init", "-b", "main")
            run_git("config", "user.name", "Test")
            run_git("config", "user.email", "test@example.com")

            # Base commit
            (Path(tmp) / "README.md").write_text("base\n", encoding="utf-8")
            run_git("add", "README.md")
            run_git("commit", "-m", "base")

            # Branch A: simulate test bot adding acceptance test
            run_git("checkout", "-b", "bot-side")
            acc_dir = Path(tmp) / "tests" / "acceptance"
            acc_dir.mkdir(parents=True)
            (acc_dir / "test_demo.py").write_text("assert True\n", encoding="utf-8")
            run_git("add", "tests/acceptance/test_demo.py")
            run_git("commit", "-m", "bot adds test")
            bot_sha = run_git("rev-parse", "HEAD")

            # Branch B: simulate worker adding implementation concurrently
            run_git("checkout", "main")
            run_git("checkout", "-b", "worker-side")
            (Path(tmp) / "app.py").write_text("print('ok')\n", encoding="utf-8")
            run_git("add", "app.py")
            run_git("commit", "-m", "worker impl")
            worker_sha = run_git("rev-parse", "HEAD")

            # Clean non-rebase merge (`git merge --no-ff`)
            run_git("merge", "--no-ff", "bot-side", "-m", "merge bot tests cleanly")
            clean_merge_sha = run_git("rev-parse", "HEAD")

            clean_commits = [
                {
                    "sha": bot_sha,
                    "parents": [{"sha": "base"}],
                    "author": {"login": "srin-test-bot[bot]"},
                    "commit": {"verification": {"verified": True}},
                },
                {
                    "sha": worker_sha,
                    "parents": [{"sha": "base"}],
                    "author": {"login": "srinnnn"},
                    "commit": {"verification": {"verified": False}},
                },
                {
                    "sha": clean_merge_sha,
                    "parents": [{"sha": worker_sha}, {"sha": bot_sha}],
                    "author": {"login": "srinnnn"},
                    "commit": {"verification": {"verified": False}},
                },
            ]
            clean_res = check_locked_paths.evaluate_commits(
                clean_commits,
                allowed_logins=self.allowed,
                locked_patterns=self.patterns,
                use_git=True,
                repo_dir=tmp,
            )
            self.assertTrue(clean_res["passed"], f"Expected clean merge pass, got: {clean_res}")

            # Now test an evil merge that tampers with tests/acceptance/test_demo.py during merge
            run_git("checkout", "-b", "evil-side", worker_sha)
            run_git("merge", "--no-commit", "--no-ff", "bot-side")
            (acc_dir / "test_demo.py").write_text("assert True  # tampered\n", encoding="utf-8")
            run_git("add", "tests/acceptance/test_demo.py")
            run_git("commit", "-m", "evil merge tampering acceptance test")
            evil_merge_sha = run_git("rev-parse", "HEAD")

            evil_commits = [
                clean_commits[0],
                clean_commits[1],
                {
                    "sha": evil_merge_sha,
                    "parents": [{"sha": worker_sha}, {"sha": bot_sha}],
                    "author": {"login": "srinnnn"},
                    "commit": {"verification": {"verified": False}},
                },
            ]
            evil_res = check_locked_paths.evaluate_commits(
                evil_commits,
                allowed_logins=self.allowed,
                locked_patterns=self.patterns,
                use_git=True,
                repo_dir=tmp,
            )
            self.assertFalse(evil_res["passed"])
            self.assertEqual(evil_res["violations"][0]["reason"], "MERGE_COMMIT_MODIFIED_LOCKED_PATHS")


class TestGate2RiskAndBrandIsolation(unittest.TestCase):
    def setUp(self) -> None:
        with open(RISK_CONFIG_PATH, "r", encoding="utf-8") as fh:
            self.cfg = yaml.safe_load(fh)

    def test_public_sdk_is_high_risk(self) -> None:
        res = classify_risk.classify_paths(["sdk/core/client.py"], self.cfg)
        self.assertEqual(res["level"], "high")
        self.assertTrue(res["touches_public_sdk"])
        self.assertTrue(res["requires_user_approval"])
        self.assertEqual(res["changed_high_risk_files"], ["sdk/core/client.py"])

    def test_pricing_and_auth_are_high_risk(self) -> None:
        res = classify_risk.classify_paths(
            ["backend/internal/core/pricing_rules.go", "functions/p2-image/backend/image_naming_ui/core_auth.py"],
            self.cfg,
        )
        self.assertEqual(res["level"], "high")
        self.assertFalse(res["touches_public_sdk"])
        self.assertTrue(res["requires_user_approval"])
        self.assertEqual(len(res["changed_high_risk_files"]), 2)

    def test_ui_button_is_normal_risk(self) -> None:
        res = classify_risk.classify_paths(
            ["frontend/frontend/src/components/Button.tsx", "tests/unit/test_button.py"],
            self.cfg,
        )
        self.assertEqual(res["level"], "normal")
        self.assertFalse(res["requires_user_approval"])

    def test_brand_to_main_blocked(self) -> None:
        res = check_brand_isolation.evaluate_brand_isolation(
            base_ref="main",
            head_ref="brand/af",
            changed_files=["backend/internal/core/helper.go"],
            config=self.cfg,
        )
        self.assertFalse(res["passed"])
        self.assertEqual(res["violations"][0]["code"], "BRAND_BRANCH_TO_MAIN_FORBIDDEN")

    def test_main_blocks_brand_files_without_false_positives(self) -> None:
        ok = check_brand_isolation.evaluate_brand_isolation(
            base_ref="main",
            head_ref="common/staff-draft",
            changed_files=[
                "frontend/src/staff_page.tsx",
                "backend/internal/core/draft_helper.go",
                "governance/risk-paths.yml",
            ],
            config=self.cfg,
        )
        self.assertTrue(ok["passed"], f"False positive detected: {ok}")

        bad = check_brand_isolation.evaluate_brand_isolation(
            base_ref="main",
            head_ref="common/oops",
            changed_files=["backend/internal/core/af_review_rules.go"],
            config=self.cfg,
        )
        self.assertFalse(bad["passed"])
        self.assertEqual(bad["violations"][0]["code"], "BRAND_CONTENT_ON_MAIN")

    def test_cross_brand_isolation_on_brand_branch(self) -> None:
        ok = check_brand_isolation.evaluate_brand_isolation(
            base_ref="brand/af-hco",
            head_ref="brand/af-hco-promo",
            changed_files=["functions/af/rules.py", "functions/hco/rules.py"],
            config=self.cfg,
        )
        self.assertTrue(ok["passed"])

        bad = check_brand_isolation.evaluate_brand_isolation(
            base_ref="brand/af-hco",
            head_ref="brand/af-hco-promo",
            changed_files=["functions/af/rules.py", "functions/bape/shops.py"],
            config=self.cfg,
        )
        self.assertFalse(bad["passed"])
        self.assertEqual(bad["violations"][0]["code"], "CROSS_BRAND_VIOLATION")
        self.assertEqual(bad["violations"][0]["detected_brands"], ["bape"])


class TestGate3ReviewAppCheck(unittest.TestCase):
    def test_valid_green_review_gate(self) -> None:
        sha = "a" * 40
        runs = [
            {
                "id": 101,
                "name": "review-gate",
                "head_sha": sha,
                "status": "completed",
                "conclusion": "success",
                "app": {"slug": "srin-review-bot"},
            }
        ]
        res = check_review_gate_app.verify_review_gate(
            runs, expected_sha=sha, allowed_app_slugs={"srin-review-bot"}
        )
        self.assertTrue(res["passed"])

    def test_pending_approval_blocks_merge(self) -> None:
        sha = "b" * 40
        runs = [
            {
                "id": 102,
                "name": "review-gate",
                "head_sha": sha,
                "status": "in_progress",
                "conclusion": None,
                "app": {"slug": "srin-review-bot"},
            }
        ]
        res = check_review_gate_app.verify_review_gate(
            runs, expected_sha=sha, allowed_app_slugs={"srin-review-bot"}
        )
        self.assertFalse(res["passed"])
        self.assertEqual(res["reason"], "PENDING_USER_APPROVAL")

    def test_spoofed_app_or_wrong_sha_rejected(self) -> None:
        sha = "c" * 40
        spoofed = [
            {
                "id": 103,
                "name": "review-gate",
                "head_sha": sha,
                "status": "completed",
                "conclusion": "success",
                "app": {"slug": "some-other-app"},
            }
        ]
        res = check_review_gate_app.verify_review_gate(
            spoofed, expected_sha=sha, allowed_app_slugs={"srin-review-bot"}
        )
        self.assertFalse(res["passed"])
        self.assertEqual(res["reason"], "SUSPICIOUS_CHECK_RUN_DETECTED")


if __name__ == "__main__":
    unittest.main()
