"""Synthetic original-engine checks; runnable without an installed pytest."""
from datetime import datetime
from io import BytesIO
import json
from pathlib import Path
import subprocess
import unittest

from openpyxl import Workbook
from p4.brand_engines import _sheets, preview_columbia, review_columbia, review_rapido, summarize_review


def workbook(sheets):
    book = Workbook()
    book.remove(book.active)
    for name, rows in sheets.items():
        ws = book.create_sheet(name)
        for row in rows:
            ws.append(row)
    output = BytesIO()
    book.save(output)
    book.close()
    return output.getvalue()


def price_files(sale=80):
    return {
        "price": workbook({"price": [["SPU", "吊牌价", "页面价"], ["TEST001", 100, 80]]}),
        "backend": workbook({"backend": [["款号", "SKU", "吊牌价", "售价"], ["TEST001", "001", 100, sale]]}),
    }


class BrandEnginesTest(unittest.TestCase):
    def test_wrapper_child_imports_stdlib_platform_and_uuid(self):
        import sys
        from p4.brand_engines import _run
        # Exercise the POSIX uuid dependency on every host, including Windows.
        code = ("import json,platform,sysconfig,uuid; from pathlib import Path; "
                "print(json.dumps({'platform':str(Path(platform.__file__).resolve()),"
                "'stdlib':str((Path(sysconfig.get_path('stdlib'))/'platform.py').resolve()),"
                "'uuid':uuid.UUID(int=0).hex}))")
        result = _run([sys.executable, "-B", "-c", code], {})
        self.assertEqual(result['platform'], result['stdlib'])
        self.assertEqual(result['uuid'], '0' * 32)

    def test_columbia_summary_uses_original_direct_status_and_rejects_empty_pass(self):
        root = Path(__file__).resolve().parents[1]
        source = (root / 'tools/columbia/python_engine/price_review/direct_engine.py').read_text(encoding='utf-8')
        self.assertIn("PASS_STATUS = '已核对价格全部一致'", source)
        self.assertEqual(summarize_review('columbia', {'summary': {'status': '已核对价格全部一致'}, 'records': [{'status': '一致'}]}), {'complete': True, 'outcome': 'PASS'})
        self.assertEqual(summarize_review('columbia', {'summary': {'status': '商品与数量一致'}, 'records': [{'status': '匹配'}]}), {'complete': True, 'outcome': 'PASS'})
        self.assertEqual(summarize_review('columbia', {'summary': {'status': '发现商品清单差异'}, 'records': [{'status': '未找到商品'}]}), {'complete': True, 'outcome': 'FAIL'})
        for status in ('导出范围内全部一致', '已核对价格全部一致', '商品与数量一致', '本次生效中任务日期与文案全部一致', '款号及券金额核对通过'):
            self.assertEqual(summarize_review('columbia', {'summary': {'status': status}, 'records': []}), {'complete': False, 'outcome': 'UNKNOWN'})

    def test_price_combined_result_equals_original_page_assembly(self):
        root = Path(__file__).resolve().parents[1]
        files = price_files()
        # An unexported SPU must remain sourceOnly even when all exported rows match.
        files["price"] = workbook({"price": [["SPU", "吊牌价", "页面价"], ["TEST001", 100, 80], ["ABSENT", 50, 40]]})
        files["time"] = workbook({"time": [["商品货号", "开始时间", "结束时间"],
                                            ["TEST001", "2026-12-09 09:00", "2026-12-09 10:00"]]})
        files["backend"] = workbook({"backend": [["款号", "SKU", "吊牌价", "售价", "促销开始时间", "促销结束时间"],
                                                 ["TEST001", "001", 100, 80, "2026-12-09 09:00", "2026-12-09 10:00"]]})
        # Execute the assembly extracted from the actual original page, not a
        # second copy of this adapter's merge logic.
        script = """
          import {readFileSync} from 'node:fs';
          import {pathToFileURL} from 'node:url';
          const root=process.argv[1], input=JSON.parse(readFileSync(0,'utf8'));
          const engine=await import(pathToFileURL(root+'/tools/rapido/price-review.js'));
          const source=readFileSync(root+'/tools/rapido/price-app.js','utf8');
          const start=source.indexOf('const priceOutput=a?');
          const end=source.indexOf("if(task){await task.event('调价复核'",start);
          if(start<0||end<0)throw Error('原页面装配位置已变化，请重新核查');
          const run=new Function('priceTables','reviewPrices','reviewTimes','a','b','c',source.slice(start,end)+';return output;');
          console.log(JSON.stringify(run(engine.priceTables,engine.reviewPrices,engine.reviewTimes,input.price,input.backend,input.time)));
        """
        completed = subprocess.run(["node", "--input-type=module", "-e", script, str(root)],
                                   input=json.dumps({role: _sheets(content, preserve_errors=True) for role, content in files.items()}),
                                   capture_output=True, encoding="utf-8", check=True)
        actual = review_rapido("price", files, {})
        self.assertEqual(actual, json.loads(completed.stdout))
        self.assertEqual(actual["summary"]["sourceOnly"], 1)
        self.assertEqual(actual["sourceOnly"], ["ABSENT"])
        self.assertEqual(summarize_review("rapido", actual)["outcome"], "UNKNOWN")

    def test_listing_follow_zero_has_no_invented_default(self):
        files = {
            "backend": workbook({"backend": [["款号", "SKU", "吊牌价", "促销价（元）", "积分抵扣"],
                                               ["TEST001", "001", 100, 80, "不允许"]]}),
            "price": workbook({"price": [["商品货号", "销售价", "促销价/换购价"], ["TEST001", 100, 80]]}),
            "follow": workbook({"follow": [["商品货号", "积分抵扣", "允许使用储值", "允许使用优惠券", "允许使用红包"],
                                             ["TEST001", 0, "", "", ""]]}),
        }
        default = review_rapido("listing_after", files, {})
        self.assertTrue(any(row["status"] == "待确认" for row in default["results"]))
        self.assertEqual(summarize_review("rapido", default)["outcome"], "UNKNOWN")
        confirmed = review_rapido("listing_after", files, {"mapping": {"1": "跟随规则", "0": "不允许"}})
        self.assertEqual(summarize_review("rapido", confirmed)["outcome"], "PASS")

    def test_rapido_price_match_and_difference(self):
        for sale, outcome in ((80, "PASS"), (81, "FAIL")):
            with self.subTest(sale=sale):
                actual = review_rapido("price", price_files(sale), {})
                self.assertEqual(summarize_review("rapido", actual), {"complete": True, "outcome": outcome})
                self.assertEqual(actual["results"][1]["actual"], sale)

    def test_rapido_price_and_time_same_original_precision(self):
        files = price_files()
        files["time"] = workbook({"time": [["商品货号", "开始时间", "结束时间"],
                                            ["TEST001", "2026-12-09 09:00:01", "2026-12-09 10:00:59"]]})
        files["backend"] = workbook({"backend": [["款号", "SKU", "吊牌价", "售价", "促销开始时间", "促销结束时间"],
                                                 ["TEST001", "001", 100, 80, "2026-12-09 09:00:59", "2026-12-09 10:00:01"]]})
        actual = review_rapido("price", files, {})
        self.assertEqual(len(actual["results"]), 4)
        self.assertEqual(summarize_review("rapido", actual)["outcome"], "PASS")

    def test_rapido_post_original_fixture(self):
        files = {
            "backend": workbook({"backend": [["款号", "SKU", "吊牌价", "促销价（元）"], ["TEST001", "001", 100, 80]]}),
            "price": workbook({"price": [["商品货号", "销售价", "促销价/换购价"], ["TEST001", 100, 80]]}),
        }
        actual = review_rapido("listing_after", files, {})
        self.assertEqual(summarize_review("rapido", actual)["outcome"], "PASS")

    def test_listing_after_accepts_original_listing_only_choice(self):
        files = {
            'backend': workbook({'backend': [['款号', 'SKU', '商品名称'], ['TEST001', '001', 'SYNTHETIC']]}),
            'listing': workbook({'listing': [['商品货号', 'SKU', '商品名称'], ['TEST001', '001', 'SYNTHETIC']]}),
        }
        result = review_rapido('listing_after', files, {})
        self.assertEqual(summarize_review('rapido', result)['outcome'], 'PASS')
        with self.assertRaisesRegex(ValueError, '至少提供一份'):
            review_rapido('listing_after', {'backend': files['backend']}, {})

    def test_rapido_before_uses_original_validation(self):
        with self.assertRaisesRegex(ValueError, "规则表必须包含"):
            review_rapido("listing_before", {"processed": workbook({"加工": [["商家编码"]]}),
                                             "rules": workbook({"bad": [["错误规则"]]})}, {})

    def test_rapido_before_real_algorithm_reports_unresolved_code(self):
        rules = workbook({"颜色编码&规格值": [[""], [""], ["规则"]],
                          "尺码编码&规格值": [[""], [""], [""], ["规则"]],
                          "商品所属分类id": [[""], [""], ["规则"]]})
        headers = ["商家编码", "货号", "年度", "颜色", "颜色2", "尺寸", "尺寸2", "尺寸2", "吊牌价", "标题", "所属分类", "所属分类2", "性别"]
        actual = review_rapido("listing_before", {"rules": rules, "processed": workbook({"加工": [headers, ["INVALID", "TEST001"]]})}, {"size_mode": "old"})
        self.assertEqual(actual["sizeMode"], "old")
        self.assertEqual(actual["results"][0]["status"], "待确认")
        self.assertEqual(summarize_review("rapido", actual)["outcome"], "UNKNOWN")

    def test_formula_without_cache_is_not_zero(self):
        content = workbook({"formula": [["=1+1"]]})
        with self.assertRaisesRegex(ValueError, "缓存"):
            _sheets(content)
        self.assertEqual(_sheets(content, preserve_errors=True)[0]["rows"], [["#未缓存结果"]])

    def test_dates_remain_excel_serial_numbers(self):
        value = _sheets(workbook({"dates": [[datetime(2026, 12, 9, 9)]]}))[0]["rows"][0][0]
        self.assertIsInstance(value, (float, int))

    def test_coupon_keeps_manual_review_and_scope(self):
        record = {"url": "https://innoadmin.innourl.cn/inno/bonus.php?act=edit&type_id=123",
                  "fields": {"优惠券类型": "满减券", "优惠券名称": "SYNTHETIC"}, "pageSchema": []}
        capture = {"collection_complete": True, "records": [record]}
        params = {"coupon_ids": ["123"]}
        result = review_rapido("coupon", {}, params, capture)
        self.assertEqual(result["records"][0]["status"], "pending")
        self.assertEqual(summarize_review("rapido", result)["outcome"], "UNKNOWN")
        item = result["records"][0]
        params["reviews"] = {"123": {"status": "passed", "data": item["data"], "rules": item["rules"]}}
        self.assertEqual(review_rapido("coupon", {}, params, capture)["records"][0]["status"], "passed")
        params["reviews"]["123"]["data"] = "stale"
        self.assertEqual(review_rapido("coupon", {}, params, capture)["records"][0]["status"], "stale")
        with self.assertRaisesRegex(ValueError, "范围"):
            review_rapido("coupon", {}, {"coupon_ids": ["different"]}, capture)

    def test_incomplete_capture_rejected(self):
        for tool in (review_columbia, review_rapido):
            with self.subTest(tool=tool.__name__), self.assertRaises(ValueError):
                tool("coupon", {"brand": workbook({"coupon": [["JDE Style"], ["AB1234"]]})} if tool is review_columbia else {},
                     {"confirmed": True}, {"collection_complete": False, "records": []})

    def test_columbia_web_original_fixture(self):
        files = {"brand": workbook({name: [["title"], ["日期", "发布时间", "分类", "投放社群", "参考文案"],
                                                   ["11/19", "09:00", "type", name, "SYNTHETIC"]]
                                    for name in ("排期-正价", "排期-奥莱")})}
        self.assertTrue(preview_columbia("web", files, {"year": 2026})["source_rows"])
        capture = {"collection_complete": True, "records": [{"id": "123", "name": "1119正价", "start": "2026-11-19",
                                                            "end": "2026-11-19", "speech": "SYNTHETIC", "status": "生效中"}]}
        result = review_columbia("web", files, {"year": 2026, "confirmed": True}, capture)
        self.assertEqual(summarize_review("columbia", result)["outcome"], "PASS")
        capture["records"][0]["speech"] = "DIFFERENT"
        self.assertEqual(summarize_review("columbia", review_columbia("web", files, {"year": 2026, "confirmed": True}, capture))["outcome"], "FAIL")
        with self.assertRaises(ValueError):
            review_columbia("web", files, {"confirmed": True}, capture)

    def test_columbia_coupon_original_fixture(self):
        files = {"brand": workbook({"coupon": [["JDE Style"], ["AB1234"]]})}
        selection = preview_columbia("coupon-preview", files, {"sheet": "coupon", "column": "A"})
        capture = {"collection_complete": True, "records": [
            {"id": "68114886", "name": "满2000减200", "complete": True, "mode": "全部商品", "products": [],
             "usage_rules_text": "满2000减200元券，单笔订单实付满2000元及以上可使用。"},
            {"id": "68116882", "name": "满1000减100", "complete": True, "mode": "全部商品", "products": [],
             "usage_rules_text": "满1000减100元券，单笔订单实付满1000元及以上可使用。"},
        ]}
        params = {"selection": selection, "confirmed": True}
        result = review_columbia("coupon", files, params, capture)
        self.assertEqual(summarize_review("columbia", result)["outcome"], "PASS")
        self.assertEqual(preview_columbia("coupon", files, {"sheet": "coupon", "column": "A"}), selection)
        capture["records"][0]["usage_rules_text"] = capture["records"][1]["usage_rules_text"]
        mismatch = review_columbia("coupon", files, params, capture)
        self.assertEqual(summarize_review("columbia", mismatch)["outcome"], "FAIL")
        capture["records"][0]["complete"] = False
        with self.assertRaises(ValueError):
            review_columbia("coupon", files, params, capture)

    def test_original_selection_is_revalidated_against_bytes(self):
        files = {"brand": workbook({"coupon": [["JDE Style"], ["AB1234"]]})}
        selection = preview_columbia("coupon-preview", files, {"sheet": "coupon", "column": "A"})
        changed = {"brand": workbook({"coupon": [["JDE Style"], ["AB9999"]]})}
        with self.assertRaises(ValueError):
            review_columbia("coupon", changed, {"selection": selection, "confirmed": True},
                            {"collection_complete": True, "records": [{"complete": True}]})


if __name__ == "__main__":
    unittest.main()
