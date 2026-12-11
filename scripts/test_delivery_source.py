"""Reject source drift and incorrect release provenance without external access."""
from copy import deepcopy
import json
import unittest

from check_delivery_source import ROOT, tree, validate, validate_increment, increment_source, documentation_updates


class DeliverySourceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.manifest = json.loads((ROOT / "governance/v2-base-delivery.json").read_text(encoding="utf-8"))
        # The original record binds its archived source, not every future HEAD.
        # Keep its regression fixture exact; current source needs its own delta.
        cls.current = tree(cls.manifest["components"]["core"]["local_sha"])
        cls.baseline = tree(cls.manifest["upstream_baseline"])
        cls.maintenance = json.loads((ROOT / "governance/core-documentation-maintenance.json").read_text(encoding="utf-8"))
        cls.archived = tree(cls.maintenance["source_commit"])
        cls.changes = documentation_updates(cls.maintenance, cls.archived, cls.current)
        for path, (_, after) in cls.changes.items():
            if after is None:
                cls.current.pop(path, None)
            else:
                cls.current[path] = after

    def test_archived_verified_mapping(self):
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


class IncrementalDeliverySourceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        DeliverySourceTests.setUpClass()

    def setUp(self):
        original = DeliverySourceTests
        self.manifest = deepcopy(original.manifest)
        self.current = dict(original.current)
        self.baseline = original.baseline
        self.maintenance = original.changes
        self.path = "backend/internal/core/task_notifications.go"
        self.new_path = "backend/internal/core/increment_fixture.go"
        self.manifest_oid = tree("HEAD")["governance/v2-base-delivery.json"][1]
        self.record = {
            "schema_version": 1,
            "base_manifest_git_object_id": self.manifest_oid,
            "canonical_source_commit": original.manifest["components"]["core"]["local_sha"],
            "components": {"core": {
                "company_sha": "1" * 40,
                "BEE": {"number": 1, "source": "1" * 40, "result": "SUCCESS"},
                "image_digest_ref": "fixture.invalid/core@sha256:" + "2" * 64,
                "evidence_ref": "synthetic-company-build-receipt",
            }},
            "changes": [],
        }
        self.add_change(self.path, ("100644", "3" * 40))
        self.add_change(self.new_path, ("100644", "4" * 40))

    def add_change(self, path, after):
        before = self.current.get(path)
        self.record["changes"].append({
            "path": path, "before": list(before) if before else None, "after": list(after),
            "company_path": path.split("/", 1)[1], "company_mode": after[0],
            "company_git_object_id": after[1], "correspondence": "same",
            "reason": "Synthetic changed-source fixture", "evidence_ref": "synthetic-fixed-file-readback",
        })
        self.current[path] = after

    def check(self, record=None, current=None, source=None):
        observed = self.current if current is None else current
        return validate_increment(self.manifest, self.record if record is None else record,
                                  observed, self.baseline, self.maintenance,
                                  observed if source is None else source, self.manifest_oid)

    def test_exact_increment_keeps_original_manifest_unchanged(self):
        archived = deepcopy(self.manifest)
        self.assertEqual(self.check(), 2)
        self.assertEqual(self.manifest, archived)
        self.assertEqual(self.manifest["components"], DeliverySourceTests.manifest["components"])

    def test_absent_increment_cannot_bypass_source_drift(self):
        with self.assertRaisesRegex(ValueError, "Source content or file mode changed"):
            validate(self.manifest, self.current, self.baseline, self.maintenance)

    def test_canonical_source_must_resolve_to_an_actual_git_commit(self):
        self.assertEqual(increment_source(self.record), tree(self.record["canonical_source_commit"]))
        record = deepcopy(self.record)
        record["canonical_source_commit"] = self.manifest_oid
        with self.assertRaisesRegex(ValueError, "fixed commit"):
            increment_source(record)
        record["canonical_source_commit"] = "HEAD"
        with self.assertRaisesRegex(ValueError, "canonical commit"):
            increment_source(record)

    def test_declared_company_difference_is_not_whole_source_equality(self):
        item = self.record["changes"][0]
        item.update(company_git_object_id="5" * 40, correspondence="different",
                    reason="Synthetic company-only call path retained; fixed file readback compared")
        self.assertEqual(self.check(), 2)

    def test_wrong_before_after_and_modes_are_rejected(self):
        for field in ("before", "after"):
            for replacement in (["100644", "6" * 40], ["100755", "3" * 40], ["120000", "3" * 40], None):
                record = deepcopy(self.record)
                record["changes"][0][field] = replacement
                with self.subTest(field=field, replacement=replacement), self.assertRaises(ValueError):
                    self.check(record=record)

    def test_new_file_requires_null_before_and_explicit_mapping(self):
        record = deepcopy(self.record)
        record["changes"][1]["before"] = ["100644", "7" * 40]
        with self.assertRaises(ValueError):
            self.check(record=record)
        record = deepcopy(self.record)
        record["changes"].pop()
        with self.assertRaisesRegex(ValueError, "Unmapped application source"):
            self.check(record=record)

    def test_missing_existing_change_and_stale_source_are_rejected(self):
        record = deepcopy(self.record)
        record["changes"].pop(0)
        with self.assertRaisesRegex(ValueError, "Source content or file mode changed"):
            self.check(record=record)
        source = dict(self.current)
        source[self.path] = ("100644", "8" * 40)
        with self.assertRaisesRegex(ValueError, "Fixed canonical source"):
            self.check(source=source)

    def test_fake_exact_or_fake_different_company_metadata_is_rejected(self):
        for patch in (
            {"company_git_object_id": "9" * 40}, {"company_mode": "100755"},
            {"company_git_object_id": "not-a-git-object"}, {"correspondence": "different"},
            {"company_path": "internal/core/other.go"}, {"evidence_ref": ""}, {"reason": " "},
        ):
            record = deepcopy(self.record)
            record["changes"][0].update(patch)
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                self.check(record=record)

    def test_build_source_result_digest_and_receipt_are_required(self):
        patches = (
            {"company_sha": "9" * 40},
            {"BEE": {"number": 1, "source": "9" * 40, "result": "SUCCESS"}},
            {"BEE": {"number": 1, "source": "1" * 40, "result": "FAILURE"}},
            {"BEE": {"number": True, "source": "1" * 40, "result": "SUCCESS"}},
            {"image_digest_ref": "fixture.invalid/core:latest"}, {"evidence_ref": ""},
            {"company_exact_files": 999},
        )
        for patch in patches:
            record = deepcopy(self.record)
            record["components"]["core"].update(patch)
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                self.check(record=record)

    def test_extra_unchanged_duplicate_or_out_of_scope_paths_are_rejected(self):
        unchanged = next(p for p in self.current if p.startswith("backend/internal/") and p != self.path and p != self.new_path)
        for path in (unchanged, "functions/unapproved.py", "backend/delivery/unapproved.json",
                     "backend/config/bee-sit.json", "frontend/unmapped-note.md", "backend/internal/../bad.go"):
            saved_current, saved_record = dict(self.current), deepcopy(self.record)
            after = self.current.get(path, ("100644", "a" * 40))
            self.add_change(path, after)
            with self.subTest(path=path), self.assertRaises(ValueError):
                self.check()
            self.current, self.record = saved_current, saved_record
        self.record["changes"].append(deepcopy(self.record["changes"][0]))
        with self.assertRaises(ValueError):
            self.check()

    def test_historical_functions_release_assets_and_deletions_still_fail(self):
        for path in ("functions/unapproved.py", "backend/delivery/unapproved.json"):
            current = {**self.current, path: ("100644", "a" * 40)}
            with self.subTest(path=path), self.assertRaisesRegex(ValueError, "Historical source"):
                self.check(current=current)
        existing = next(p for p in self.baseline if p.startswith("functions/"))
        current = {p: v for p, v in self.current.items() if p != existing}
        with self.assertRaisesRegex(ValueError, "Historical source"):
            self.check(current=current)

    def test_documentation_exception_cannot_be_extended_or_hide_other_changes(self):
        self.assertEqual(self.check(), 2)
        path = "backend/docs/API_CONTRACT.md"
        current = {**self.current, path: ("100644", "b" * 40)}
        with self.assertRaisesRegex(ValueError, "Source content or file mode changed"):
            self.check(current=current)
        current = {p: v for p, v in self.current.items() if p != path}
        with self.assertRaises(ValueError):
            self.check(current=current)

    def test_missing_unused_components_and_wrong_manifest_anchor_are_rejected(self):
        for components in ({}, {**self.record["components"], "portal": deepcopy(self.record["components"]["core"])}):
            record = deepcopy(self.record)
            record["components"] = components
            with self.assertRaisesRegex(ValueError, "component bindings"):
                self.check(record=record)
        self.record["base_manifest_git_object_id"] = "c" * 40
        with self.assertRaisesRegex(ValueError, "provenance"):
            self.check()


if __name__ == "__main__":
    unittest.main()
