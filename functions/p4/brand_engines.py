"""Byte-only adapters to the unchanged employee-tool engines.

No network, task storage or identity decisions belong here. Callers freeze and
authorize parameters/files before calling, then archive the returned raw result.
"""
from __future__ import annotations

from datetime import date, datetime, time
from io import BytesIO
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parent
MAX_BYTES = 10 * 1024**2
ROLES = {
    "legacy": {"brand", "platform"}, "direct": {"brand", "second", "platform", "master"},
    "membership": {"brand", "platform", "master"}, "fixed-price": {"brand", "platform"},
    "web": {"brand"}, "coupon": {"brand"},
}


def _files(files, required, optional=()):
    if not isinstance(files, dict) or not required <= files.keys() or files.keys() - required - set(optional):
        raise ValueError("原表角色不完整或包含未支持角色")
    if any(not isinstance(value, bytes) or not value or len(value) > MAX_BYTES for value in files.values()):
        raise ValueError("原表必须是非空且不超过 10 MiB 的文件字节")


def _capture(capture):
    if not isinstance(capture, dict) or capture.get("collection_complete") is not True or not isinstance(capture.get("records"), list):
        raise ValueError("采集未完整确认，不能执行整批复核")
    if not capture["records"]:
        raise ValueError("采集记录为空，不能形成整批结论")
    return capture["records"]


def _run(args, payload):
    completed = subprocess.run(args, input=json.dumps(payload, ensure_ascii=False, allow_nan=False),
                               capture_output=True, text=True, encoding="utf-8", timeout=90,
                               cwd=ROOT.parent)
    if completed.returncode:
        # Original errors contain generated temporary paths only, never caller paths.
        lines = completed.stderr.strip().splitlines()
        message = next((line for line in lines if line.startswith("Error:")), lines[-1] if lines else "原计算器执行失败")
        raise ValueError(message)
    return json.loads(completed.stdout)


def _columbia(operation, files, parameters, capture=None):
    with TemporaryDirectory(prefix="p4-columbia-") as directory:
        paths = {}
        for role, content in files.items():
            path = Path(directory) / (role + ".xlsx")
            path.write_bytes(content)
            paths[role] = str(path)
        request = {"operation": operation, "files": paths, "options": parameters}
        if capture is not None:
            request.update(operation="review", module=operation, capture=capture)
        script = "import sys,json;sys.path.insert(0,sys.argv[1]);from bridge import review;print(json.dumps(review(json.load(sys.stdin)),ensure_ascii=False))"
        return _run([sys.executable, "-B", "-X", "utf8", "-c", script,
                     str(ROOT / "tools/columbia/python_engine")], request)


def review_columbia(operation: str, files: dict[str, bytes], parameters: dict, capture: dict | None = None) -> dict:
    if operation == "fixed-price-custom":
        operation, parameters = "fixed-price", {**parameters, "price_columns_mode": "custom"}
    if operation not in ROLES:
        raise ValueError("不支持的哥伦比亚复核类型")
    _files(files, ROLES[operation])
    if parameters.get("confirmed") is not True:
        raise ValueError("请先人工确认原表及选择范围")
    records = _capture(capture) if operation in ("web", "coupon") else []
    return _columbia(operation, files, parameters, records)


def preview_columbia(operation: str, files: dict[str, bytes], parameters: dict) -> dict:
    """Use original RPC names: sheets, coupon-columns/coupon-preview, etc.

    web returns the original parsed source rows for a confirmed explicit year.
    Review options remain the original bridge options, including selection and
    confirmed; no generic column guessing or alternate matching is performed.
    """
    operation = {"membership": "membership-preview", "direct": "direct-preview",
                 "fixed-price-custom": "fixed-price-preview", "coupon": "coupon-preview"}.get(operation, operation)
    allowed = {"sheets": {"brand"}, "coupon-columns": {"brand"}, "coupon-preview": {"brand"},
               "membership-preview": {"brand"}, "direct-first-columns": {"brand"},
               "direct-preview": {"brand", "second"}, "fixed-price-preview": {"brand", "platform"}}
    if operation == "web":
        _files(files, {"brand"})
        year = parameters.get("year")
        if type(year) is not int or not 2000 <= year <= 2100:
            raise ValueError("请填写明确的排期年份")
        with TemporaryDirectory(prefix="p4-columbia-preview-") as directory:
            path = Path(directory) / "brand.xlsx"
            path.write_bytes(files["brand"])
            script = "import sys,json;sys.path.insert(0,sys.argv[1]);from task_review.engine import read_schedule;from dataclasses import asdict;print(json.dumps({'source_rows':[asdict(r) for r in read_schedule(sys.argv[2],int(sys.argv[3]))]},ensure_ascii=False))"
            return _run([sys.executable, "-B", "-X", "utf8", "-c", script,
                         str(ROOT / "tools/columbia/python_engine"), str(path), str(year)], {})
    if operation not in allowed:
        raise ValueError("不支持的原表预览类型")
    _files(files, allowed[operation])
    return _columbia(operation, files, parameters)


def _sheets(content, *, preserve_errors=False):
    """Retain Excel numeric dates and cached formulas as the original JS reader.

    openpyxl only decodes the workbook; all matching/calculation remains in JS.
    """
    import openpyxl
    from openpyxl.utils.datetime import to_excel
    with ZipFile(BytesIO(content)) as archive:
        if len(archive.infolist()) > 2000 or sum(i.file_size for i in archive.infolist()) > 64 * 1024**2:
            raise ValueError("工作簿解压后超出限制")
    formula_book = openpyxl.load_workbook(BytesIO(content), read_only=True, data_only=False, keep_links=False)
    cached_book = openpyxl.load_workbook(BytesIO(content), read_only=True, data_only=True, keep_links=False)
    try:
        sheets = []
        for formula_ws, cached_ws in zip(formula_book, cached_book):
            if formula_ws.max_row > 300000 or formula_ws.max_column > 16384:
                raise ValueError("工作表行列超出限制")
            rows = []
            for formulas, cached in zip(formula_ws.iter_rows(), cached_ws.iter_rows()):
                values = []
                for original, cell in zip(formulas, cached):
                    value = cell.value
                    if original.data_type == "f" and value is None:
                        if not preserve_errors:
                            raise ValueError("公式没有缓存结果，请在 Excel 中重算并保存")
                        value = "#未缓存结果"
                    elif cell.data_type == "e" and not preserve_errors:
                        raise ValueError("工作簿含 Excel 错误值")
                    if isinstance(value, (datetime, date, time)):
                        value = to_excel(value, cached_book.epoch)
                    values.append(value if value is not None else "")
                rows.append(values)
            sheets.append({"name": formula_ws.title, "date1904": cached_book.epoch.year == 1904, "rows": rows})
        return sheets
    finally:
        formula_book.close()
        cached_book.close()


def generate_rapido_products(files: dict[str, bytes], parameters: dict) -> dict:
    _files(files, {"original", "rules"})
    if parameters.get("size_mode", "new") not in ("new", "old"):
        raise ValueError("请选择原工具支持的尺码模式")
    sheets = {role: _sheets(content, preserve_errors=True) for role, content in files.items()}
    return _run(["node", str(ROOT / "brand_engines.mjs")],
                {"operation": "generate_products", "files": sheets, "parameters": parameters})


def review_rapido(operation: str, files: dict[str, bytes], parameters: dict, capture: dict | None = None) -> dict:
    required = {"price": {"backend"}, "listing_before": {"processed", "rules"},
                "listing_after": {"backend"}, "coupon": set()}
    optional = {"price": {"price", "time", "original"}, "listing_before": {"original"},
                "listing_after": {"listing", "price", "commission", "follow"}, "coupon": set()}
    if operation not in required:
        raise ValueError("不支持的 RAPIDO 复核类型")
    _files(files, required[operation], optional[operation])
    if operation == "price" and not (files.keys() & {"price", "time"}):
        raise ValueError("请提供调价标准表或促销时间表")
    if operation == "listing_after" and not (files.keys() & {"listing", "price", "commission", "follow"}):
        raise ValueError("请至少提供一份本批复核依据表")
    if operation == "listing_before" and parameters.get("size_mode", "new") not in ("new", "old"):
        raise ValueError("请选择原工具支持的尺码模式")
    records = _capture(capture) if operation == "coupon" else None
    sheets = {role: _sheets(content, preserve_errors=True) for role, content in files.items()}
    return _run(["node", str(ROOT / "brand_engines.mjs")],
                {"operation": operation, "files": sheets, "parameters": parameters, "records": records})


def summarize_review(tool: str, result: dict) -> dict:
    """Translate original conclusions, retaining unresolved and empty outcomes."""
    unknown = {"complete": False, "outcome": "UNKNOWN"}
    if tool == "rapido":
        if "records" in result and "timeReview" in result:
            states = [r.get("status") for r in result["records"]]
            if not states or any(s not in ("passed", "problem") for s in states):
                return unknown
            return {"complete": True, "outcome": "FAIL" if "problem" in states else "PASS"}
        rows = result.get("results", [])
        if not rows or result.get("sourceOnly") or any(r.get("status") not in ("一致", "不一致") for r in rows):
            return unknown
        return {"complete": True, "outcome": "FAIL" if any(r["status"] == "不一致" for r in rows) else "PASS"}
    status = result.get("summary", {}).get("status")
    if status in ("导出范围内全部一致", "已核对价格全部一致", "商品与数量一致", "本次生效中任务日期与文案全部一致", "款号及券金额核对通过"):
        if not result.get("records"):
            return unknown
        return {"complete": True, "outcome": "PASS"}
    if status in ("发现价格差异", "发现商品清单差异", "存在日期或文案差异"):
        return {"complete": True, "outcome": "FAIL"}
    if status == "存在差异 / 待确认":
        rows = result.get("records", []) + result.get("rule_records", [])
        if rows and all(row.get("status") in ("匹配", "缺失", "一致", "不一致") for row in rows):
            if any(row["status"] in ("缺失", "不一致") for row in rows):
                return {"complete": True, "outcome": "FAIL"}
    return unknown
