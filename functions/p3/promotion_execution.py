"""Version-bound promotion steps. Only the isolated merchant adapter can receive mutations."""
from base64 import b64encode

from .promotion_preview import _fingerprint
from .promotion_xlsx import new_book, workbook_bytes
from .validation import PreviewError, fields, text


LABELS = {
    "attributes": "创建缺少的标签后重新核对", "coupon": "核实活动与优惠规则", "goods": "导入完整商品清单",
    "qr": "核实非公开领券码", "banners": "导入商品标签", "prices": "导入目标售价",
    "navigation": "核对图片和导航链接", "display": "更新导航显示状态", "review": "独立复查",
}
# Only the isolated profile has a verified import layout. Never infer a real store's columns.
LAYOUTS = {
    "SALE": ("SPU批量编辑", ["*商品编码", "销售价", "banner系列(多选)"]),
    "COUPON": ("商品SKU模板", ["*商品编码\n（请使用文本格式）", "SKU编码"]),
}


def products(data):
    return data["settings"]["targets" if data["kind"] == "SALE" else "products"]


def steps(payload):
    if payload.get("pending"):
        return ["attributes"]
    if payload["input"]["kind"] == "SALE":
        return ["banners", "prices", "navigation", "display", "review"]
    return ["coupon", "goods", "qr", "review"]


def overview(payload):
    result = list(payload["completed"])
    if payload["phase"] in ("collect", "passed", "differences", "blocked"):
        return result
    for index, step in enumerate(steps(payload)[payload["index"]:]):
        state = "等待执行"
        if not index:
            state = {"preview": "待确认", "uncertain": "结果待确认", "review": "复查中",
                     "running": "执行中"}[payload["phase"]]
        result.append({"name": LABELS[step], "status": state})
    return result


def pending_labels(preview, data):
    issues = preview["issues"]
    if not issues or any(i["reason"] != "BANNER_VALUE_MISSING" for i in issues):
        return []
    old = {b for item in data["snapshot"]["data"]["products"] for b in item.get("banners", [])}
    names = list(dict.fromkeys(i["banner"] for i in issues))
    return [] if old.intersection(names) else names


def _import_rows(preview, step):
    for row in preview["rows"]:
        if step == "banners" and row["before_banners"] == row["after_banners"]:
            continue
        if step == "prices" and row["current_price"] == row["target_price"]:
            continue
        yield row


def _upload(preview, step, template):
    if template is not None:
        return b64encode(template.render(step, _import_rows(preview, step))).decode("ascii")
    sale = step != "goods"
    sheet, headers = LAYOUTS["SALE" if sale else "COUPON"]
    book = new_book()
    ws = book.create_sheet(sheet)
    ws.append(headers)
    n = 1
    for row in _import_rows(preview, step):
        values = [row["plu"]]
        if step == "banners":
            values.extend([None, ",".join(row["after_banners"])])
        elif step == "prices":
            values.append(row["target_price"])
        if any(isinstance(v, str) and len(v) > 32767 for v in values):
            raise PreviewError("IMPORT_TOO_LONG", message="单款标签过长，请核对后再执行。")
        n += 1
        for column, value in enumerate(values, 1):
            if value is not None:
                cell = ws.cell(n, column, value)
                cell.data_type = "s"
                cell.number_format = "@"
    return b64encode(workbook_bytes(book)).decode("ascii")


def _menus(preview):
    return [{"zone": n["zone"], "banner": n["banner"], **n["after"]} for n in preview["navigation"]]


def _instructions(step, payload, preview, template):
    if step == "attributes":
        return {"names": payload["pending"]}
    if step == "coupon":
        return {"name": preview["name"], "rules": preview["rules"]}
    if step == "qr":
        return {}
    if step in ("navigation", "display"):
        menus = _menus(preview)
        if step == "navigation":
            menus = [{**m, "visible": False} for m in menus]
        return {"menus": menus}
    return {"file_base64": _upload(preview, step, template), "name": preview["name"],
            "codes": [r["plu"] for r in preview["rows"]]}


def command(row, preview, template=None):
    p = row["payload"]
    step = steps(p)[p["index"]]
    if p["approved"] != preview["preview_sha256"] or p["environment"] != "isolated":
        raise PreviewError("NOT_APPROVED", status=403)
    if step == "review":
        return {"action": "verify", "activity_id": p["activity_id"], "batch_id": p["batch_id"]}
    key = _fingerprint([row["task_id"], p["store_id"], p["approved"], step])
    if p["phase"] == "uncertain":
        return {"action": "reconcile", "key": key}
    if p.get("template_sha256") != (template.digest if template else None):
        raise PreviewError("TEMPLATE_CHANGED", status=409, message="商城空模板发生变化，请重新预览后确认。")
    return {"action": "apply", "step": step, "key": key, "if_version": p["version"],
            "data": _instructions(step, p, preview, template)}


def _expected(payload, preview):
    expected = {k: payload[k] for k in ("activity_id", "store_id", "batch_id", "version")}
    expected.update(kind=preview["kind"], name=preview["name"], codes=[r["plu"] for r in preview["rows"]])
    batches = {r["step"]: r["import_id"] for r in payload["receipts"] if "import_id" in r}
    expected.update(import_batches=batches,
                    import_codes={step: [r["plu"] for r in _import_rows(preview, step)] for step in batches})
    if preview["kind"] == "SALE":
        snapshot = payload["input"]["snapshot"]["data"]
        expected.update(navigation=_menus(preview), values=snapshot["values"], attribute_id=snapshot["attribute_id"],
                        products=[{"plu": r["plu"], "banners": r["after_banners"], "current_price": r["target_price"]}
                                  for r in preview["rows"]])
    else:
        expected["rules"] = preview["rules"]
        expected["qr_id"] = payload["qr_id"]
    return expected


def advance(payload, preview, report, reviewer):
    step = steps(payload)[payload["index"]]
    if step == "review":
        fields(report, "report", ("state", "store_id", "actual"))
        differences = reviewer(_expected(payload, preview), report["actual"])
        shown = differences if len(differences) <= 100 else [
            *differences[:99], f"另有 {len(differences) - 99} 条差异，请按原清单核对完整批次。"]
        payload.update(phase="differences" if differences else "passed", differences=shown,
                       review_sha256=_fingerprint(report["actual"]))
        payload["completed"].append({"name": LABELS[step], "status": "存在差异" if differences else "复查通过"})
        return
    extra = ("import_id",) if step in ("goods", "banners", "prices") else ("qr_id",) if step == "qr" else ()
    fields(report, "report", ("state", "store_id", "key", "activity_id", "version", "batch_id", *extra))
    if extra:
        reference = text(report[extra[0]], extra[0], limit=96)
        if step == "qr":
            payload["qr_id"] = reference
        elif any(r.get("import_id") == reference for r in payload["receipts"]):
            raise PreviewError("REUSED_IMPORT", status=409)
    if report["key"] != payload["claim"]["key"]:
        raise PreviewError("WRONG_RECEIPT", status=409)
    for key in ("version", "activity_id", "batch_id"):
        value = text(report[key], key, limit=96)
        if key != "version" and payload.get(key, value) != value:
            raise PreviewError("WRONG_RECEIPT", status=409)
        if key == "version" and value == payload[key]:
            raise PreviewError("STALE_RECEIPT", status=409)
        payload[key] = value
    receipt = {"name": LABELS[step], "status": "已执行"}
    if extra:
        receipt["reference"] = reference
    elif step == "coupon":
        receipt["reference"] = report["activity_id"]
    payload["completed"].append(receipt)
    payload["receipts"].append({**report, "approved": payload["approved"], "step": step})
    if step == "attributes":
        payload.update(phase="collect", pending=[], status="COLLECTING", checked_at=None, items=[],
                       approved=None, index=0, refresh=True)
        return
    payload["index"] += 1
    payload["phase"] = "review" if steps(payload)[payload["index"]] == "review" else "running"
