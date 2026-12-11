"""Append the supplied channel-export schema without inventing vendor identities.

Reads metadata only. The frozen workbook headers and screenshot association are
separate from the existing UI/model observations; no business rows are imported.
"""
import argparse
import hashlib
import json
import re
from pathlib import Path

BASE_SHA = "1ebdaa3fb499a49cfced4eea1b278e88a692290b15d704ef6a9e1a60a25ff61a"
BASELINE_FILE = "tencent-youshu-channel-baseline-20261211.json"
BASELINE_SHA = "70d0734afc7bbf1ab3c91dea6033750a5134e7a9b41ee99f1eb9c6340e99e739"
EXPORT_FILE = "tencent-youshu-channel-export-20261211.json"
ASSESSMENT_FILE = "tencent-youshu-channel-assessment-20261211.json"
VERSION = "2026-12-11-evidence-v2"
CONFIGURED_VERSION = "2026-12-11-evidence-v3"
V2_SHA = "fd6ea165681dfd4c009c0870342684187852ed6f38b57697fc1cf32dd9e2059d"
LIVE_BASELINE_FILE = "tencent-youshu-channel-live-baseline-20261211.json"
LIVE_BASELINE_SHA = "a2972d73e5d008f593be2031bbe6789264fe1a2ad17aacc951fe71e49d788cd4"
LIVE_CONFIG_FILE = "youshu-channel-config-live-fields-20261211.json"
LIVE_TABS_FILE = "youshu-channel-tabs-live-20261211.json"
LIVE_ASSESSMENT_FILE = "tencent-youshu-channel-live-assessment-20261211.json"
NOTE_CONFLICT_WARNING = "原文同名说明存在不同计算表达，未自动选用。"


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


def widget_occurrences(widgets, pointer="/widgets", parent=None):
    """Keep nested response locations rather than flattening their source paths."""
    for index, widget in enumerate(widgets):
        location = f"{pointer}/{index}"
        if (widget["parent_id"] or None) != parent:
            raise ValueError("widget parent differs from nested response")
        yield location, widget
        yield from widget_occurrences(widget["children"], location + "/children", widget["widget_id"])


def bind_export_table(exports, models, widget):
    """A full ordered table match is required; a shared name proves nothing."""
    fields = [field for field in models if field["widget_id"] == widget["id"]]
    if (len(exports) != 24 or len(fields) != 24
            or any(field["position"] != index for index, field in enumerate(exports))
            or any(field["position"] != index for index, field in enumerate(fields))
            or [field["name"] for field in exports] != [field["name"] for field in fields]):
        raise ValueError("export table requires all 24 names and positions in order")
    for field in exports:
        field["parent_candidates"] = [{"widget_id": widget["id"], "title": widget["title"]}]


def report_notes(notes, source_id):
    definitions = {}
    labels_by_note = []
    for note in notes:
        labels = set()
        for line in note["note"].splitlines():
            parts = re.split(r"[：:]", line, maxsplit=1)
            if len(parts) == 2 and all(part.strip() for part in parts):
                label, expression = (part.strip() for part in parts)
                definitions.setdefault(label, set()).add(expression)
                labels.add(label)
        labels_by_note.append(labels)
    conflicts = {label for label, expressions in definitions.items() if len(expressions) > 1}
    return [dict(id=f"note-{index:03d}", widget_id=note["widget_id"], content=note["note"],
                 source_id=source_id, source_pointer=f"/notes/{index}/note",
                 warnings=[NOTE_CONFLICT_WARNING] if labels_by_note[index] & conflicts else [])
            for index, note in enumerate(notes)]


def build_configured(v2_catalog, evidence_directory):
    directory = Path(evidence_directory)
    raw = Path(v2_catalog).read_bytes()
    if sha(raw) != V2_SHA:
        raise ValueError("published v2 bytes changed")
    baseline_raw = (directory / LIVE_BASELINE_FILE).read_bytes()
    if sha(baseline_raw) != LIVE_BASELINE_SHA:
        raise ValueError("live supplement baseline changed")
    baseline = json.loads(baseline_raw)
    if baseline["base_catalog_sha256"] != V2_SHA:
        raise ValueError("wrong live supplement base")
    expected = {LIVE_CONFIG_FILE, LIVE_TABS_FILE, LIVE_ASSESSMENT_FILE}
    frozen = {}
    for item in baseline["files"]:
        name = item["file"]
        if name not in expected or name in frozen:
            raise ValueError("unexpected live supplement input")
        data = (directory / name).read_bytes()
        if sha(data) != item["sha256"]:
            raise ValueError("frozen live supplement mismatch: " + name)
        frozen[name] = data, json.loads(data)
    if set(frozen) != expected:
        raise ValueError("missing live supplement evidence")
    config = frozen[LIVE_CONFIG_FILE][1]
    tabs = frozen[LIVE_TABS_FILE][1]
    if (config["kind"] != "SANITIZED_OBSERVED_WIDGET_LIST" or config["status_code"] != 0
            or config["origin"] != "https://bi.zhls.qq.com" or config["path"] != "/server/api/widget/list"
            or config["portal_id"] != 3604 or config["page_id"] != 144339
            or tabs["report_id"] != "916" or tabs["application_id"] != "9"):
        raise ValueError("unreviewed live report identity")
    occurrences = list(widget_occurrences(config["widgets"]))
    if (len(config["widgets"]) != 73 or len(occurrences) != 168
            or len({widget["widget_id"] for _, widget in occurrences}) != 168
            or sum(not widget["fields_returned"] for _, widget in occurrences) != 95):
        raise ValueError("frozen widget coverage differs")
    catalog = json.loads(raw)
    target = next(d for d in catalog["datasets"] if d["id"] == "candidate-17")
    if (target["locator"]["report_id"] != "916" or target["model_fields"]
            or target["configuration_status"] == "complete_single_response"):
        raise ValueError("v2 report identity or configuration changed")
    widgets, models = [], []
    for pointer, widget in occurrences:
        widgets.append(dict(id=widget["widget_id"], title=widget["title"], raw_type_code=widget["type_id"],
                            parent_id=widget["parent_id"] or None,
                            children=[child["widget_id"] for child in widget["children"]]))
        if not widget["fields_returned"] and widget["fields"]:
            raise ValueError("unreturned fields cannot contain model entries")
        for index, field in enumerate(widget["fields"]):
            if (field["widget_id"] != widget["widget_id"] or not isinstance(field["widget_field_name"], str)
                    or not field["widget_field_name"].strip()):
                raise ValueError("invalid returned model identity")
            models.append(dict(id=f"model-{widget['widget_id']}-{index}", name=field["widget_field_name"],
                widget_id=widget["widget_id"], position=index, model_field_id=field["field_id"],
                widget_field_id=field["widget_field_id"], raw_field_type_code=field["field_type"],
                raw_table_field_type_code=field["table_field_type"], physical_column_name=None,
                physical_type=None, api_key=None, source_id=LIVE_CONFIG_FILE,
                source_pointer=f"{pointer}/fields/{index}", semantic_status="unknown",
                attributes={key: None for key in ("definition", "unit", "grain", "refresh_frequency", "formula")},
                verified_attributes=[], references=[]))
    if len(models) != 425 or len(config["notes"]) != 7:
        raise ValueError("frozen model or note occurrence count differs")
    table = next(widget for widget in widgets if widget["id"] == 35605880)
    if table["title"] != "二级渠道明细表":
        raise ValueError("export table title differs")
    bind_export_table(target["export_fields"], models, table)
    target.update(widgets=widgets, model_fields=models, configuration_status="complete_single_response",
                  complete_configuration_source_id=LIVE_CONFIG_FILE,
                  report_notes=report_notes(config["notes"], LIVE_CONFIG_FILE))
    target["gaps"] = [gap for gap in target["gaps"] if gap not in (
        "导出24列已核对；对应后台模型身份与两个页签完整配置仍待核实",
        "本次报表读取接口返回500，不能将页面兜底提示视为实际数据源未配置的证明")]
    target["gaps"] += [
        "本次完整配置响应中95个子组件未返回fields，不等于没有字段；页面和平台字段覆盖仍为部分",
        "导出24列已按整表名称和顺序关联二级渠道明细表；物理/API身份与统计口径仍待核实",
        "7段原文说明独立保留；同名计算表达冲突未选用，未自动回填任何字段定义",
    ]
    catalog["catalog_version"] = CONFIGURED_VERSION
    catalog["baseline_source_id"] = LIVE_BASELINE_FILE
    catalog["assessment_source_id"] = LIVE_ASSESSMENT_FILE
    for name, kind, data in (
        (LIVE_BASELINE_FILE, "frozen_baseline", baseline_raw),
        (LIVE_ASSESSMENT_FILE, "source_assessment", frozen[LIVE_ASSESSMENT_FILE][0]),
        (LIVE_TABS_FILE, "ui_observation", frozen[LIVE_TABS_FILE][0]),
        (LIVE_CONFIG_FILE, "model_configuration", frozen[LIVE_CONFIG_FILE][0]),
    ):
        if any(source["id"] == name for source in catalog["sources"]):
            raise ValueError("duplicate live supplement source")
        source_data = json.loads(data)
        catalog["sources"].append(dict(id=name, kind=kind, evidence_file=name,
            evidence_sha256=sha(data), origin=source_data.get("origin"),
            path=None if kind == "ui_observation" else source_data.get("path"),
            article_id=None, checked_at="2026-12-11"))
    catalog["coverage"]["named_configuration_occurrences"] += len(models)
    catalog["coverage"]["complete_configuration_reports"] += 1
    return catalog


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-catalog", required=True, type=Path)
    parser.add_argument("--evidence-directory", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--configured", action="store_true", help="append frozen live configuration to immutable v2")
    args = parser.parse_args()
    result = (build_configured if args.configured else build)(args.base_catalog, args.evidence_directory)
    version = CONFIGURED_VERSION if args.configured else VERSION
    if args.output.name != f"tencent-youshu.{version}.json":
        raise ValueError("output must use the new immutable version filename")
    raw = (json.dumps(result, ensure_ascii=False, indent=2) + "\n").encode()
    with args.output.open("xb") as handle:
        handle.write(raw)
    print(json.dumps(dict(version=version, sha256=sha(raw), export_columns=24)))


if __name__ == "__main__":
    main()
