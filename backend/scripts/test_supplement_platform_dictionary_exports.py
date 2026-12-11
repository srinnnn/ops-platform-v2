import json
from copy import deepcopy
import tempfile
import unittest
from pathlib import Path

from supplement_platform_dictionary_exports import (
    ASSESSMENT_FILE, BASELINE_FILE, BASE_SHA, EXPORT_FILE, VERSION, build, sha,
    CONFIGURED_VERSION, LIVE_BASELINE_FILE, LIVE_CONFIG_FILE, LIVE_TABS_FILE,
    LIVE_ASSESSMENT_FILE, NOTE_CONFLICT_WARNING, V2_SHA, bind_export_table,
    build_configured, report_notes, widget_occurrences,
)

ROOT = Path(__file__).resolve().parents[2]
BASE = ROOT / "backend/internal/core/platform_dictionary_catalogs/tencent-youshu.2026-12-11-evidence-v1.json"
EVIDENCE = ROOT / "governance/evidence"
V2 = BASE.with_name(f"tencent-youshu.{VERSION}.json")


class ExportSupplementTest(unittest.TestCase):
    def test_export_structure_is_separate_and_reproducible(self):
        result = build(BASE, EVIDENCE)
        committed = ROOT / f"backend/internal/core/platform_dictionary_catalogs/tencent-youshu.{VERSION}.json"
        self.assertEqual(result, json.loads(committed.read_bytes()))
        self.assertEqual(sha((json.dumps(result, ensure_ascii=False, indent=2) + "\n").encode()), V2_SHA)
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


class ConfiguredSupplementTest(unittest.TestCase):
    def test_v3_is_reproducible_and_only_appends_evidence_to_target(self):
        result = build_configured(V2, EVIDENCE)
        committed = BASE.with_name(f"tencent-youshu.{CONFIGURED_VERSION}.json")
        encoded = (json.dumps(result, ensure_ascii=False, indent=2) + "\n").encode()
        self.assertEqual(encoded, committed.read_bytes())
        self.assertEqual(result, build_configured(V2, EVIDENCE))
        self.assertEqual(sha(V2.read_bytes()), V2_SHA)
        previous = json.loads(V2.read_bytes())
        for old, new in zip(previous["datasets"], result["datasets"]):
            self.assertEqual(old["ui_fields"], new["ui_fields"])
            self.assertEqual(old["reference_source_ids"], new["reference_source_ids"])
            if old["id"] != "candidate-17":
                self.assertEqual(old, new)
        self.assertEqual(previous["definitions"], result["definitions"])
        self.assertEqual(previous["conventions"], result["conventions"])
        sources = {source["id"]:source for source in result["sources"]}
        self.assertEqual((sources[LIVE_TABS_FILE]["kind"], sources[LIVE_TABS_FILE]["origin"], sources[LIVE_TABS_FILE]["path"]),
                         ("ui_observation", "https://youshu.tencent.com", None))
        for dataset in result["datasets"]:
            for source_id in dataset["reference_source_ids"]:
                self.assertEqual(sources[source_id]["kind"], "official_document")
        expected_coverage = {**previous["coverage"], "named_configuration_occurrences":735,
                             "complete_configuration_reports":8}
        self.assertEqual(result["coverage"], expected_coverage)

    def test_all_returned_fields_keep_exact_identity_and_nested_source_location(self):
        result = build_configured(V2, EVIDENCE)
        target = next(d for d in result["datasets"] if d["id"] == "candidate-17")
        config = json.loads((EVIDENCE / LIVE_CONFIG_FILE).read_bytes())
        occurrences = list(widget_occurrences(config["widgets"]))
        self.assertEqual(len(target["widgets"]), 168)
        self.assertEqual(len(target["model_fields"]), 425)
        self.assertEqual(target["configuration_status"], "complete_single_response")
        self.assertEqual(target["coverage_status"], "partial")
        self.assertEqual(target["complete_configuration_source_id"], LIVE_CONFIG_FILE)
        graph = {w["id"]:w for w in target["widgets"]}
        models = {m["source_pointer"]:m for m in target["model_fields"]}
        missing = []
        for pointer, observed in occurrences:
            widget = graph[observed["widget_id"]]
            self.assertEqual(widget["title"], observed["title"])
            self.assertEqual(widget["parent_id"], observed["parent_id"] or None)
            self.assertEqual(widget["children"], [c["widget_id"] for c in observed["children"]])
            if not observed["fields_returned"]:
                missing.append(observed["widget_id"])
                self.assertFalse(any(m["widget_id"] == observed["widget_id"] for m in models.values()))
            for index, observed_field in enumerate(observed["fields"]):
                model = models[f"{pointer}/fields/{index}"]
                for key, original in (("name","widget_field_name"),("widget_id","widget_id"),
                        ("model_field_id","field_id"),("widget_field_id","widget_field_id"),
                        ("raw_field_type_code","field_type"),("raw_table_field_type_code","table_field_type")):
                    self.assertEqual(model[key], observed_field[original])
                self.assertEqual(model["position"], index)
                self.assertEqual(model["source_id"], LIVE_CONFIG_FILE)
                self.assertEqual(model["semantic_status"], "unknown")
                self.assertTrue(all(v is None for v in model["attributes"].values()))
                self.assertTrue(all(model[k] is None for k in ("physical_column_name","physical_type","api_key")))
                self.assertEqual(model["references"], [])
                self.assertEqual(model["verified_attributes"], [])
        self.assertEqual(len(missing), 95)
        assessment = json.loads((EVIDENCE / LIVE_ASSESSMENT_FILE).read_bytes())
        self.assertEqual(missing, [w["widget_id"] for w in assessment["backend_observation"]["fields_not_returned_widgets"]])
        self.assertTrue(any("95个子组件未返回fields" in gap for gap in target["gaps"]))

    def test_export_binding_is_a_full_24_column_match_and_preserves_unknowns(self):
        result = build_configured(V2, EVIDENCE)
        target = next(d for d in result["datasets"] if d["id"] == "candidate-17")
        previous = next(d for d in json.loads(V2.read_bytes())["datasets"] if d["id"] == "candidate-17")
        for old, field in zip(previous["export_fields"], target["export_fields"]):
            self.assertEqual({k:v for k,v in field.items() if k != "parent_candidates"},
                             {k:v for k,v in old.items() if k != "parent_candidates"})
            self.assertEqual(field["parent_candidates"], [{"widget_id":35605880,"title":"二级渠道明细表"}])
        models = [m for m in target["model_fields"] if m["widget_id"] == 35605880]
        widget = next(w for w in target["widgets"] if w["id"] == 35605880)
        for change in ("missing_export","wrong_export_position","swap_export_names","missing_model","extra_model"):
            with self.subTest(change=change):
                exports, mutated = deepcopy(target["export_fields"]), deepcopy(models)
                if change == "missing_export":exports.pop()
                elif change == "wrong_export_position":exports[3]["position"] = 4
                elif change == "swap_export_names":exports[0]["name"],exports[1]["name"] = exports[1]["name"],exports[0]["name"]
                elif change == "missing_model":mutated.pop()
                else:mutated.append({**mutated[-1],"name":"","position":24})
                with self.assertRaisesRegex(ValueError, "all 24"):
                    bind_export_table(exports, mutated, widget)

    def test_all_notes_are_original_text_and_conflicts_are_not_chosen(self):
        config = json.loads((EVIDENCE / LIVE_CONFIG_FILE).read_bytes())
        result = build_configured(V2, EVIDENCE)
        notes = next(d for d in result["datasets"] if d["id"] == "candidate-17")["report_notes"]
        self.assertEqual(len(notes), 7)
        for index, (observed, note) in enumerate(zip(config["notes"], notes)):
            self.assertEqual(note["id"], f"note-{index:03d}")
            self.assertEqual(note["widget_id"], observed["widget_id"])
            self.assertEqual(note["content"], observed["note"])
            self.assertEqual(note["source_pointer"], f"/notes/{index}/note")
            self.assertEqual(note["source_id"], LIVE_CONFIG_FILE)
            self.assertIn("下单支付转化率", note["content"])
            self.assertIn("支付用户数/浏览用户数", note["content"])
            self.assertIn("下单用户数/支付用户数", note["content"])
            self.assertEqual(note["warnings"], [NOTE_CONFLICT_WARNING])
        # 纯合成说明：重复相同表达不构成冲突；同名跨段不同表达都保留警示。
        synthetic = [{"widget_id":1,"note":"合成率：甲/乙\n合成率：甲/乙"},
                     {"widget_id":2,"note":"合成率:乙/甲"}]
        self.assertEqual(report_notes(synthetic[:1], "synthetic")[0]["warnings"], [])
        self.assertTrue(all(n["warnings"] == [NOTE_CONFLICT_WARNING] for n in report_notes(synthetic, "synthetic")))

    def test_frozen_live_inputs_and_v2_cannot_be_changed(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            names = (LIVE_BASELINE_FILE,LIVE_CONFIG_FILE,LIVE_TABS_FILE,LIVE_ASSESSMENT_FILE)
            for name in names:(directory / name).write_bytes((EVIDENCE / name).read_bytes())
            for name in names:
                original = (directory / name).read_bytes()
                (directory / name).write_bytes(original + b" ")
                with self.assertRaisesRegex(ValueError, "changed|mismatch"):
                    build_configured(V2, directory)
                (directory / name).write_bytes(original)
            altered = directory / "v2.json"
            altered.write_bytes(b" " + V2.read_bytes())
            with self.assertRaisesRegex(ValueError, "published v2 bytes changed"):
                build_configured(altered, EVIDENCE)


if __name__ == "__main__":
    unittest.main()
