"""Reject source drift and incorrect release provenance without external access."""
from copy import deepcopy
import json
import unittest

from check_delivery_source import ROOT, tree, validate


class DeliverySourceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.manifest = json.loads((ROOT / "governance/v2-base-delivery.json").read_text(encoding="utf-8"))
        cls.current = tree("HEAD")
        cls.baseline = tree(cls.manifest["upstream_baseline"])

    def test_current_verified_mapping(self):
        self.assertEqual(validate(self.manifest, self.current, self.baseline), len(self.manifest["file_mapping"]))

    def test_content_and_file_mode_drift_are_rejected(self):
        path = self.manifest["file_mapping"][0]["path"]
        alternate_mode = "100755" if self.current[path][0] == "100644" else "100644"
        for changed in ((alternate_mode, self.current[path][1]), (self.current[path][0], "0" * 40)):
            with self.subTest(changed=changed):
                current = {**self.current, path: changed}
                with self.assertRaisesRegex(ValueError, "Source content or file mode changed"):
                    validate(self.manifest, current, self.baseline)

    def test_incorrect_build_source_is_rejected(self):
        manifest = deepcopy(self.manifest)
        manifest["components"]["core"]["BEE"]["source"] = "0" * 40
        with self.assertRaisesRegex(ValueError, "BEE build do not match"):
            validate(manifest, self.current, self.baseline)

    def test_unmapped_code_and_historical_source_changes_are_rejected(self):
        for path in ("backend/internal/core/unmapped.go", "functions/unapproved.py"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                validate(self.manifest, {**self.current, path: ("100644", "0" * 40)}, self.baseline)

    def test_controlled_profile_import_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "runtime profile"):
            validate(self.manifest, {**self.current, "backend/config/bee-sit.json": ("100644", "0" * 40)}, self.baseline)


if __name__ == "__main__":
    unittest.main()
