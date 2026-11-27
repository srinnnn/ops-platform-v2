import copy
import csv
import io
import json
import time
from pathlib import Path

import pytest

from rituals_audit.batch import Catalogue, render_report, verify_batch
from rituals_audit.models import StandardRow
from rituals_audit.verify_export import verify_export
from test_native import call, imported_pdf, native  # shared isolated native fixture


def standard_row(code="00765432"):
    return StandardRow(code=code, name="Gift", specification="single", price_minor=1990,
        channels=["mini_program", "wechat_shop"], source_regions=[dict(document_sha256="a"*64,
        page=2, bbox=[0, 0, 1, 1], text="TU 00765432 CNY 19.90", method="text")],
        confirmation_note="Checked original")


def capture(channel="mini_program", price=1990):
    return Catalogue(channel=channel,shop_id="118" if channel=="mini_program" else "wx-shop",shop_name="Rituals",
        page_url="https://weisas-admin.baozun.com/newframe/#/commodity/commoditylibrary" if channel=="mini_program"
          else "https://store.weixin.qq.com/shop/goods/list", adapter_version="test-1",requested_codes=["00765432"],
        complete=True,errors=[],captured_at=time.time(),product_count=1,items=[dict(product_id="product",product_title="Gift",
        sku_id="sku",sku_code="00765432",specification="single",price_minor=price,live=True,verified=True,revision="v1")])


def test_batch_all_applicable_channels_and_all_links_must_match():
    mini, wechat = capture(), capture("wechat_shop")
    assert verify_batch([standard_row()], [mini, wechat])["status"] == "PASS"
    extra = mini.items[0].model_copy(update={"product_id":"another", "price_minor":199})
    mini.items.append(extra);mini.product_count=2
    result = verify_batch([standard_row()], [mini, wechat])
    assert result["status"] == "FAIL" and result["counts"]["FAIL"] == 1
    assert len(result["rows"][0]["channels"]["mini_program"]["matches"]) == 2


@pytest.mark.parametrize("problem", ["absent", "offline", "identity", "expired", "future", "scope", "duplicate", "fields", "not_live", "missing", "count"])
def test_batch_never_passes_incomplete_evidence(problem):
    mini, wechat = capture(), capture("wechat_shop")
    if problem=="offline": wechat.complete=False;wechat.errors=["network unavailable"]
    elif problem=="identity": wechat.shop_id="UNVERIFIED"
    elif problem=="expired": wechat.captured_at=time.time()-601
    elif problem=="future": wechat.captured_at=time.time()+31
    elif problem=="scope": wechat.requested_codes=[]
    elif problem=="duplicate": wechat.items.append(wechat.items[0].model_copy(update={"sku_code":"another"}))
    elif problem=="fields": wechat.items[0].verified=False
    elif problem=="not_live": wechat.items[0].live=False
    elif problem=="missing": wechat.items=[]
    elif problem=="count": wechat.product_count=0
    captures=[mini] if problem=="absent" else [mini,wechat]
    assert verify_batch([standard_row()],captures)["status"] == "INCOMPLETE"


def test_proven_difference_stays_visible_when_other_evidence_incomplete():
    mini=capture(price=199);mini.complete=False;mini.errors=["second page failed"]
    result=verify_batch([standard_row()],[mini])
    assert result["status"]=="FAIL"
    assert result["rows"][0]["channels"]["mini_program"]["complete"] is False


def test_report_does_not_label_partial_channel_as_pass():
    mini=capture();mini.complete=False
    result=verify_batch([standard_row()],[mini])
    html, raw=render_report("TEST-sample","run","std",time.time(),result)
    rows=list(csv.reader(io.StringIO(raw.decode("utf-8-sig"))))
    assert rows[0][9:11]==["渠道结论","此SKU对照"]
    assert rows[1][9:11]==["待处理","一致"]
    assert "技术测试" in html.decode()


def test_batch_scope_and_csv_html_escaping():
    with pytest.raises(ValueError,match="INVALID_STANDARD_SCOPE"): verify_batch([],[])
    with pytest.raises(ValueError,match="INVALID_STANDARD_SCOPE"): verify_batch([standard_row(),standard_row()],[])
    with pytest.raises(ValueError,match="DUPLICATE_CAPTURE_CHANNEL"): verify_batch([standard_row()],[capture(),capture()])
    row=standard_row();row.name='=2+3<script>'
    html,csv_bytes=render_report("TEST-x","run","std",0,verify_batch([row],[]))
    assert b"<script>" not in html
    assert "'=2+3<script>" in csv_bytes.decode("utf-8-sig")


def test_confirmed_standard_batch_export_and_offline_integrity(native):
    digest=imported_pdf(native)
    candidates=call(native,"pdf_select_pages",{"document_sha256":digest,"range":"2"})["candidates"]
    row=standard_row().model_dump(mode="json");row["source_regions"]=candidates[0]["regions"]
    standard=call(native,"confirm_standard",{"batch_id":"TEST-batch","documents":[digest],
        "selected_pages":{digest:[2]},"scope_attested":{digest:True},"page_reviews":{digest:[2]},
        "page_notes":{digest:{}},"rows":[row],"excluded_codes":{}})
    restored=call(native,"workspace")["standard"]
    assert restored["content_hash"]==standard["content_hash"]
    run=call(native,"inspect_batch",{"standard_id":standard["standard_id"],
        "captures":[capture().model_dump(mode="json"),capture("wechat_shop").model_dump(mode="json")]})
    assert run["result"]["status"]=="PASS"
    p4=call(native,"p4_standard_digest",{"standard_id":standard["standard_id"]})
    assert p4["p4_standard_sha256"]==run["p4_standard_sha256"]
    assert len(p4["p4_standard_sha256"])==64
    archive=call(native,"export_batch",{"run_id":run["run_id"]})
    assert set(archive["files"])=={"html","csv","json"}
    exported=json.loads(Path(archive["files"]["json"]["path"]).read_bytes())
    assert verify_export(exported)["valid"]
    exported["batch_runs"][0]["result"]="{}"
    assert verify_export(exported)["reason"]=="BATCH_RUN_MISMATCH"
    call(native,"inspect_batch",{"standard_id":standard["standard_id"],"captures":[]})
    assert call(native,"workspace")["run"]["result"]["status"]=="INCOMPLETE"


def test_batch_table_cannot_skip_viewing_original_pages(native):
    digest=imported_pdf(native);row=standard_row().model_dump(mode="json")
    row["source_regions"][0]["document_sha256"]=digest
    with pytest.raises(ValueError,match="INVALID_VIEWED_PAGES"):
        call(native,"confirm_batch_standard",{"batch_id":"TEST-batch","documents":[digest],
          "selected_pages":{digest:[2]},"viewed_pages":{},"rows":[row],"excluded_codes":{},
          "table_confirmed":True,"scope_attested":True})
