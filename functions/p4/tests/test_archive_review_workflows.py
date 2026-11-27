"""Drive each Columbia review path with synthetic workbooks and its original engine."""
import json
import subprocess

import pytest
from openpyxl import Workbook

from p4.integration.engine_fixtures import ROOT


def sheet(path, title, headers, row, header_at=1):
    book = Workbook()
    ws = book.active
    ws.title = title
    for index, value in enumerate(headers, 1):
        ws.cell(header_at, index, value)
    for index, value in enumerate(row, 1):
        ws.cell(header_at + 1, index, value)
    book.save(path)


def original_result(tmp_path, workflow):
    from bridge import review
    from coupon_review import EXPECTED_USAGE
    from coupon_styles import TARGETS, inspect_selection
    from direct_columns import inspect_direct
    from membership_headers import inspect_scope
    from price_review.direct_engine import SOURCE1_PRICE

    paths = {role: tmp_path / f"{role}.xlsx" for role in ("brand", "platform", "master", "second")}
    options = {"confirmed": True}
    request = {"operation": "review", "module": workflow, "options": options}
    roles = ["brand", "platform"]
    platform_columns = ["商品ID", "商品编码", "商品名称", "SKUID", "规格值", "活动价", "错误信息", "一口价"]
    sheet(paths["platform"], "Sheet0", platform_columns, ["123", "1234567", "SYNTHETIC AB1234", "456", "001 黑色,M", 100, None, 100])
    sheet(paths["master"], "Sheet0", ["在售商品id", "商品名称", "商品编码", "SKUID", "规格编码", "规格组合"],
          ["123", "SYNTHETIC AB1234", "1234567", "456", "1234567001-M", "001 黑色.M"])

    if workflow == "legacy":
        sheet(paths["brand"], "1017-1018社群选品", ["SAP#", "SAP Style", "活动价"], ["1234567001", "1234567", 100])
    elif workflow == "direct":
        roles += ["master", "second"]
        sheet(paths["brand"], "D11 Pricelist", ["SAP", "SKU"] + [f"unused{i}" for i in range(23)] + [SOURCE1_PRICE],
              ["1234567001", "AB1234001"] + [None] * 23 + [110], header_at=3)
        sheet(paths["second"], "单件折扣", ["Material SKU", "SKU", "单价"],
              ["1234567001", "AB1234001", 100], header_at=3)
        options.update(second_price_header="单价", source1_sap_mode="saved",
                       source1_sheet="D11 Pricelist", source1_price_column="Z", source2_sheet="单件折扣")
        options["selection"] = inspect_direct(paths["second"], "单价", paths["brand"], True,
                                              "D11 Pricelist", "Z", "单件折扣")
    elif workflow == "membership":
        roles += ["master"]
        sheet(paths["brand"], "membership", ["Material SKU", "SKU", "Description"], ["1234567001", "AB1234001", "SYNTHETIC"])
        options["selection"] = inspect_scope(paths["brand"], "membership")
    elif workflow == "fixed-price":
        sheet(paths["brand"], "商品清单", ["SKU", "JDE Style", "JDE SKU", "D11申请价"],
              ["1234567001", "AB1234", "AB1234001", 100])
        options["brand_sheet"] = "商品清单"
    elif workflow == "coupon":
        roles = ["brand"]
        sheet(paths["brand"], "coupon", ["JDE Style"], ["AB1234"])
        options["selection"] = inspect_selection(paths["brand"], "coupon", "A")
        request["capture"] = [{"id": key, "name": name, "complete": True, "mode": "全部商品",
                               "products": [], "usage_rules_text": EXPECTED_USAGE[name]} for name, key in TARGETS.items()]
    elif workflow == "web":
        roles = ["brand"]
        book = Workbook()
        book.remove(book.active)
        for name in ("排期-正价", "排期-奥莱"):
            ws = book.create_sheet(name)
            ws.append(["title"])
            ws.append(["日期", "发布时间", "分类", "投放社群", "参考文案"])
            ws.append(["11/19", "09:00", "type", name, "SYNTHETIC"])
        book.save(paths["brand"])
        options["year"] = 2026
        request["capture"] = [{"id": "123", "name": "1119正价", "start": "2026-11-19",
                               "end": "2026-11-19", "speech": "SYNTHETIC", "status": "生效中"}]
    request["files"] = {role: str(paths[role]) for role in roles}
    return review(request)


@pytest.mark.parametrize("workflow", ["legacy", "direct", "membership", "fixed-price", "coupon", "web"])
def test_columbia_original_result_keeps_workflow_conclusion(tmp_path, workflow):
    actual = original_result(tmp_path, workflow)
    path = tmp_path / "result.json"
    path.write_text(json.dumps(actual), encoding="utf-8")
    js = """
        import {readFileSync} from 'node:fs';
        import {pathToFileURL} from 'node:url';
        globalThis.location={href:'http://127.0.0.1/'};
        const {reviewSummary}=await import(pathToFileURL(process.argv[1]));
        const value=JSON.parse(readFileSync(process.argv[2], 'utf8'));
        console.log(JSON.stringify(reviewSummary('columbia',value)));
    """
    completed = subprocess.run(["node", "--input-type=module", "-e", js, str(ROOT/"columbia/p4-link.js"), str(path)],
                               capture_output=True, encoding="utf-8", timeout=15)
    assert completed.returncode == 0, completed.stderr
    assert json.loads(completed.stdout) == {"complete": True, "outcome": "PASS"}, actual


def test_rapido_post_listing_returns_business_result_from_original_engine():
    js = """
        import {pathToFileURL} from 'node:url';
        globalThis.location={href:'http://127.0.0.1/'};
        const {reviewBackend}=await import(pathToFileURL(process.argv[1]));
        const {reviewSummary}=await import(pathToFileURL(process.argv[2]));
        const result=reviewBackend({
          backend:[{name:'backend',rows:[['款号','SKU','吊牌价','促销价（元）'],['TEST001','001',100,80]]}],
          price:[{name:'price',rows:[['商品货号','销售价','促销价/换购价'],['TEST001',100,80]]}],
        });
        console.log(JSON.stringify({result,summary:reviewSummary('rapido',{report:result})}));
    """
    completed = subprocess.run(["node", "--input-type=module", "-e", js, str(ROOT/"rapido/backend-core.js"),
                                str(ROOT/"rapido/p4-link.js")], capture_output=True, encoding="utf-8", timeout=15)
    assert completed.returncode == 0, completed.stderr
    report = json.loads(completed.stdout)
    assert report["summary"] == {"complete": True, "outcome": "PASS"}, report
