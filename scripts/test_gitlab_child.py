import unittest

from gitlab_child import jobs
from select_builds import TARGETS


class ChildPipelineTests(unittest.TestCase):
    def test_single_target(self):
        for target in TARGETS:
            expected = {"stages", target}
            if target == "backend":
                expected.add("backend-packaging-tests")
            self.assertEqual(set(jobs([target])), expected)
            self.assertEqual(jobs([target])[target]["script"], [f"bash scripts/ci-target.sh {target}"])

    def test_no_target_still_produces_valid_pipeline(self):
        self.assertIn("governance-only", jobs([]))

    def test_shared_contract_checks_every_target(self):
        self.assertEqual(set(jobs(TARGETS)), {"stages", "backend-packaging-tests", *TARGETS})
