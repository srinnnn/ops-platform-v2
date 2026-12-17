"""Exercise the actual GitHub gate with synthetic commits in a disposable repository."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest

import acceptance_ci as gate

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ".github/workflows/migration.yml"
DRIVER = "scripts/acceptance_ci.py"
SHARED = "frontend/frontend/src/workspace/TaskLaunch.tsx"
PRODUCT = "frontend/anf-extension/extension/portal.js"
CHECKER = """\
import sys
from pathlib import Path
assert sys.flags.isolated and Path(__file__).parent != Path("scripts").resolve()
assert sys.argv[1:] == ["ci", "--root", ".", "--contract", "governance/afhco-acceptance/ACCEPTANCE.yaml",
                        "--evidence", "acceptance/afhco/ci.json"]
print("BASE_CHECKER_RAN")
sys.exit(0 if Path(sys.argv[-1]).read_bytes().strip() == b"{}" else 23)
"""


class AcceptanceCITests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.env = dict(os.environ, GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
                        GIT_AUTHOR_NAME="Fixture", GIT_AUTHOR_EMAIL="fixture@example.invalid",
                        GIT_COMMITTER_NAME="Fixture", GIT_COMMITTER_EMAIL="fixture@example.invalid")
        self.git("init", "-q")
        self.write(SHARED, "const target = 'p4-anf-hco-review';\nconst canFilterOtherApp = false;\n")
        self.write(PRODUCT, "function dispatch() {}\n")
        self.original = self.commit()
        for name in (DRIVER, WORKFLOW):
            self.write(name, (ROOT / name).read_text(encoding="utf-8"))
        self.write(gate.CHECKER, CHECKER)
        self.write(gate.CONTRACT, "{}")
        self.base = self.commit()

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.root, env=self.env, text=True).strip()

    def write(self, name, text):
        file = self.root / name
        file.parent.mkdir(exist_ok=True, parents=True)
        file.write_text(text, encoding="utf-8", newline="\n")

    def commit(self):
        self.git("add", "-A")
        self.git("commit", "-qm", "Synthetic fixture")
        return self.git("rev-parse", "HEAD")

    def run_gate(self, base=None, *, workflow=False, event="pull_request"):
        env = self.env.copy()
        base = self.base if base is None else base
        if workflow:
            source = (ROOT / WORKFLOW).read_text(encoding="utf-8")
            step = source.split("- name: Check AF/HCO changes against the accepted base\n", 1)[1]
            lines = step.split("run: |\n", 1)[1].split("\n      - name:", 1)[0]
            bash = "bash"
            if os.name == "nt":
                bash = str(Path(shutil.which("git")).parents[1] / "bin" / "bash.exe")
            env.update(BASE=base, GITHUB_EVENT_NAME=event, GITHUB_SHA=self.git("rev-parse", "HEAD"),
                       GITHUB_REF="refs/heads/main", RUNNER_TEMP=self.root.as_posix(),
                       TEST_PYTHON=Path(sys.executable).as_posix())
            command = [bash, "-eo", "pipefail", "-c",
                       'python3() { "$TEST_PYTHON" "$@"; }\n' + textwrap.dedent(lines)]
        else:
            command = [sys.executable, "-I", str(ROOT / DRIVER), base]
        return subprocess.run(command, cwd=self.root, env=env, capture_output=True, text=True)

    def test_installation_requires_base_and_unchanged_applications(self):
        installed = self.run_gate(self.original, workflow=True)
        self.assertEqual(installed.returncode, 0, installed.stderr)
        self.assertIn("installation only", installed.stdout)
        for base in ("", "0" * 40, "f" * 40):
            with self.subTest(base=base):
                result = self.run_gate(base, workflow=True)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("without an available base", result.stderr)
        self.write("backend/other.go", "package other\n")
        self.commit()
        self.assertNotEqual(self.run_gate(self.original, workflow=True).returncode, 0)

    def test_installation_rejects_evidence_even_without_product_changes(self):
        self.write(gate.EVIDENCE, "{}")
        self.commit()
        result = self.run_gate(self.original, workflow=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("without any acceptance evidence", result.stderr)

    def test_unrelated_app_in_shared_file_and_policy_only_are_not_product_changes(self):
        self.write(gate.CONTRACT, '{"v":2}')
        self.write(SHARED, "const target = 'p4-anf-hco-review';\nconst canFilterOtherApp = true;\n")
        for name in ("functions/p1_anf_daily/worker.py", "functions/p2-image/backend/image.py",
                     "functions/p3/api.py", "frontend/frontend/src/assets/brands/anf.png",
                     "frontend/frontend/src/assets/brands/hollister.svg",
                     "frontend/frontend/src/workspace/StoreDailyReport.tsx",
                     "backend/internal/core/combined_daily.go"):
            self.write(name, "brand = 'ANF/HCO'\n")
        self.write("backend/internal/core/task_workspace_scope.go",
                   'const anfHcoDailyWorkspaceApp = "p1-anf-hco-daily-report"\n')
        self.write("functions/p4/rituals.py", "app = 'RITUALS'\n")
        self.commit()
        result = self.run_gate()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("not applicable", result.stdout)

    def test_shared_workspace_excludes_p1_functions_but_not_p4_in_same_file(self):
        name = "backend/internal/core/task_workspace_scope"
        self.write(name + ".go", "func (s TaskWorkspaceScope) validP1Workspace() bool {\n"
                   "  return s.BrandID == anfToolkitBrand || s.BrandID == hcoToolkitBrand\n}\n")
        daily = "func TestAnfHcoDailyWorkspace(t *testing.T) {\n  list := []Scope{anf, hco}\n}\n"
        self.write(name + "_test.go", daily)
        base = self.commit()
        self.assertIn("not applicable", self.run_gate().stdout)
        self.write(name + "_test.go", daily + 'func TestReview() {\n  const anf = "p4-anf-hco-review"\n}\n')
        self.commit()
        self.assertIn("ci.json", self.run_gate(base).stderr)

    def test_task_launch_without_a_brand_literal_still_requires_evidence(self):
        for line in ("上传原表用插件复查（不发提醒）", "notification:undefined", "notification : undefined"):
            with self.subTest(entry=line):
                self.write(SHARED, "const target = 'p4-anf-hco-review';\n" + line + "\n")
                self.commit()
                self.assertIn("ci.json", self.run_gate().stderr)

    def test_p4_regression_tests_and_core_browser_review_are_in_scope(self):
        for name in ("frontend/frontend/src/workspace/TaskLaunch.anf.test.tsx",
                     "frontend/frontend/src/workspace/AnfTaskRunner.test.tsx",
                     "frontend/frontend/src/api/anfBrowserJobs.test.ts",
                     "backend/internal/core/browser_review.go", "backend/internal/core/browser_review_test.go",
                     "functions/p4/tests/test_anf_preparation.py", "functions/p4/tests/test_af_hco_original_limit.py"):
            with self.subTest(path=name):
                base = self.git("rev-parse", "HEAD")
                self.write(name, "disabled\n")
                self.commit()
                self.assertIn("ci.json", self.run_gate(base).stderr)

    def test_evidence_only_still_runs_checker_and_disallows_raw_files(self):
        self.write(gate.EVIDENCE, '{"private":"synthetic"}')
        self.commit()
        self.assertEqual(self.run_gate().returncode, 23)
        self.write(gate.EVIDENCE, "{}")
        self.commit()
        result = self.run_gate()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("BASE_CHECKER_RAN", result.stdout)
        for name in ("raw.json", "screenshots/capture.png"):
            with self.subTest(path=name):
                path = gate.EVIDENCE_DIR + "/" + name
                self.write(path, "synthetic")
                self.commit()
                self.assertIn("Keep screenshots", self.run_gate().stderr)
                (self.root / path).unlink()

    def test_shared_entry_removal_and_renamed_product_require_evidence(self):
        self.write(SHARED, "const canFilterOtherApp = false;\n")
        shared = self.commit()
        self.assertIn("ci.json", self.run_gate().stderr)
        (self.root / PRODUCT).rename(self.root / "frontend/other.js")
        self.commit()
        self.assertIn("ci.json", self.run_gate(shared).stderr)

    def test_workflow_runs_trusted_gate_and_propagates_checker_failure(self):
        self.write(PRODUCT, "function dispatch() { return 1; }\n")
        self.write(gate.EVIDENCE, "{}")
        self.commit()
        result = self.run_gate(workflow=True, event="workflow_dispatch")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("BASE_CHECKER_RAN", result.stdout)
        self.write(gate.EVIDENCE, '{"bad":true}')
        self.commit()
        self.assertEqual(self.run_gate(workflow=True, event="push").returncode, 23)
        self.write(gate.EVIDENCE_DIR + "/raw.png", "synthetic")
        self.commit()
        self.assertIn("Keep screenshots", self.run_gate().stderr)

    def test_replacing_candidate_gate_and_checker_cannot_approve_product_changes(self):
        self.write("backend/internal/core/af_review_collection_read.go", "package core\n")
        self.write(DRIVER, "print('UNTRUSTED')\n")
        self.write(gate.CHECKER, "print('UNTRUSTED')\n")
        self.write(gate.EVIDENCE, "{}")
        self.commit()
        result = self.run_gate(workflow=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("separately", result.stderr)
        self.assertNotIn("UNTRUSTED", result.stdout)

    def test_policy_paths_cannot_change_with_functions_product(self):
        for name in (gate.CONTRACT, gate.CONTRACT_DIR + "/criteria.json", "UI.md",
                     "docs/design/approved-workspace-admin.html", WORKFLOW, gate.CHECKER, DRIVER):
            with self.subTest(path=name):
                base = self.git("rev-parse", "HEAD")
                self.write("functions/p4/anf_preparation.py", f"change = {name!r}\n")
                self.write(name, "changed\n")
                self.commit()
                self.assertIn("separately", self.run_gate(base).stderr)
