"""Template variants are explicit fixtures, separate from business/live acceptance."""
import io
from decimal import Decimal, ROUND_UP
from pathlib import Path

import pytest
from openpyxl import Workbook

from biore_review.api import create_app
from biore_review.importer import mapped_entries
from biore_review.models import MappingInput
from biore_review.models import PlanInput
from biore_review.workbook import preview, read_xlsx


HEADERS = {"item_id": "商品 ID", "sku_id": "SKU ID", "activity_price": "活动价", "official_discount": "官方立减",
           "item_discount": "单品立减", "coupon_discount": "商品券", "target_price": "实际到手价", "gift": "赠品信息"}


def fixture_blob(order=None, header_row=1, sheet_name="本期机制", amount_offset=0):
    order = order or list(HEADERS)
    wb = Workbook()
    ws = wb.active
    ws.title = sheet_name
    expected = []
    for column, key in enumerate(order, 1):
        ws.cell(header_row, column, HEADERS.get(key, key))
    for index in range(20):
        activity = Decimal(109 + index + amount_offset)
        official = (activity * Decimal("0.15")).quantize(Decimal("1"), rounding=ROUND_UP)
        target = activity - official - Decimal(12) - Decimal("0.20")
        values = {"item_id": str(885297524864 + index // 2), "sku_id": str(5724392456314 + index), "activity_price": str(activity),
                  "official_discount": str(official), "item_discount": "0.20", "coupon_discount": "12", "target_price": str(target),
                  "gift": "1022199532604,0,1,测试赠品"}
        expected.append(values)
        for column, key in enumerate(order, 1):
            ws.cell(header_row + 1 + index, column, values.get(key, "备注"))
    out = io.BytesIO()
    wb.save(out)
    return out.getvalue(), expected


def mapped(book, block, artifact="a" * 64, **changes):
    args = dict(artifact_id=artifact, sheet=book["sheets"][0]["name"], block_id=block["id"], start_row=block["start_row"],
                end_row=block["end_row"], columns=block["columns"], confirmed=True, blank_discounts_zero=True)
    args.update(changes)
    return mapped_entries(book, MappingInput(**args))


@pytest.mark.parametrize("order,row,name",[
    (list(HEADERS), 1, "原始"),
    (["item_id", "sku_id", "备注", "coupon_discount", "gift", "target_price", "activity_price", "item_discount", "official_discount"], 52, "换名并插列"),
    (["item_id", "sku_id", "target_price", "item_discount", "official_discount", "activity_price", "gift", "coupon_discount"], 9, "重排列"),
])
def test_twenty_fixture_skus_survive_reorder_insert_rename_and_header_move(order, row, name):
    content, expected = fixture_blob(order, row, name)
    book = read_xlsx(content)
    block, = preview(book)["sheets"][0]["blocks"]
    output = mapped(book, block)
    assert len(output["entries"]) == 20 and output["excluded"] == []
    for actual, standard in zip(output["entries"], expected):
        assert actual["item_id"] == standard["item_id"]
        assert actual["sku_id"] == standard["sku_id"]
        assert Decimal(actual["target_price"]) == Decimal(standard["target_price"])
        assert Decimal(actual["activity_price"]) == Decimal(standard["activity_price"])
        assert actual["source"]["sheet"] == name


def test_parallel_tables_are_separate_and_cross_block_mapping_is_rejected():
    wb = Workbook(); ws = wb.active
    for first, item, price in [(1, "885297524864", 109), (10, "777777777777", 999)]:
        for offset, value in enumerate(["商品ID", "SKU ID", "活动价", "实际到手价"]):ws.cell(1, first + offset, value)
        for offset, value in enumerate([item, "5724392456314", price, price - 10]):ws.cell(2, first + offset, value)
    stream = io.BytesIO(); wb.save(stream)
    book = read_xlsx(stream.getvalue())
    blocks = preview(book)["sheets"][0]["blocks"]
    assert len(blocks) == 2
    left = mapped(book, blocks[0])["entries"][0]
    right = mapped(book, blocks[1])["entries"][0]
    assert (left["item_id"], left["target_price"]) == ("885297524864", "99.00")
    assert (right["item_id"], right["target_price"]) == ("777777777777", "989.00")
    with pytest.raises(ValueError, match="跨越"):
        mapped(book, blocks[0], columns={**blocks[0]["columns"], "target_price": "M"})


def test_multiline_and_merged_header_context_separates_display_from_actual_price():
    wb = Workbook(); ws = wb.active
    ws["A50"] = "商品"; ws["A51"] = "ID"
    ws["B51"] = "SKU ID"
    ws["C50"] = "实际"; ws["C51"] = "到手价"
    ws["D50"] = "页面"; ws["D51"] = "到手价"
    ws["A52"] = "885297524864"; ws["B52"] = "5724392456314"; ws["C52"] = 79.8; ws["D52"] = 109
    stream = io.BytesIO(); wb.save(stream)
    book = read_xlsx(stream.getvalue())
    block, = preview(book)["sheets"][0]["blocks"]
    assert block["columns"]["target_price"] == "C"
    assert block["columns"]["display_price"] == "D"
    assert mapped(book, block)["entries"][0]["target_price"] == "79.80"


def test_only_explicit_merged_item_ids_are_inherited_and_source_is_retained():
    wb = Workbook(); ws = wb.active
    ws.append(["商品ID", "SKU ID", "活动价"])
    ws.append(["885297524864", "5724392456314", 109])
    ws.append([None, "5724392456315", 218])
    ws.append(["777777777777", "5724392456316", 300])
    ws.merge_cells("A2:A3")
    stream = io.BytesIO(); wb.save(stream)
    book = read_xlsx(stream.getvalue())
    block, = preview(book)["sheets"][0]["blocks"]
    output = mapped(book, block)
    assert len(output["entries"]) == 3
    assert output["entries"][1]["item_id"] == "885297524864"
    assert output["entries"][1]["source"]["inherited_cells"]["item_id"]["from"] == "A2"
    book["sheets"][0]["merges"] = []
    unmerged, = preview(book)["sheets"][0]["blocks"]
    output = mapped(book, unmerged)
    assert len(output["entries"]) == 2 and output["excluded"][0]["row"] == 3


def test_confirmed_semantic_fields_reuse_with_new_positions_but_rules_do_not(tmp_path):
    app = create_app(tmp_path, background=False, minimum_free=0)
    service = app.state.service
    first, _ = fixture_blob()
    imported = service.import_file(first, "第一期.xlsx")
    block, = imported["sheets"][0]["blocks"]
    args = dict(artifact_id=imported["artifact_id"], sheet=imported["sheets"][0]["name"], block_id=block["id"],
                start_row=block["start_row"], end_row=block["end_row"], columns=block["columns"], confirmed=True,
                calculation_confirmed=True, blank_discounts_zero=True)
    saved = service.mapping(MappingInput(**args), save=True)
    new_order = ["item_id", "sku_id", "备注", "target_price", "gift", "activity_price", "coupon_discount", "item_discount", "official_discount"]
    second, expected = fixture_blob(new_order, 51, "新阶段新表名", amount_offset=5)
    next_import = service.import_file(second, "下一期.xlsx")
    next_block, = next_import["sheets"][0]["blocks"]
    assert next_import["artifact_id"] != imported["artifact_id"]
    assert next_block["reuse"]["mapping_id"] == saved["id"]
    assert next_block["reuse"]["columns"]["target_price"] == "D"
    assert "calculation_confirmed" not in next_block["reuse"]
    result = service.mapping(MappingInput(**{**args, "artifact_id": next_import["artifact_id"], "sheet": "新阶段新表名",
                            "block_id": next_block["id"], "start_row": next_block["start_row"], "end_row": next_block["end_row"],
                            "columns": next_block["reuse"]["columns"], "calculation_confirmed": False}))
    assert result["entries"][0]["source"]["artifact_id"] == next_import["artifact_id"]
    assert result["entries"][0]["calculation_confirmed"] is False
    assert Decimal(result["entries"][0]["target_price"]) == Decimal(expected[0]["target_price"])
    app.state.store.db.close()


def test_real_phase_price_meaning_and_parallel_identifier_headers_are_distinct():
    path = Path(__file__).resolve().parents[2] / "碧柔机制- 10&11月最终版.xlsx"
    if not path.exists():pytest.skip("真实机制表未分发")
    result = preview(read_xlsx(path.read_bytes()))
    early = next(s for s in result["sheets"] if "10.13-10.20" in s["name"])
    spot = next(s for s in result["sheets"] if "10.20 20点" in s["name"])
    early_main = next(b for b in early["blocks"] if b["anchor"] == "I1")
    spot_main = next(b for b in spot["blocks"] if b["anchor"] == "I1")
    assert early_main["columns"]["target_price"] == "AA"
    assert spot_main["columns"]["target_price"] == "AB"
    assert spot_main["columns"]["display_price"] == "AA"
    assert early_main["semantic_signature"] != spot_main["semantic_signature"]
    assert len(spot["blocks"]) >= 3


def test_bad_sku_or_gift_quantity_does_not_block_product_coupon_records():
    from test_core import plan, obs
    from biore_review.engine import compare_observation
    wb=Workbook();ws=wb.active
    ws.append(["商品ID","SKU ID","活动价","商品券","赠品ID","赠品数量"])
    ws.append(["885297524864","名称而非SKU",109,12,"1022199532604","待确认"])
    ws.append(["885297524864",None,218,25,None,None])
    stream=io.BytesIO();wb.save(stream)
    book=read_xlsx(stream.getvalue());block,=preview(book)["sheets"][0]["blocks"]
    entries=mapped(book,block)["entries"]
    assert len(entries)==2 and all(e["sku_id"] is None for e in entries)
    assert "gift" in entries[0]["source"]["field_issues"]
    p=plan(modules=["coupon","gift"],entries=entries,coupon_fields=["amount"],coupon_basis_confirmed=True)
    assert isinstance(p,PlanInput)
    evidence=obs(module="coupon",data={"item_id":"885297524864","total":1,"enumeration_complete":True,
        "coupons":[{"coupon_id":"123456","amount":"12","threshold":"109","use_start":p.phase_start,"use_end":p.phase_end}]})
    assert compare_observation(p,p.entries[0],"coupon",evidence)["status"]=="PASS"
    assert compare_observation(p,p.entries[0],"gift",None)["status"]=="UNKNOWN"
