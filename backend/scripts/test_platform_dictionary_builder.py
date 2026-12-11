import json
import tempfile
import unittest
from pathlib import Path
import build_platform_dictionary as builder

class PlatformDictionaryBuilderTest(unittest.TestCase):
    def test_reference_attributes_keep_explicit_source_grain(self):
        result = builder.reference_attributes({"definition_from_document": "每日原文定义", "grain_from_explicit_text": "每日", "update_frequency": None, "physical_data_type": "not-a-semantic-attribute"})
        self.assertEqual(result["grain"], "每日")
        self.assertEqual(result["definition"], "每日原文定义")
        self.assertIsNone(result["unit"])
        self.assertNotIn("physical_data_type", result)

    def test_unfrozen_node_two_evidence_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "node2-source-baseline.json").write_text(json.dumps({"status": "PENDING"}), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "not frozen"):
                builder.build(root)

    def test_changed_frozen_evidence_is_rejected_before_import(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "fields-live.json").write_text("changed", encoding="utf-8")
            (root / "node2-source-baseline.json").write_text(json.dumps({"status": "NODE_2_EVIDENCE_AND_GAPS_FROZEN", "files": [{"file": "fields-live.json", "sha256": "0" * 64}], "metadata_and_quality_files": []}), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "frozen evidence mismatch"):
                builder.build(root)

if __name__ == "__main__":
    unittest.main()
