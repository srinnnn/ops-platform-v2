import json
import tempfile
import unittest
from pathlib import Path

from supplement_platform_dictionary_exports import (
    ASSESSMENT_FILE, BASELINE_FILE, BASE_SHA, EXPORT_FILE, VERSION, build, sha,
)

ROOT = Path(__file__).resolve().parents[2]
BASE = ROOT / "backend/internal/core/platform_dictionary_catalogs/tencent-youshu.2026-12-11-evidence-v1.json"
EVIDENCE = ROOT / "governance/evidence"


class ExportSupplementTest(unittest.TestCase):
    def test_export_structure_is_separate_and_reproducible(self):
        result = build(BASE, EVIDENCE)
        committed = ROOT / f"backend/internal/core/platform_dictionary_catalogs/tencent-youshu.{VERSION}.json"
        self.assertEqual(result, json.loads(committed.read_bytes()))
        self.assertEqual(sha(BASE.read_bytes()), BASE_SHA)
        base = json.loads(BASE.read_bytes())
        for previous, current in zip(base["datasets"], result["datasets"]):
            self.assertEqual(previous["ui_fields"], current["ui_fields"])
            self.assertEqual(previous["model_fields"], current["model_fields"])
        target = next(d for d in result["datasets"] if d["id"] == "candidate-17")
        headers = json.loads((EVIDENCE / EXPORT_FILE).read_bytes())["sheets"][0]["columns"]
        self.assertEqual([f["name"] for f in target["export_fields"]], [c["name"] for c in headers])
        self.assertEqual(len(target["export_fields"]), 24)
        self.assertEqual(target["model_fields"], [])
        for field in target["export_fields"]:
            self.assertEqual(field["semantic_status"], "unknown")
            self.assertTrue(all(v is None for v in field["attributes"].values()))
            self.assertEqual(field["references"], [])
            self.assertNotIn("model_field_id", field)

    def test_modified_frozen_evidence_is_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            for name in (BASELINE_FILE, EXPORT_FILE, ASSESSMENT_FILE):
                (directory / name).write_bytes((EVIDENCE / name).read_bytes())
            for name in (BASELINE_FILE, EXPORT_FILE, ASSESSMENT_FILE):
                original = (directory / name).read_bytes()
                (directory / name).write_bytes(original + b" ")
                with self.assertRaisesRegex(ValueError, "changed|mismatch"):
                    build(BASE, directory)
                (directory / name).write_bytes(original)

    def test_published_base_cannot_be_reformatted(self):
        with tempfile.TemporaryDirectory() as temporary:
            altered = Path(temporary) / "base.json"
            altered.write_bytes(b" " + BASE.read_bytes())
            with self.assertRaisesRegex(ValueError, "published v1 bytes changed"):
                build(altered, EVIDENCE)


if __name__ == "__main__":
    unittest.main()
