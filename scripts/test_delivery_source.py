"""Reject source drift and incorrect release provenance without external access."""
from copy import deepcopy
import json
import unittest

from check_delivery_source import ROOT, tree, validate, documentation_updates


class DeliverySourceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.manifest = json.loads((ROOT / "governance/v2-base-delivery.json").read_text(encoding="utf-8"))
        # This suite protects the accepted historical delivery. Product candidates
        # are checked separately against their own committed three-component tree.
        cls.current = tree(cls.manifest['components']['core']['local_sha'])
        cls.baseline = tree(cls.manifest["upstream_baseline"])
        cls.maintenance = json.loads((ROOT / "governance/core-documentation-maintenance.json").read_text(encoding="utf-8"))
        cls.archived = tree(cls.maintenance["source_commit"])
        for item in cls.maintenance['changes']:
            if item['after'] is None:
                cls.current.pop(item['path'], None)
            else:
                cls.current[item['path']] = tuple(item['after'])
        cls.changes = documentation_updates(cls.maintenance, cls.archived, cls.current)

    def test_current_verified_mapping(self):
        self.assertEqual(validate(self.manifest, self.current, self.baseline, self.changes), len(self.manifest["file_mapping"]))

    def test_content_and_file_mode_drift_are_rejected(self):
        path = self.manifest["file_mapping"][0]["path"]
        alternate_mode = "100755" if self.current[path][0] == "100644" else "100644"
        for changed in ((alternate_mode, self.current[path][1]), (self.current[path][0], "0" * 40)):
            with self.subTest(changed=changed):
                current = {**self.current, path: changed}
                with self.assertRaisesRegex(ValueError, "Source content or file mode changed"):
                    validate(self.manifest, current, self.baseline, self.changes)

    def test_incorrect_build_source_is_rejected(self):
        manifest = deepcopy(self.manifest)
        manifest["components"]["core"]["BEE"]["source"] = "0" * 40
        with self.assertRaisesRegex(ValueError, "BEE build do not match"):
            validate(manifest, self.current, self.baseline, self.changes)

    def test_unmapped_code_and_historical_source_changes_are_rejected(self):
        for path in ("backend/internal/core/unmapped.go", "functions/unapproved.py"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                validate(self.manifest, {**self.current, path: ("100644", "0" * 40)}, self.baseline, self.changes)

    def test_controlled_profile_import_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "runtime profile"):
            validate(self.manifest, {**self.current, "backend/config/bee-sit.json": ("100644", "0" * 40)}, self.baseline, self.changes)

    def test_no_implicit_permission_to_delete_docs(self):
        with self.assertRaisesRegex(ValueError, "Source content or file mode changed"):
            validate(self.manifest, self.current, self.baseline)

    def test_cleanup_record_cannot_delete_application_or_contract(self):
        for path in ("backend/cmd/core/main.go", "backend/docs/API_CONTRACT.md", "backend/docs/DATABASE.md"):
            record = deepcopy(self.maintenance)
            record["changes"] = [{"path": path, "before": list(self.archived[path]), "after": None}]
            current = {k: v for k, v in self.current.items() if k != path}
            with self.subTest(path=path), self.assertRaisesRegex(ValueError, "protected contracts"):
                documentation_updates(record, self.archived, current)

    def test_cleanup_record_requires_exact_history_and_current_object(self):
        for field in ("before", "after"):
            record = deepcopy(self.maintenance)
            item = next(x for x in record["changes"] if x["after"] is not None)
            item[field][1] = "0" * 40
            with self.subTest(field=field), self.assertRaises(ValueError):
                changes = documentation_updates(record, self.archived, self.current)
                validate(self.manifest, self.current, self.baseline, changes)

    def test_future_delivery_can_bind_new_readme_without_reusing_old_exception(self):
        path = "backend/README.md"
        current = {**self.current, path: ("100644", "1" * 40)}
        with self.assertRaisesRegex(ValueError, "Source content or file mode changed"):
            validate(self.manifest, current, self.baseline, self.changes)
        manifest = deepcopy(self.manifest)
        next(x for x in manifest["file_mapping"] if x["path"] == path)["git_object_id"] = "1" * 40
        self.assertEqual(validate(manifest, current, self.baseline, self.changes), len(manifest["file_mapping"]))


if __name__ == "__main__":
    unittest.main()
