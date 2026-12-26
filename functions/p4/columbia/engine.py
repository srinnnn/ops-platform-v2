"""Run the original comparison rules against already bounded, in-memory inputs."""

from dataclasses import asdict
from io import BytesIO
from zipfile import ZIP_DEFLATED, ZipFile

from ..core_files import canonical
from . import (
    coupon_styles, direct_columns, direct_engine, exception_export,
    fixed_price_columns, fixed_price_engine, legacy, membership_headers, schedule,
)


def _direct_options(params):
    keys = ("source1_sheet", "source1_price_column", "source2_sheet")
    if not all(params.get(key) for key in keys):
        raise ValueError("请先选择两张原表的工作表及原表1价格列")
    return {key: params[key] for key in keys}


def preview(operation, books, params):
    brand = books["brand"]
    result = {"sheets": brand.sheets, "workbooks": {k: b.sheets for k, b in books.items()}}
    sheet = params.get("sheet")
    if operation == "web":
        result["source_rows"] = [asdict(r) for r in schedule.read_schedule(brand, params.get("year"))]
    elif operation == "coupon" and sheet:
        if params.get("column"):
            result["selection"] = coupon_styles.inspect_selection(brand, sheet, params["column"])
        else:
            result.update(coupon_styles.inspect_columns(brand, sheet))
    elif operation == "membership" and sheet:
        result["selection"] = membership_headers.inspect_scope(brand, sheet)
    elif operation == "direct":
        if "second_price_header" in params:
            if "second" not in books:
                raise ValueError("请上传品牌原表2")
            opts = _direct_options(params)
            result["selection"] = direct_columns.inspect_direct(
                books["second"], params["second_price_header"], brand, True,
                opts["source1_sheet"], opts["source1_price_column"], opts["source2_sheet"],
            )
        elif sheet:
            result.update(direct_columns.inspect_first_columns(brand, sheet))
    elif operation in ("fixed-price", "fixed-price-custom") and (
        "platform_column" in params or "brand_column" in params
    ):
        if "platform" not in books:
            raise ValueError("请上传平台导出表")
        result["selection"] = fixed_price_columns.inspect_price_columns(
            books["platform"], brand, params.get("platform_column"), params.get("brand_column"),
            params.get("brand_sheet"),
        )
    return result


def prepare_collection(operation, brand, params):
    if operation == "web":
        schedule.read_schedule(brand, params.get("year"))
    elif "selection" in params:
        selection = params["selection"]
        if not isinstance(selection, dict) or selection != coupon_styles.inspect_selection(
            brand, selection.get("sheet"), selection.get("column")
        ):
            raise ValueError("文件或款号列选择发生变化，请重新预览并确认")


def _prices(operation, books, params):
    platform, brand = books["platform"], books["brand"]
    selection = params.get("selection")
    if operation == "legacy":
        return legacy.review_files(platform, brand, True)
    if operation == "direct":
        args = (platform, brand, books["second"], books["master"])
        if "second_price_header" not in params:
            return direct_engine.review_files(*args)
        opts = _direct_options(params)
        return direct_columns.review_selected(
            *args, params["second_price_header"], selection, True, True,
            opts["source1_sheet"], opts["source1_price_column"], opts["source2_sheet"],
        )
    if operation == "membership":
        return membership_headers.review_selected(platform, brand, books["master"], selection, True)
    mode = "custom" if operation == "fixed-price-custom" else params.get("price_columns_mode", "preset")
    if mode == "custom":
        return fixed_price_columns.review_selected(platform, brand, selection, True, params.get("brand_sheet"))
    if mode != "preset":
        raise ValueError("未知的价格列选择方式，请重新选择")
    if "brand_sheet" in params:
        return fixed_price_columns.review_preset(platform, brand, params["brand_sheet"], True)
    return fixed_price_engine.review_files(platform, brand, True)


def review(operation, books, params, records=None):
    if params.get("confirmed") is not True:
        raise ValueError("请先人工确认原表及选择范围")
    if operation == "coupon":
        result = coupon_styles.review_selected(books["brand"], params.get("selection"), True, records)
    elif operation == "web":
        rows = schedule.read_schedule(books["brand"], params.get("year"))
        result = schedule.automatic_compare(records, rows, collection_complete=True)
        result["source_rows"] = [asdict(row) for row in rows]
    else:
        result = _prices(operation, books, params).to_dict()
        if result["summary"]["status"] == "表格不适用 / 未执行":
            raise ValueError("请核对模板及所选工作表。" + result["issues"][0]["message"])
    result["browser_module"] = "fixed-price" if operation == "fixed-price-custom" else operation
    if operation not in ("web", "coupon"):
        result["exception_sources"] = exception_export.capture_sources(result, books, params)
    return result


def summary(result):
    # Only core conclusions survive detail pruning. Selections, samples and
    # individual product codes belong in the short-lived report.
    return {k: v for k, v in result["summary"].items()
            if isinstance(v, (bool, int)) or k in (
                "status", "rule_version", "counts", "backend_counts", "rule_counts",
                "quantity_check", "price_source_counts",
            )}


def report(task, result):
    context = {
        "task_id": task["task_id"], "started_at": task.get("created_at"),
        "inputs": [{"role": role, "filename": item["name"]} for role, item in task["originals"].items()],
    }
    output = BytesIO()
    with ZipFile(output, "w", compression=ZIP_DEFLATED) as archive:
        archive.writestr("result.json", canonical(result))
        archive.writestr("异常明细.xlsx", exception_export.export(result, context))
    return output.getvalue()
