"""Append the supplied channel-export schema without inventing vendor identities.

Reads metadata only. The frozen workbook headers and screenshot association are
separate from the existing UI/model observations; no business rows are imported.
"""
import argparse
import hashlib
import json
from pathlib import Path

BASE_SHA = "1ebdaa3fb499a49cfced4eea1b278e88a692290b15d704ef6a9e1a60a25ff61a"
BASELINE_FILE = "tencent-youshu-channel-baseline-20261211.json"
BASELINE_SHA = "70d0734afc7bbf1ab3c91dea6033750a5134e7a9b41ee99f1eb9c6340e99e739"
EXPORT_FILE = "tencent-youshu-channel-export-20261211.json"
ASSESSMENT_FILE = "tencent-youshu-channel-assessment-20261211.json"
VERSION = "2026-12-11-evidence-v2"


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def build(base_catalog, evidence_directory):
    directory = Path(evidence_directory)
    raw = Path(base_catalog).read_bytes()
    if sha(raw) != BASE_SHA:
        raise ValueError("published v1 bytes changed")
    baseline_raw = (directory / BASELINE_FILE).read_bytes()
    if sha(baseline_raw) != BASELINE_SHA:
        raise ValueError("supplement baseline changed")
    baseline = json.loads(baseline_raw)
    if baseline["base_catalog_sha256"] != BASE_SHA:
        raise ValueError("wrong supplement base")
    frozen = {}
    for item in baseline["files"]:
        name = item["file"]
        if name not in (EXPORT_FILE, ASSESSMENT_FILE) or name in frozen:
            raise ValueError("unexpected supplement input")
        data = (directory / name).read_bytes()
        if sha(data) != item["sha256"]:
            raise ValueError("frozen supplement mismatch: " + name)
        frozen[name] = (data, json.loads(data))
    if set(frozen) != {EXPORT_FILE, ASSESSMENT_FILE}:
        raise ValueError("missing supplement evidence")
    export = frozen[EXPORT_FILE][1]
    assessment = frozen[ASSESSMENT_FILE][1]
    provenance = export["provenance"]
    if export["kind"] != "USER_PROVIDED_EXPORT_SCHEMA" or provenance["report_id"] != "916" or provenance["application_id"] != "9" or assessment["dataset_id"] != "candidate-17" or assessment["backend_observation"]["model_configuration_acquired"] is not False:
        raise ValueError("unreviewed export association")
    if len(export["sheets"]) != 1:
        raise ValueError("unexpected export sheets")
    columns = export["sheets"][0]["columns"]
    if len(columns) != 24 or any(c["position"] != i or not isinstance(c["name"], str) or not c["name"].strip() for i, c in enumerate(columns)):
        raise ValueError("invalid frozen column order")
    catalog = json.loads(raw)
    catalog["catalog_version"] = VERSION
    new_sources = [
        (BASELINE_FILE, "frozen_baseline", baseline_raw),
        (ASSESSMENT_FILE, "source_assessment", frozen[ASSESSMENT_FILE][0]),
        (EXPORT_FILE, "provided_export_schema", frozen[EXPORT_FILE][0]),
    ]
    for name, kind, data in new_sources:
        if any(s["id"] == name for s in catalog["sources"]):
            raise ValueError("duplicate supplement source")
        catalog["sources"].append(dict(id=name, kind=kind, evidence_file=name,
            evidence_sha256=sha(data), origin=None, path=None, article_id=None,
            checked_at="2026-12-11"))
    catalog["baseline_source_id"] = BASELINE_FILE
    catalog["assessment_source_id"] = ASSESSMENT_FILE
    target = next(d for d in catalog["datasets"] if d["id"] == "candidate-17")
    if target["locator"]["report_id"] != "916" or target["model_fields"]:
        raise ValueError("base report identity changed")
    target["export_fields"] = [dict(
        id=f"export-{i:03d}", name=c["name"], raw_label=c["name"],
        role="export_column", group_label=provenance["matched_export_group"],
        group_order=1, position=i, raw_position=None, source_id=EXPORT_FILE,
        source_pointer=f"/sheets/0/columns/{i}", semantic_status="unknown",
        attributes={k: None for k in ("definition", "unit", "grain", "refresh_frequency", "formula")},
        verified_attributes=[], references=[], parent_candidates=[])
        for i, c in enumerate(columns)]
    target["gaps"] += [
        "导出24列已核对；对应后台模型身份与两个页签完整配置仍待核实",
        "本次报表读取接口返回500，不能将页面兜底提示视为实际数据源未配置的证明",
        "场景值/渠道编码关系与跨日、跨渠道UV去重和归因口径",
    ]
    catalog["coverage"]["export_column_occurrences"] = len(columns)
    return catalog


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-catalog", required=True, type=Path)
    parser.add_argument("--evidence-directory", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    result = build(args.base_catalog, args.evidence_directory)
    if args.output.name != f"tencent-youshu.{VERSION}.json":
        raise ValueError("output must use the new immutable version filename")
    raw = (json.dumps(result, ensure_ascii=False, indent=2) + "\n").encode()
    with args.output.open("xb") as handle:
        handle.write(raw)
    print(json.dumps(dict(version=VERSION, sha256=sha(raw), export_columns=24)))


if __name__ == "__main__":
    main()
