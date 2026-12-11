"""Build the reviewed catalog from a hash-frozen, local metadata evidence bundle.
No network, business queries or dependency installation. Output is a new version.
"""
import argparse
import hashlib
import json
from pathlib import Path
from urllib.parse import urlsplit, parse_qs

VERSION = "2026-12-11-evidence-v1"
ATTRS = ("definition", "unit", "grain", "refresh_frequency", "formula")
STATUS = {"无依据": "unknown", "仅相关": "related_reference", "参考候选": "related_reference", "同页官方文档匹配": "document_matched", "本页直接说明": "configuration_label_explicit"}


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def reference_attributes(record):
    source_keys = {"definition": "definition_from_document", "grain": "grain_from_explicit_text", "refresh_frequency": "update_frequency", "formula": "formula_explicit"}
    return {key: record.get(source_keys.get(key, key)) for key in ATTRS}


def build(directory):
    directory = Path(directory)
    def read(name):
        return json.loads((directory / name).read_text(encoding="utf-8-sig"))
    baseline = read("node2-source-baseline.json")
    if baseline["status"] != "NODE_2_EVIDENCE_AND_GAPS_FROZEN":
        raise ValueError("node 2 evidence is not frozen")
    pins = {x["file"]: x["sha256"] for x in baseline["files"] + baseline["metadata_and_quality_files"]}
    for name, expected in pins.items():
        if Path(name).name != name or digest((directory / name).read_bytes()) != expected:
            raise ValueError("frozen evidence mismatch: " + name)
    live, cross, reference = read("fields-live.json"), read("field-source-crosswalk.json"), read("fields-official-reference.json")
    sources, definitions = {}, {}
    def source(name, kind, origin=None, path=None, article_id=None):
        key = name
        if key not in sources:
            if name == "node2-source-baseline.json":
                sha = digest((directory / name).read_bytes())
            else:
                sha = pins[name]
            sources[key] = dict(id=key, kind=kind, evidence_file=name, evidence_sha256=sha,
                                origin=origin, path=path, article_id=article_id, checked_at="2026-12-11")
        return key
    base_id = source("node2-source-baseline.json", "frozen_baseline")
    ui_source = source("fields-live.json", "ui_observation", "https://youshu.tencent.com")
    cross_source = source("field-source-crosswalk.json", "source_assessment")
    def official_source(url):
        parsed = urlsplit(url)
        if parsed.scheme != "https" or parsed.username or parsed.port or parsed.hostname not in ("mp.zhls.qq.com", "youshu.tencent.com"):
            raise ValueError("unreviewed official reference origin")
        if parsed.hostname == "mp.zhls.qq.com" and parsed.path == "/youshu-docs/manual/youshu/metrics.html" and not parsed.query:
            return source("fields-official-reference.json", "official_document", "https://mp.zhls.qq.com", parsed.path)
        query = parse_qs(parsed.query)
        if parsed.hostname == "youshu.tencent.com" and parsed.path == "/portal-web/help.html" and set(query) == {"p"} and len(query["p"]) == 1:
            article_id = int(query["p"][0])
            # The article body is referenced by the frozen, reviewed reference bundle.
            if not any(x["article_id"] == article_id for x in reference["official_article_sources"]):
                raise ValueError("unreviewed official article")
            key = "official-article-" + str(article_id)
            sources[key] = dict(id=key, kind="official_document", evidence_file="fields-official-reference.json", evidence_sha256=pins["fields-official-reference.json"], origin="https://youshu.tencent.com", path=parsed.path, article_id=article_id, checked_at="2026-12-11")
            return key
        raise ValueError("unreviewed official reference path")
    def reference_links(items, matched_status=False):
        result=[]
        for ref in items:
            rid=ref.get("record_id")
            if not rid or not ref.get("source_url"):
                continue
            source_id=official_source(ref["source_url"])
            attrs=dict(definition=ref.get("definition_reference_only"), unit=ref.get("unit_reference_only"), grain=ref.get("grain_reference_only"), refresh_frequency=ref.get("update_frequency_reference_only"), formula=ref.get("formula_reference_only"))
            item=dict(id=rid, source_id=source_id, label=ref.get("raw_document_label", ""), document_path=ref.get("document_path", []), location=ref.get("source_location"), attributes=attrs, conflict_group=ref.get("source_conflict_group"), warnings=[])
            if rid in definitions:
                # Some crosswalk entries omit reference attributes. Always retain
                # the full reference from the reviewed official record below.
                pass
            else:
                raw_record=next((x for x in reference["classified_records"] if x["record_id"]==rid),None)
                if raw_record is None:
                    raise ValueError("reference does not exist in frozen official evidence")
                item.update(label=raw_record["label"], document_path=raw_record["document_path"], location=raw_record["location"], attributes=reference_attributes(raw_record))
                item["warnings"] = list(dict.fromkeys(raw_record.get("flags", []) + ref.get("source_flags", [])))
                definitions[rid]=item
            applies=ref.get("applicable_to_this_live_group_verified",ref.get("applicable_to_this_configuration_verified",False))
            result.append(dict(reference_id=rid, relation="matched" if matched_status and applies else "reference_only"))
        return result
    ui_cross={x["live_source_pointer"]:x for x in cross["records"]}
    for ledger in cross["other_candidate_reference_ledger"]:
        for f in ledger["field_ledger"]:
            ui_cross[f["live_source_pointer"]]=f
    cfg_cross={}
    for x in cross["configuration_field_crosswalk"]:
        cfg_cross[(x["configuration_evidence_file"], tuple(x["widget_tree_position"]), x["field_index_in_widget"])]=x
    config_by_page={x["live_page_pointer"]:x for x in cross["configuration_report_summaries"]}
    gap=read("gap-recheck-summary.json")
    unavailable={x["name"] for x in gap["current_datasource_unavailable"]}
    native={x["name"]:x["interpretation"] for x in gap["native_coverage_limits"]}
    datasets=[]
    for page_index, page in enumerate(live["records"]):
        pointer="/records/"+str(page_index)
        candidate=dict(id="candidate-"+str(page_index+1).zfill(2), name=page["name"], section=page["section"], navigation_group=page["group"],
                       locator=dict(origin="https://youshu.tencent.com",path=page["path"], report_id=page.get("rId"), application_id=page.get("app_id")),
                       source_standardness="unverified", evidence_status="datasource_not_configured" if page["name"] in unavailable else "observed", configuration_status="unverified", coverage_status="partial", gaps=list(page.get("open_gaps",[])),
                       ui_fields=[], model_fields=[], unnamed_configuration_entries=[], widgets=[], reference_source_ids=[], complete_configuration_source_id=None)
        if page["name"] in native:
            candidate["gaps"].append(native[page["name"]])
        if page["name"] in unavailable:
            candidate["gaps"].append("当前报表数据源未配置；未取得字段，不表示报表无字段。")
            candidate["configuration_status"]="datasource_not_configured"
        ledger=next((x for x in cross["other_candidate_reference_ledger"] if x["live_source_page_pointer"]==pointer),None)
        if ledger:
            candidate["reference_source_ids"]=[official_source(url) for url in ledger["official_article_context_sources"]]
        for index, field in enumerate(page["fields"]):
            field_pointer=pointer+"/fields/"+str(index)
            assessment=ui_cross[field_pointer]
            status=STATUS[assessment.get("semantic_source_status",assessment.get("source_status"))]
            a=assessment.get("attributes",assessment)
            attrs={k:a.get(k) for k in ATTRS}
            parent=assessment.get("configuration_parent_resolution")
            parent_candidates=[]
            if parent:
                parent_candidates=parent.get("candidate_configuration_parents",[])
            role=field.get("ui_role","unverified")
            item=dict(id="ui-"+str(index).zfill(3), name=field["label"], raw_label=field.get("raw_label",field["label"]), role=role,
                      group_label=field.get("group"), group_order=field.get("group_order",0), position=index,
                      raw_position=field.get("raw_source"), source_id=ui_source, source_pointer=field_pointer,
                      semantic_status=status, attributes=attrs, verified_attributes=[k for k in ATTRS if attrs[k] is not None],
                      references=reference_links(assessment.get("official_references",assessment.get("official_reference_candidates",[])),status=="document_matched"),
                      parent_candidates=[dict(widget_id=x["backend_widget_id"],title=x["title"]) for x in parent_candidates])
            candidate["ui_fields"].append(item)
        if pointer in config_by_page:
            config_info=config_by_page[pointer];filename=config_info["evidence_file"];config=read(filename)
            sid=source(filename,"model_configuration",config["source_endpoint"]["origin"],config["source_endpoint"]["path"])
            candidate["configuration_status"]="complete_single_response"
            candidate["complete_configuration_source_id"]=sid
            def widget(w, tree_position, parent_id, source_pointer):
                node=dict(id=w["backend_widget_id"],title=w["title"],raw_type_code=w["configuration_type_code"],parent_id=parent_id,children=[x["backend_widget_id"] for x in w["children"]])
                candidate["widgets"].append(node)
                for fi, field in enumerate(w["fields"]):
                    ass=cfg_cross[(filename,tuple(tree_position),fi)]
                    attrs={k:ass.get(k) for k in ATTRS}
                    entry=dict(id="model-"+str(w["backend_widget_id"])+"-"+str(fi), name=field["widget_field_name"], widget_id=w["backend_widget_id"],position=fi,
                               model_field_id=field["backend_model_field_id"], widget_field_id=field["backend_widget_field_id"],raw_field_type_code=field["raw_field_type_code"],raw_table_field_type_code=field["raw_table_field_type_code"],
                               physical_column_name=None,physical_type=None,api_key=None,source_id=sid, source_pointer=source_pointer+"/fields/"+str(fi),
                               semantic_status=STATUS[ass["semantic_source_status"]],attributes=attrs,verified_attributes=[k for k in ATTRS if attrs[k] is not None],
                               references=reference_links(ass.get("official_reference_candidates",[])))
                    target="model_fields" if field["widget_field_name"].strip() else "unnamed_configuration_entries"
                    candidate[target].append(entry)
                for ci,child in enumerate(w["children"]):widget(child,tree_position+[ci],w["backend_widget_id"],source_pointer+"/children/"+str(ci))
            for wi,w in enumerate(config["widgets"]):widget(w,[wi],None,"/widgets/"+str(wi))
        datasets.append(candidate)
    conventions=[]
    if "field-definition-help-evidence.json" in pins:
        help_evidence=read("field-definition-help-evidence.json")
        notice=help_evidence["source"]
        notice_source=source("field-definition-help-evidence.json", "platform_notice", notice["origin"], notice["page_path"])
        page_index=next(i for i,p in enumerate(live["records"]) if p.get("rId")==notice["rId"] and p["path"]==notice["page_path"])
        for i,row in enumerate(help_evidence["verified_definition_rows"]):
            conventions.append(dict(id="transaction-concept-"+str(i+1),name=row["concept_label"],announcement_title=notice["announcement_title"],entry_label=notice["entry_label"],source_id=notice_source,source_pointer="/verified_definition_rows/"+str(i),observed_at_candidate_id="candidate-"+str(page_index+1).zfill(2),status="source_text_observed",scope="transaction_concepts_only_no_automatic_field_mapping",order_basis=row["order_counting_basis_quote"],amount_basis=row["amount_basis_quote"],unit=row["currency_unit"],grain=row["statistical_grain"],refresh_frequency=row["update_frequency"],applicability=row["applicability"]))
    catalog=dict(schema_version=2,platform_id="tencent-youshu",platform_name="腾讯有数",catalog_version=VERSION,status="evidence_and_gaps_verified",scope="current_authorized_visible_scope",baseline_source_id=base_id,assessment_source_id=cross_source,
                 coverage=dict(candidates=len(datasets),ui_occurrences=sum(len(x["ui_fields"]) for x in datasets),complete_configuration_reports=sum(x["configuration_status"]=="complete_single_response" for x in datasets),named_configuration_occurrences=sum(len(x["model_fields"]) for x in datasets),unnamed_configuration_occurrences=sum(len(x["unnamed_configuration_entries"]) for x in datasets),datasource_unconfigured_reports=len(unavailable),unique_field_count=None,platform_complete=False),
                 sources=list(sources.values()),definitions=list(definitions.values()),conventions=conventions,datasets=datasets)
    return catalog


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--evidence-dir",type=Path,required=True)
    parser.add_argument("--output",type=Path,required=True)
    args=parser.parse_args()
    raw=(json.dumps(build(args.evidence_dir),ensure_ascii=False,indent=2)+"\n").encode("utf-8")
    if args.output.exists() and args.output.read_bytes()!=raw:
        raise SystemExit("Refusing to overwrite a version: choose a new catalog version and output filename")
    args.output.write_bytes(raw)
    print(digest(raw))

if __name__=="__main__":
    main()
