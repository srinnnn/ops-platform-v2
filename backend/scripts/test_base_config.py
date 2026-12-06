import json
import pathlib
import subprocess
import sys
import tempfile
import unittest

CHECK = pathlib.Path(__file__).with_name("check-base-config.py")


class BaseConfigTest(unittest.TestCase):
    def run_profile(self, value):
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "fixture.json"
            path.write_text(json.dumps(value), encoding="utf-8")
            return subprocess.run(
                [sys.executable, str(CHECK), str(path)],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True,
            )

    def test_receipts_required_and_upload_explicit(self):
        for value in ({}, {"operation_receipts": False}, {"operation_receipts": True},
                      {"operation_receipts": True, "operation_receipt_uploads": False},
                      {"operation_receipts": True, "operation_receipt_uploads": "true"}):
            with self.subTest(value=value):
                self.assertNotEqual(self.run_profile(value).returncode, 0)

    def test_valid_flags_never_echo_other_values(self):
        result = self.run_profile({"operation_receipts": True, "operation_receipt_uploads": True,
                                   "database_dsn": "fixture-must-not-be-disclosed"})
        self.assertEqual(result.returncode, 0)
        self.assertNotIn("fixture-must-not-be-disclosed", result.stdout + result.stderr)
        self.assertIn("operation_receipt_uploads=true", result.stdout)

    def test_base_profile_rejects_historical_service_configuration(self):
        flags = {"operation_receipts": True, "operation_receipt_uploads": True}
        for field, value in (
            ("shared_workload", {"service_id": "fixture-not-to-be-disclosed"}),
            ("portable_review_sessions", True),
            ("portable_review_closure_scopes", [{"application_id": "fixture"}]),
            ("task_dashboard", {"p1": {"url": "https://fixture.invalid"}}),
            ("anta_image_brand_id", "fixture"),
        ):
            with self.subTest(field=field):
                result = self.run_profile({**flags, field: value})
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("disable historical Functions", result.stderr)
                self.assertNotIn("fixture", result.stdout + result.stderr)
        self.assertEqual(self.run_profile({**flags, "shared_workload": None, "portable_review_sessions": False}).returncode, 0)
