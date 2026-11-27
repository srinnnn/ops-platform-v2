import csv
import io
import json
from pathlib import Path

import pytest

from rituals_audit.business_audit import BusinessAudit, HEADERS, csv_bytes, stamp
from test_native import call, imported_pdf, native


def batch(native, name, price=1990):
    digest=imported_pdf(native)
    candidate=call(native,"pdf_select_pages",{"document_sha256":digest,"range":"2"})["candidates"][0]
    row={"code":"00765432","name":"Gift","specification":"single","price_minor":price,
         "channels":["mini_program"],"source_regions":candidate["regions"],"confirmation_note":"Checked"}
    standard=call(native,"confirm_standard",{"batch_id":name,"documents":[digest],"selected_pages":{digest:[2]},
       "scope_attested":{digest:True},"page_reviews":{digest:[2]},"page_notes":{digest:{}},"rows":[row],"excluded_codes":{}})
    run=call(native,"inspect_batch",{"standard_id":standard["standard_id"],"captures":[]})
    return standard,run


def test_all_batches_csv_keeps_prices_and_chinese_button_meanings(native):
    first,run1=batch(native,"FIRST");second,run2=batch(native,"SECOND",2100)
    report=call(native,"export_audit_csv")
    assert set(report["files"])=={"csv","html"}
    path=Path(report["files"]["csv"]["path"])
    rows=list(csv.reader(io.StringIO(path.read_text(encoding="utf-8-sig"))))
    assert rows[0][:13]==HEADERS[:13]
    assert {r[21] for r in rows[1:]} >= {"FIRST","SECOND","未归属批次"}
    for row in rows[1:]:assert len(row)==len(HEADERS)
    assert any(r[2]=="19.90" and r[21]=="FIRST" for r in rows[1:])
    assert any(r[2]=="21.00" and r[21]=="SECOND" for r in rows[1:])
    assert any(r[15]=="提交本人确认的标准版本" and "保存" in r[16] for r in rows[1:])
    assert not any("client.health" in " ".join(r) for r in rows)
    assert "中文" in Path(report["files"]["html"]["path"]).read_text(encoding="utf-8")
    assert native.audit.db.execute("SELECT COUNT(*) FROM events WHERE kind='audit.business_exported'").fetchone()[0]==1


def test_current_batch_filter_and_fixed_pagination(native):
    batch(native,"one");batch(native,"two")
    page=call(native,"audit_business",{"batch_id":"one","limit":2})
    total=page["total"];rows=page["rows"][:]
    while page["next_offset"] is not None:
        page=call(native,"audit_business",{"batch_id":"one","limit":2,"offset":page["next_offset"],"snapshot_seq":page["snapshot_seq"]})
        rows.extend(page["rows"])
    assert len(rows)==total and all(r[21]=="one" for r in rows)
    assert {b["batch_id"] for b in page["batches"]}=={"one","two"}


def test_legacy_events_use_explicit_object_ids_and_do_not_invent_clicks():
    content={"rows":[{"code":"1234567","name":"Gift","price_minor":29000,"channels":["mini_program"]}]}
    doc={"standards":[{"id":"std-a","batch_id":"old-batch","at":1,"content":json.dumps(content)}],"batch_runs":[],"runs":[],
         "events":[{"seq":1,"kind":"batch.collection.started","at":2,"actor":"operator","payload":json.dumps({"object_ids":["std-a"]})},
                   {"seq":2,"kind":"source.imported","at":3,"actor":"operator","payload":json.dumps({"sha256":"a"*64})}]}
    rows=list(BusinessAudit(doc).rows())
    linked=next(r for r in rows if r[26]==1)
    assert linked[21]=="old-batch" and linked[2]=="290.00"
    assert "已点击" not in linked[17] and "旧版未单独记录" in linked[25]
    unknown=next(r for r in rows if r[26]==2)
    assert unknown[21]=="未归属批次" and unknown[2]==""


def test_drafts_and_changes_without_any_submitted_standard_are_exportable(native):
    native.handle({"id":"draft-event","op":"queue_event","context":{"batch_id":"draft-only","code":"1234567"},
      "payload":{"event_id":"draft-event","event_type":"ui.changed","action":"row.amount","phase":"changed","before":"290","after":"291"}})
    data=call(native,"audit_business")
    assert any(b["batch_id"]=="draft-only" for b in data["batches"])
    assert any(r[18:20]==["290","291"] and r[21]=="draft-only" for r in data["rows"])
    assert all("audit_context" not in str(r[14:20]) for r in data["rows"])


def test_open_file_rejects_paths_outside_exports(native,tmp_path):
    target=tmp_path/"outside.csv";target.write_text("test")
    with pytest.raises(ValueError,match="INVALID_EXPORT_PATH"):
        call(native,"open_audit_file",{"path":str(target)})


def test_csv_preserves_full_beijing_time_as_explicit_text_and_leaves_prices_alone():
    row=[""]*len(HEADERS)
    row[0]="0012345";row[2]="290.00";row[7]="290.00"
    # UTC 2026-10-20 16:00:00.123 crosses into the next Beijing calendar day.
    row[13]=stamp(1792512000.123);row[22]="2026-10-21 10:27:58.866"
    original=row[:]
    exported=list(csv.reader(io.StringIO(csv_bytes([row]).decode("utf-8-sig"))))[1]
    assert exported[13]=="2026-10-21 00:00:00.123（北京时间）"
    assert exported[22]=="2026-10-21 10:27:58.866（北京时间）"
    assert all(exported[i]==str(row[i]) for i in range(len(row)) if i not in (13,22))
    assert row==original  # Do not alter the stored/raw log or HTML/preview rows.
    assert not exported[13].startswith(("=","'"))
    blank=list(csv.reader(io.StringIO(csv_bytes([[""]*len(HEADERS)]).decode("utf-8-sig"))))[1]
    assert blank[13]==blank[22]==""
