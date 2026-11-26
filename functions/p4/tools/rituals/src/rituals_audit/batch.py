"""Whole confirmed batch comparison, including all matching published links per code."""
import csv
import html
import io
import time
from datetime import datetime, timezone, timedelta

from pydantic import Field, field_validator
from .models import Channel, Identifier, MinorAmount, Model, StandardRow, Snapshot


class CatalogueItem(Model):
    product_id: Identifier
    product_title: str = Field(max_length=1000)
    sku_id: Identifier
    sku_code: str = Field(max_length=160)
    specification: str = Field(max_length=500)
    price_minor: MinorAmount | None
    live: bool
    verified: bool
    revision: str | None = Field(default=None, max_length=200)


class Catalogue(Model):
    channel: Channel
    shop_id: Identifier
    shop_name: str = Field(max_length=500)
    page_url: str = Field(max_length=2000)
    adapter_version: Identifier
    requested_codes: list[Identifier] = Field(max_length=5000)
    complete: bool
    items: list[CatalogueItem] = Field(max_length=50000)
    errors: list[str] = Field(max_length=200)
    captured_at: float
    product_count: int = Field(ge=0, le=30000)

    @field_validator("captured_at")
    @classmethod
    def finite_time(cls, value):
        import math
        if not math.isfinite(value): raise ValueError("INVALID_CAPTURE_TIME")
        return value


def verify_batch(rows: list[StandardRow], captures: list[Catalogue], now=None):
    now = time.time() if now is None else now
    if not rows or len({r.code for r in rows}) != len(rows): raise ValueError("INVALID_STANDARD_SCOPE")
    if len({c.channel for c in captures}) != len(captures): raise ValueError("DUPLICATE_CAPTURE_CHANNEL")
    by_channel = {c.channel: c for c in captures}
    output = []
    for row in rows:
        channels = {}
        for channel in row.channels:
            cap = by_channel.get(channel)
            reasons = []
            matches = []
            if cap is None:
                reasons.append("CHANNEL_NOT_READ")
            else:
                # Reuse the origin sanitizer used by single-product evidence. No auth query strings in audit.
                Snapshot(channel=cap.channel, shop_id=cap.shop_id, product_id="catalogue", stage="live",
                         page_url=cap.page_url, adapter_version=cap.adapter_version, complete=False,
                         page_supported=True, declared_sku_count=0, skus=[])
                if cap.shop_id == "UNVERIFIED" or not cap.shop_name: reasons.append("SHOP_IDENTITY_UNVERIFIED")
                if not cap.complete or cap.errors: reasons.append("CATALOGUE_INCOMPLETE")
                if not -30 <= now - cap.captured_at <= 600: reasons.append("CAPTURE_EXPIRED")
                if cap.requested_codes.count(row.code) != 1: reasons.append("CODE_SCOPE_NOT_READ")
                all_keys = [(i.product_id, i.sku_id) for i in cap.items]
                if len(all_keys) != len(set(all_keys)): reasons.append("DUPLICATE_SKU_EVIDENCE")
                if len({i.product_id for i in cap.items}) > cap.product_count: reasons.append("CATALOGUE_INCOMPLETE")
                found = [i for i in cap.items if i.sku_code == row.code]
                keys = [(i.product_id, i.sku_id) for i in found]
                if len(keys) != len(set(keys)): reasons.append("DUPLICATE_SKU_EVIDENCE")
                live = [i for i in found if i.live]
                if not live: reasons.append("NOT_LIVE" if found else "NOT_FOUND")
                for item in found:
                    status = "NOT_LIVE" if not item.live else "PASS"
                    if item.live:
                        if not item.verified or item.price_minor is None:
                            reasons.append("SKU_FIELDS_INCOMPLETE");status = "INCOMPLETE"
                        elif item.price_minor != row.price_minor: status = "FAIL"
                    matches.append(item.model_dump(mode="json") | {"status": status,
                        "difference_minor": None if item.price_minor is None else item.price_minor-row.price_minor})
            # A proven mismatch remains visible even if other evidence is incomplete.
            mismatch = any(m["status"] == "FAIL" for m in matches)
            channels[channel.value] = {"status": "FAIL" if mismatch else "INCOMPLETE" if reasons else "PASS",
                "complete": not reasons, "reasons": list(dict.fromkeys(reasons)), "matches": matches,
                "shop_id": cap.shop_id if cap else "UNVERIFIED", "shop_name": cap.shop_name if cap else "",
                "collection_errors": cap.errors if cap else []}
        statuses = [c["status"] for c in channels.values()]
        output.append({"code": row.code, "name": row.name, "price_minor": row.price_minor,
            "source_pages": sorted({r.page for r in row.source_regions}), "channels": channels,
            "status": "FAIL" if "FAIL" in statuses else "PASS" if all(s == "PASS" for s in statuses) else "INCOMPLETE"})
    counts = {s: sum(r["status"] == s for r in output) for s in ["PASS", "FAIL", "INCOMPLETE"]}
    return {"status": "FAIL" if counts["FAIL"] else "INCOMPLETE" if counts["INCOMPLETE"] else "PASS",
        "total": len(output), "counts": counts, "rows": output, "price_field": "base_sale_price",
        "captured_channels": [c.channel.value for c in captures], "independent_platform_proof": False}


REASONS = {"CHANNEL_NOT_READ":"渠道未读取", "SHOP_IDENTITY_UNVERIFIED":"店铺身份未确认",
    "CATALOGUE_INCOMPLETE":"商品目录未完整读取", "CAPTURE_EXPIRED":"采集已过期，请重新核验",
    "CODE_SCOPE_NOT_READ":"未完整查询此款号", "DUPLICATE_SKU_EVIDENCE":"SKU证据重复",
    "NOT_LIVE":"未找到销售中的SKU", "NOT_FOUND":"后台未找到此款号", "SKU_FIELDS_INCOMPLETE":"SKU字段或价格缺失"}
STATUS = {"PASS":"一致", "FAIL":"价格不一致", "INCOMPLETE":"待处理", "NOT_LIVE":"未上架"}
CHANNELS = {"mini_program":"小程序", "wechat_shop":"微信小店"}


def report_rows(result):
    for row in result["rows"]:
        for channel, detail in row["channels"].items():
            for match in detail["matches"] or [{}]:
                yield [row["code"], row["name"], f'{row["price_minor"]/100:.2f}', CHANNELS[channel],
                    detail["shop_id"], match.get("product_id", ""), match.get("sku_id", ""),
                    "" if match.get("price_minor") is None else f'{match["price_minor"]/100:.2f}',
                    "" if match.get("difference_minor") is None else f'{match["difference_minor"]/100:+.2f}',
                    STATUS[detail["status"]], STATUS.get(match.get("status", detail["status"]), detail["status"]),
                    "、".join(REASONS.get(r,r) for r in detail["reasons"]), " / ".join(detail["collection_errors"])]


HEADERS = ["款号", "商品名称", "标准价（元）", "渠道", "店铺ID", "商品ID", "SKU ID", "后台销售价（元）", "差额（元）", "渠道结论", "此SKU对照", "待处理原因", "采集说明"]


def render_report(batch_id, run_id, standard_id, at, result):
    rows = list(report_rows(result))
    stream = io.StringIO(newline="");writer = csv.writer(stream)
    # Prefix formula-like textual cells to keep opening a report in Excel passive.
    writer.writerow(HEADERS)
    for row in rows: writer.writerow(["'"+str(v) if str(v).startswith(("=","+","-","@","\t","\r")) else v for v in row])
    esc = lambda x: html.escape(str(x), quote=True)
    table = "".join("<tr>"+"".join("<td>"+esc(v)+"</td>" for v in row)+"</tr>" for row in rows)
    when = datetime.fromtimestamp(at, timezone(timedelta(hours=8))).isoformat(timespec="seconds")
    counts = result["counts"]
    document = f'''<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Rituals 上新价格核验报告</title><style>body{{font:14px system-ui,"Microsoft YaHei";margin:0;background:#f3f6fa;color:#182a45}}main{{max-width:1500px;margin:auto;padding:40px}}header{{background:#112c55;color:white;padding:30px;border-radius:18px}}small{{color:#83dfcc}}h1{{font-size:30px}}.cards{{display:flex;gap:16px;margin:24px 0}}.cards div{{background:white;padding:24px;border-radius:12px;min-width:130px}}b{{font-size:27px}}.table{{overflow:auto;background:white;border-radius:12px}}table{{border-collapse:collapse;width:100%;white-space:nowrap}}th,td{{padding:13px 16px;text-align:left;border-bottom:1px solid #e4ebf3}}th{{background:#eaf1f9}}td:nth-child(2),td:nth-last-child(1){{white-space:normal;min-width:160px}}p{{line-height:1.7}}@media print{{main{{padding:5px}}header{{color:#182a45;background:#edf3fa}}.table{{overflow:visible}}table{{white-space:normal;font-size:10px}}th,td{{padding:5px}}}}</style>
<main><header><small>RITUALS · PRICE AUDIT</small><h1>上新价格核验报告</h1><p>批次 {esc(batch_id)} · 结论 {esc(STATUS[result['status']])}<br>生成时间 {esc(when)}<br>核验编号 {esc(run_id)}<br>标准版本 {esc(standard_id)}</p></header>
<div class="cards"><div><b>{result['total']}</b><br>本期款号</div><div><b>{counts['PASS']}</b><br>一致</div><div><b>{counts['FAIL']}</b><br>价格不一致</div><div><b>{counts['INCOMPLETE']}</b><br>待处理</div></div>
<p>核对字段：已保存的基础销售价。每个款号在适用渠道的全部已找到销售中链接逐条列出；待处理不能当作通过。页面为客户端只读采集的记录，不是平台独立出具的证明。{'本批次为技术测试，不代表正式业务签发。' if batch_id.startswith('TEST-') else ''}</p>
<div class="table"><table><thead><tr>{''.join('<th>'+esc(h)+'</th>' for h in HEADERS)}</tr></thead><tbody>{table}</tbody></table></div>
<p>审计仅保存在本机；本机管理员可以整体删除或替换文件。请保留原PDF与JSON审计包的独立备份。</p></main></html>'''
    return document.encode("utf-8"), ("\ufeff"+stream.getvalue()).encode("utf-8")
