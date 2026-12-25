"""Regression tests for selection of independent deployment builds."""
from contextlib import redirect_stdout
import io
import json
import unittest

from select_builds import main, targets_for


class BuildSelectionTests(unittest.TestCase):
    def test_main_build_selects_every_target(self):
        with redirect_stdout(io.StringIO()) as output:
            main(["--all"])
        self.assertEqual(json.loads(output.getvalue()), {"targets": ["frontend", "backend", "functions"]})

    def test_only_changed_target(self):
        self.assertEqual(targets_for(["frontend/frontend/src/main.tsx"]), ["frontend"])
        self.assertEqual(targets_for(["backend/internal/core/operation.go"]), ["backend"])
        self.assertEqual(targets_for(["functions/p4/api.py"]), ["functions"])

    def test_mixed_contexts(self):
        self.assertEqual(targets_for(["deploy/backend/Dockerfile", "functions/p3/preview.py"]),
                         ["backend", "functions"])

    def test_p2_assets_are_used_by_the_functions_test(self):
        self.assertEqual(targets_for(["frontend/modules/p2-image/static/app.js"]), ["frontend", "functions"])
        self.assertEqual(targets_for(["functions/p2-image/backend/image_naming_ui/core_auth.py"]),
                         ["frontend", "functions"])

    def test_shared_contract(self):
        for path in ("governance/contracts/action.schema.json", "backend/docs/openapi.json",
                     "functions/p4/contracts/task.yaml", "backend/docs/execution-envelope.schema.json",
                     "backend/cmd/openapi/main.go", "functions/p1_fixture_daily/contract.py"):
            self.assertEqual(targets_for([path]), ["frontend", "backend", "functions"])

    def test_unknown_dependency_or_pipeline(self):
        for path in ("shared/lock.json", ".gitlab-ci.yml", ".github/workflows/checks.yml"):
            self.assertEqual(targets_for([path]), ["frontend", "backend", "functions"])

    def test_governance_prose_and_no_changes(self):
        self.assertEqual(targets_for(["README.md", "governance/en-US/migration.md"]), [])
        self.assertEqual(targets_for([]), [])

    def test_base_platform_selection_is_explicit_and_excludes_functions(self):
        with redirect_stdout(io.StringIO()) as output:
            main(["--base-platform", "--all"])
        self.assertEqual(json.loads(output.getvalue()), {"targets": ["frontend", "backend"]})
        self.assertEqual(targets_for(["functions/p4/api.py"], base_platform=True), [])
        self.assertEqual(targets_for(["backend/docs/openapi.json"], base_platform=True), ["frontend", "backend"])
        self.assertEqual(targets_for(["scripts/ci-target.sh"], base_platform=True), ["frontend", "backend"])
        self.assertEqual(targets_for(["README.md"], base_platform=True), [])
        # The GitLab/legacy callers deliberately keep the historical contract.
        self.assertEqual(targets_for(["functions/p4/api.py"]), ["functions"])

    def test_outside_workspace(self):
        with self.assertRaises(ValueError):
            targets_for(["../escape"])


if __name__ == "__main__":
    unittest.main()
