"""Check local evidence against independent examples of the existing runner formats."""
from pathlib import Path
import json
import re
import tempfile
import unittest
from unittest.mock import patch

import local_acceptance as gate


ROOT = Path(__file__).resolve().parents[1]
BASE, HEAD = "a" * 40, "b" * 40
PYTHON = "Ran 2 tests in 0.1s\n\nOK\n"
GO = "--- PASS: TestX (0.00s)\n"
TAP = "# tests 12\n# pass 12\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n"
SYSTEM = (f"BASE_SYSTEM_RESULT source={HEAD} status=PASS_SYNTHETIC portal_core=2 "
          "functions=0 receipts=true uploads=true company=NOT_RUN")


class LocalOutputTests(unittest.TestCase):
    def reject(self, name, *outputs):
        for output in outputs:
            with self.subTest(name=name, output=output), self.assertRaises(ValueError):
                gate.check_output(name, output, HEAD)

    def test_vitest_needs_actual_tests_and_no_skips_or_failures(self):
        self.assertIsNone(gate.check_output("frontend", "      Tests  12 passed (12)\n", HEAD))
        self.reject("frontend", "Test Files  12 passed (12)", "Tests  0 passed (0)",
                    "Tests  12 passed | 1 skipped (13)", "Tests  1 failed | 12 passed (13)")

    def test_backend_requires_both_go_and_python(self):
        complete = GO + PYTHON * 2
        self.assertIsNone(gate.check_output("backend", complete, HEAD))
        self.reject("backend", GO, PYTHON * 2, GO + PYTHON, GO + PYTHON.replace("2", "0") * 2,
                    complete + "--- SKIP: TestY (0.00s)\n", complete + "--- FAIL: TestY (0.00s)\n")

    def test_python_requires_completed_nonempty_suites(self):
        for name in ("scripts", "plugin"):
            self.assertIsNone(gate.check_output(name, PYTHON, HEAD))
            self.reject(name, "OK", PYTHON.replace("2", "0"), PYTHON.replace("OK", ""),
                        PYTHON.replace("OK", "OK (skipped=1)"), PYTHON.replace("OK", "FAILED"))

    def test_tap_requires_all_counts_and_all_tests_passing(self):
        self.assertIsNone(gate.check_output("sdk", TAP, HEAD))
        self.reject("sdk", TAP.replace("12", "0"), TAP.replace("pass 12", "pass 11"))
        for line in TAP.splitlines(keepends=True):
            self.reject("sdk", TAP.replace(line, ""))
            if line.endswith(" 0\n"):
                self.reject("sdk", TAP.replace(line, line.replace("0", "1")))

    def test_exact_system_receipt_for_current_commit(self):
        self.assertIsNone(gate.check_output("system", "building\n" + SYSTEM + "\n", HEAD))
        self.reject("system", "", SYSTEM.replace(HEAD, BASE), SYSTEM.replace("functions=0", "functions=1"),
                    SYSTEM.replace("uploads=true", "uploads=false"), "echo " + SYSTEM, SYSTEM + " extra")


class LocalSourceTests(unittest.TestCase):
    def setUp(self):
        self.plan = dict(base=BASE, head=HEAD, branch="codex/core-governance", pr=82, tree="c"*40,
                         task="local-acceptance", run="trial",
                         policy="fd9157687642203372cede29b9473d4674e5f98c75d4cc0783a70ac2e217af55")

    def test_pr_identity_includes_open_state_target_and_repository(self):
        pr = dict(state="OPEN", isCrossRepository=False, baseRefName="main", baseRefOid=BASE,
                  headRefName=self.plan["branch"], headRefOid=HEAD)
        gate.check_pr(self.plan, pr)
        for key, value in dict(state="CLOSED", isCrossRepository=True, baseRefName="other", baseRefOid=HEAD,
                               headRefName="other", headRefOid=BASE).items():
            with self.subTest(key=key), self.assertRaises(ValueError):
                gate.check_pr(self.plan, {**pr, key:value})

    def test_wrong_task_or_shallow_checkout_cannot_supply_the_migration(self):
        gate.check_plan(self.plan)
        for override in ({"task":"core-governance"}, {"policy":"e"*64}, {"pr":True}, {"base":HEAD}):
            with self.assertRaises(ValueError):
                gate.check_plan(self.plan | override)
        with patch.object(gate, "manual_only"), patch.object(gate, "git", side_effect=["root", "", "true"]):
            with self.assertRaisesRegex(ValueError, "浅克隆"):
                gate.pin(self.plan)

    def test_review_covers_the_original_scope_and_receipts(self):
        digests = dict(assembly="a"*64, context="c"*64, receipts="b"*64)
        context = dict(commit=HEAD, run="trial", authors=["dev"], assembly=digests["assembly"])
        candidate = dict(version=HEAD, run="trial", author="dev", policy=self.plan["policy"],
                         assembly=digests["assembly"], context_sha256=digests["context"],
                         receipts_sha256=digests["receipts"])
        lock = dict(scope=self.plan["task"], policy=self.plan["policy"])
        gate.bind(self.plan, context, candidate, lock, digests)
        for key in digests:
            with self.assertRaises(ValueError):
                gate.bind(self.plan, context, candidate, lock, digests | {key:"0"*64})
        for key in ("author","policy","run","version"):
            with self.assertRaises(ValueError):
                gate.bind(self.plan, context, candidate | {key:"changed"}, lock, digests)

    def test_preflight_and_incomplete_build_are_never_merge_receipts(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(gate, "trees", return_value={}):
            folder = Path(tmp)
            record = dict(plan=self.plan, components={}, stage="build", result="BUILT", steps={})
            for override in ({}, {"stage":"preflight"}, {"result":"BLOCKED"}, {"plan":self.plan | {"run":"old"}}):
                (folder / "build.json").write_text(json.dumps(record | override), encoding="utf-8")
                with self.assertRaises(ValueError):
                    gate.validate_build(folder, self.plan)

    def test_recheck_original_logs_and_all_required_steps(self):
        samples = dict(go="go1.26.2", node="v24.19.0", scripts=PYTHON, plugin=PYTHON, sdk=TAP,
                       selection='{"targets":["frontend","backend"]}', frontend="Tests 12 passed (12)",
                       backend=GO + PYTHON * 2, system=SYSTEM)
        samples.update({"maintenance-go":"go1.26.12", "maintenance-test":GO})
        with tempfile.TemporaryDirectory() as tmp, patch.object(gate, "trees", return_value={}):
            folder = Path(tmp)
            record = dict(plan=self.plan, components={}, stage="build", result="BUILT", steps={})
            for name in gate.BUILD:
                log = folder / (name + ".log")
                log.write_text(samples.get(name, ""), encoding="utf-8")
                record["steps"][name] = {"exit":0, "sha256":gate.sha(log)}
            manifest = folder / "build.json"
            manifest.write_text(json.dumps(record), encoding="utf-8")
            gate.validate_build(folder, self.plan)
            for name in gate.BUILD:
                log = folder / (name + ".log")
                content = log.read_bytes()
                log.write_bytes(content + b"changed")
                with self.subTest(name=name), self.assertRaises(ValueError):
                    gate.validate_build(folder, self.plan)
                log.write_bytes(content)
            record["steps"]["smoke"] = record["steps"].pop("system")
            manifest.write_text(json.dumps(record), encoding="utf-8")
            with self.assertRaises(ValueError):
                gate.validate_build(folder, self.plan)

    def test_runner_records_errors_and_refuses_to_reuse_its_output(self):
        import sys
        import subprocess
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "first"
            cmd = [sys.executable, "-I", "-B", str(ROOT/"scripts/local_acceptance.py"),
                   "build", "--plan", str(Path(tmp)/"missing.json"), "--out", str(out)]
            self.assertNotEqual(subprocess.run(cmd, capture_output=True).returncode, 0)
            original = (out/"blocked.json").read_bytes()
            self.assertEqual(json.loads(original)["result"], "BLOCKED")
            self.assertNotEqual(subprocess.run(cmd, capture_output=True).returncode, 0)
            self.assertEqual((out/"blocked.json").read_bytes(), original)
            self.assertFalse((out/"build.json").exists())
            self.assertFalse((out/"verify.json").exists())

    def test_main_branch_and_pr_must_all_match(self):
        plan = {"base": BASE, "head": HEAD, "branch": "codex/core-governance", "pr": 82}
        refs = {"refs/heads/main": BASE, "refs/heads/codex/core-governance": HEAD,
                "refs/pull/82/head": HEAD}
        gate.check_refs(plan, refs)
        for replacement in ({"pr": 83}, {"branch": "codex/other"}):
            with self.subTest(replacement=replacement), self.assertRaises(ValueError):
                gate.check_refs({**plan, **replacement}, refs)
        for key in refs:
            missing = refs.copy()
            del missing[key]
            for changed in (missing, {**refs, key: "c" * 40}):
                with self.subTest(key=key, changed=changed), self.assertRaises(ValueError):
                    gate.check_refs(plan, changed)

    def test_manual_workflow_keeps_explicit_historical_option(self):
        workflow = (ROOT / ".github/workflows/migration.yml").read_text(encoding="utf-8")
        triggers = re.findall(r"^on:\n(.*?)(?=^[^\s#]|\Z)", workflow, re.MULTILINE | re.DOTALL)
        self.assertEqual(len(triggers), 1)
        events = re.findall(r"^  ([^\s#].*)$", triggers[0], re.MULTILINE)
        self.assertEqual(events, ["workflow_dispatch:"])
        self.assertIn("    inputs:\n      legacy_functions:", triggers[0])
        self.assertIn("        default: false", triggers[0])
        self.assertIn("inputs.legacy_functions", workflow)
        self.assertIn("scope=--legacy", workflow)
        self.assertIn("run: bash tests/system/run-linux.sh", workflow)
