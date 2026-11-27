"""Readable audit rows. Never infer a button click or a batch from proximity in time."""
import csv
import html
import io
import json
from datetime import datetime, timezone, timedelta

from .batch import HEADERS as PRICE_HEADERS, CHANNELS, STATUS, report_rows

HEADERS = PRICE_HEADERS + ["操作时间（北京时间）", "操作内容", "点击按钮／对应入口", "按钮含义", "处理结果",
    "修改前", "修改后", "操作人", "批次", "核验时间（北京时间）", "PDF页码", "关联范围", "记录说明", "事件序号", "核验编号", "标准版本"]
# Label, button, meaning. Processing records identify the corresponding entry,
# not an invented historical click.
ACTIONS = {
    "source.import": ("导入品牌PDF", "选择本期PDF", "导入本期价格依据文件"),
    "source.parse": ("读取PDF内容", "选择本期PDF", "读取文件页数和商品价格草稿"),
    "source.import_cancel": ("取消PDF导入", "取消导入", "停止本次文件导入"),
    "source.select_pages": ("选择核验页码", "确定页码", "指定本期要核对的PDF页码"),
    "source.open_page": ("查看PDF原页", "页码／查看原文", "打开原图核对商品和价格"),
    "source.read_candidates": ("读取本页商品", "页码／查看原文", "读取该页的商品草稿"),
    "source.read_draft": ("读取本页文字草稿", "查看本页Markdown文本草稿", "辅助阅读PDF原文"),
    "page.confirm": ("确认已检查原页", "我已检查本页全部内容", "确认已对照原图检查本页商品和价格"),
    "row.confirm": ("确认商品价格", "保存此行修改", "保存这款商品的名称、规格、价格和适用渠道"),
    "row.exclude": ("排除本期商品", "排除本期", "记录原因并将这款商品排除在本期范围外"),
    "row.confirmation_revoked": ("撤销商品确认", "修改已确认内容", "内容修改后需重新确认该商品"),
    "table.confirm": ("确认整表商品", "一键确认全部", "确认整表完整商品的名称、规格、标准价和适用渠道"),
    "table.channel": ("修改适用渠道", "小程序／微信小店复选框", "指定本批商品需要核对的销售渠道"),
    "table.confirmations_revoked": ("撤销整表确认", "修改适用渠道", "渠道变化后需重新确认整表"),
    "candidate.add": ("补录漏识别款号", "补入漏识别款号", "从原页补录未被识别的商品及原文"),
    "standard.submit": ("提交价格标准", "提交本人确认的标准版本", "保存本期已确认的价格标准版本"),
    "standard.submit_table": ("提交价格标准", "提交本人确认的标准版本", "保存整表及选页范围"),
    "standard.restore_read": ("恢复已确认标准", "恢复最近已确认标准", "恢复本机标准后重新采集后台价格"),
    "batch.collect": ("读取两渠道价格", "读取双渠道并核验本期全部款号", "只读采集小程序和微信小店商品及SKU销售价"),
    "verification.compare": ("完成整批价格对照", "读取双渠道并核验本期全部款号", "将两渠道已采集价格与本期标准逐SKU比较"),
    "verification.single_legacy": ("核验单个商品", "单商品核验（旧版）", "对照当时保存的单商品标准和快照"),
    "notification.acknowledge": ("确认看到价格异常", "我已看到整批异常", "仅确认已看到异常，不代表异常已解决"),
    "notification.revoke": ("撤销异常确认", "点击撤销确认", "撤销此前已看到异常的确认"),
    "audit.enter": ("打开审计调阅", "审计调阅", "查看本机保存的历史价格和操作记录"),
    "audit.leave": ("返回业务核价", "返回业务核价", "返回日常价格核验流程"),
    "audit.replay": ("查看一条历史操作", "上一步／下一步／操作记录", "查看所选操作的时间和修改内容"),
    "audit.export_result": ("导出核验报告", "导出此核验报告和审计包", "生成该次核验的报告副本"),
    "audit.export_legacy": ("导出旧版核验报告", "导出审计包（旧版）", "保存旧版核验记录副本"),
    "audit.timeline_read": ("查看历史操作", "检索操作时间线", "读取已保存的操作时间线"),
    "audit.history_read": ("查看历史核验结果", "查看此核验的历史结果", "读取当时保存的价格对照结果"),
    "audit.timeline_export": ("导出完整原始记录", "导出原始记录", "复制完整日志供进一步核查"),
    "audit.business_read": ("查看批次历史审计", "查看历史记录", "查看已保存批次的中文价格和操作表"),
    "audit.business_export": ("导出中文审计表", "导出全部批次CSV／导出当前批次CSV", "把已保存价格和操作记录整理成中文表格"),
    "audit.open_file": ("打开审计文件", "打开CSV／打开可视化报告", "打开已导出的中文审计文件"),
    "audit.open_folder": ("打开审计目录", "打开审计目录", "打开当前组件实际使用的本机审计文件夹"),
    "workspace.resume": ("继续本机工作", "Rituals 上新核价", "读取上次保存的工作进度"),
    "workspace.start": ("切换核验工作", "新开一批／继续上一份工作", "保留已有工作，建立或恢复工作进度"),
    "panel.minimized": ("缩小核验面板", "缩小（自动保存）", "进度保存后隐藏面板，再打开继续当前工作"),
    "audit.backup": ("备份本机审计", "本机备份命令", "生成一致的数据库副本并复制原PDF和已导出报告"),
    "binding.submit": ("确认商品对应关系", "确认商品映射（旧版）", "保存该商品、渠道和价格标准的对应关系"),
}
KINDS = {
    "source.imported": "source.import", "source.pages_selected": "source.select_pages",
    "standard.bulk_review_staged": "table.confirm", "standard.confirmed": "standard.submit",
    "batch.collection.started": "batch.collect", "batch.collection.failed": "batch.collect",
    "batch.collection.cancelled": "batch.collect", "batch.started": "verification.compare",
    "batch.completed": "verification.compare", "batch.failed": "verification.compare",
    "verification.started": "verification.single_legacy", "verification.completed": "verification.single_legacy",
    "notification.acknowledged": "notification.acknowledge", "notification.revoked": "notification.revoke",
    "batch.exported": "audit.export_result", "audit.exported": "audit.export_legacy",
    "audit.batch_viewed": "audit.history_read", "audit.timeline_viewed": "audit.timeline_read",
    "audit.timeline_exported": "audit.timeline_export", "audit.business_exported": "audit.business_export",
    "collection.started": "batch.collect", "collection.completed": "batch.collect",
    "binding.confirmed": "binding.submit",
    "workspace.started": "workspace.start", "workspace.switched": "workspace.start",
    "audit.backup_requested": "audit.backup", "audit.backup_completed": "audit.backup",
}
ALIASES = {"导入PDF":"source.import", "确定上新页":"source.select_pages", "查看原页":"source.open_page",
    "补入漏识别款号":"candidate.add", "检查原页":"page.confirm", "保存此行修改":"row.confirm",
    "排除本期":"row.exclude", "确认标准":"standard.submit", "切换审计调阅":"audit.enter",
    "新开一批":"workspace.start", "恢复上一份工作":"workspace.start"}
FIELDS = {"amount": "标准价", "name": "商品名称", "specification": "规格"}
TZ = timezone(timedelta(hours=8))


def stamp(at):
    return datetime.fromtimestamp(at, TZ).isoformat(sep=" ", timespec="milliseconds")[:-6]


def readable_value(value):
    if value is None: return ""
    if isinstance(value, bool): return "已勾选" if value else "未勾选"
    if isinstance(value, list):
        return "；".join(readable_value(v) for v in value)
    if isinstance(value, dict):
        if "row" in value: return readable_value(value["row"])
        if "price_minor" in value:
            return f"{value.get('code', '')} {value.get('name', '')} 标准价{value['price_minor']/100:.2f}元 " + "、".join(CHANNELS.get(c,c) for c in value.get("channels", []))
        if value.get("kind") == "exclude": return "排除：" + value.get("reason", "")
        return "；".join(str(k)+"："+readable_value(v) for k,v in value.items())
    return CHANNELS.get(str(value), str(value))


def describe(event, payload):
    kind = event["kind"]; action = payload.get("action") or KINDS.get(kind, kind)
    action = ALIASES.get(action, action)
    phase = payload.get("phase")
    known = ACTIONS.get(action)
    if action.startswith("field.edit:"):
        field = action.split(":", 1)[1].strip(); known = ("修改"+field, field, "更新核验面板中的此项内容")
    elif action.startswith("row.") and action[4:] in FIELDS:
        field = FIELDS[action[4:]]; known = ("修改商品"+field, field+"输入框", "修改面板标准内容，需重新确认；不修改商家后台价格")
    elif kind == "session.started": known = ("打开核价面板", "Rituals 上新核价", "开始一次本机核验操作")
    elif kind == "notification.shown": known = ("显示价格异常提醒", "系统自动显示", "提示有价格差异或资料待处理")
    elif kind.startswith("audit.retry_"): known = ("重试保存审计", "重试审计写入／自动恢复", "重新保存尚未收到落盘回执的操作")
    elif kind.startswith("batch.channel_"): known = ("读取渠道商品价格", "系统自动处理", "读取所选渠道商品及SKU价格")
    elif kind == "panel.closed": known = ("关闭核验面板", "关闭核验面板", "结束本次面板操作")
    if not known: known = ("其他已保存操作", "旧版未记录按钮名称", "此记录没有保存可识别的按钮说明")
    operation, button, meaning = known
    clicked = kind == "ui.requested"
    result = {"requested": "已点击，等待处理" if clicked else "已开始处理", "succeeded": "处理成功",
              "failed": "处理失败", "changed": "修改已保存"}.get(phase)
    if result is None:
        result = "处理失败" if kind.endswith("failed") else "已取消" if kind.endswith("cancelled") else "已开始处理" if kind.endswith("started") else "已保存记录"
    status = payload.get("status") or (payload.get("result", {}).get("status") if isinstance(payload.get("result"), dict) else None)
    if status: result += "："+STATUS.get(status, status)
    if payload.get("error"): result += "："+str(payload["error"])
    note = "按钮点击记录" if clicked else "修改记录" if phase == "changed" else "处理记录；不代表另一次按钮点击"
    if not payload.get("audit_context"):
        note += "；旧版未单独记录的点击、修改前后值无法追补"
    return [stamp(event["at"]), operation, button, meaning, result,
            readable_value(payload.get("before")), readable_value(payload.get("after")), event["actor"]], note


class BusinessAudit:
    def __init__(self, document):
        self.events = sorted(document["events"], key=lambda e:e["seq"])
        self.snapshot_seq = self.events[-1]["seq"] if self.events else 0
        self.standards = {s["id"]: {**s, "content": json.loads(s["content"])} for s in document["standards"]}
        self.groups = {}; self.run_standard = {}
        bindings={b["id"]:json.loads(b["content"]) for b in document.get("bindings",[])}
        for run in document.get("batch_runs", []):
            std = self.standards[run["standard_id"]]
            self.groups[run["id"]] = dict(standard_id=std["id"], batch_id=std["batch_id"], run_id=run["id"],
                at=run["at"], prices=list(report_rows(json.loads(run["result"]))))
            self.run_standard[run["id"]] = std["id"]
        for run in document.get("runs", []):
            std = self.standards[run["standard_id"]]; request = json.loads(run["request"])
            snapshot = request.get("snapshot", {}); result = json.loads(run["result"]); prices = []
            expected=bindings.get(request.get("binding_id"),{}).get("expected_codes")
            if expected is None:expected=[s.get("sku_code") for s in snapshot.get("skus",[])]
            for row in std["content"].get("rows", []):
                if row["code"] not in expected:continue
                for sku in [s for s in snapshot.get("skus", []) if s.get("sku_code") == row["code"]] or [{}]:
                    price = sku.get("price_minor")
                    prices.append([row["code"], row["name"], f"{row['price_minor']/100:.2f}", CHANNELS.get(snapshot.get("channel"), ""),
                        snapshot.get("shop_id", ""), snapshot.get("product_id", ""), sku.get("sku_id", ""),
                        "" if price is None else f"{price/100:.2f}", "" if price is None else f"{(price-row['price_minor'])/100:+.2f}",
                        STATUS.get(result.get("status"), "待处理"), "旧版单商品核验", "", ""])
            self.groups[run["id"]] = dict(standard_id=std["id"], batch_id=std["batch_id"], run_id=run["id"], at=run["at"], prices=prices)
            self.run_standard[run["id"]] = std["id"]
        for std in self.standards.values():
            if not any(g["standard_id"] == std["id"] for g in self.groups.values()):
                prices = [[r["code"],r["name"],f"{r['price_minor']/100:.2f}",CHANNELS.get(c,c),"","","","","","尚未核验","尚未核验","",""]
                          for r in std["content"].get("rows", []) for c in r.get("channels", [])]
                self.groups["standard:"+std["id"]] = dict(standard_id=std["id"], batch_id=std["batch_id"], run_id="", at=None, prices=prices)

    @classmethod
    def from_audit(cls, audit, snapshot_seq=None):
        own = not audit.db.in_transaction
        if own: audit.db.execute("BEGIN")
        try:
            document = {t: [dict(r) for r in audit.db.execute(f"SELECT * FROM {t}")]
                        for t in ("events", "standards", "batch_runs", "runs", "bindings")}
        finally:
            if own: audit.db.rollback()
        if snapshot_seq is not None:
            document["events"]=[e for e in document["events"] if e["seq"] <= snapshot_seq]
            cutoff=max((e["at"] for e in document["events"]),default=0)
            for table in ("standards","batch_runs","runs","bindings"):document[table]=[r for r in document[table] if r["at"] <= cutoff]
        return cls(document)

    def rows(self):
        seen = set()
        for event in self.events:
            if event["kind"] == "client.health": continue
            payload = json.loads(event["payload"]); context = payload.get("audit_context") or {}
            run_id = context.get("run_id") or payload.get("run_id")
            std_id = context.get("standard_id") or payload.get("standard_id") or self.run_standard.get(run_id)
            if not std_id and isinstance(payload.get("binding"),dict):std_id=payload["binding"].get("standard_id")
            batch = context.get("batch_id") or payload.get("batch_id")
            # Old notifications/collections link explicit object IDs, never the closest timestamp.
            for ident in payload.get("object_ids", []):
                if ident in self.run_standard: run_id = ident; std_id = self.run_standard[ident]
                elif ident in self.standards and not std_id: std_id = ident
            if std_id in self.standards: batch = self.standards[std_id]["batch_id"]
            relevant = [g for g in self.groups.values() if (g["run_id"] == run_id if run_id else g["standard_id"] == std_id if std_id else False)]
            values, note = describe(event, payload)
            if event["kind"] == "source.pages_selected":values[6]="第"+"、".join(str(p) for p in payload.get("pages",[]))+"页"
            scope = "单品" if context.get("code") else "所选渠道" if context.get("channel") else "整个标准版本" if std_id and not run_id else "整次核验" if run_id else "批次操作" if batch else "未归属批次"
            emitted = False
            for group in relevant:
                for index, price in enumerate(group["prices"]):
                    if context.get("code") and price[0] != context["code"]: continue
                    if context.get("channel") and price[3] != CHANNELS.get(context["channel"], context["channel"]): continue
                    seen.add((group["standard_id"], group["run_id"], index)); emitted = True
                    yield price + values + [group["batch_id"], stamp(group["at"]) if group["at"] else "", context.get("page") or "",
                        scope, note, event["seq"], group["run_id"], group["standard_id"]]
            if not emitted:
                staged=payload.get("rows",[]) if event["kind"] == "standard.bulk_review_staged" else []
                if not staged and isinstance(payload.get("after"),dict) and "price_minor" in payload["after"]:staged=[payload["after"]]
                staged_prices=[[r.get("code",""),r.get("name",""),f"{r['price_minor']/100:.2f}",CHANNELS.get(c,c),"","","","","","草稿，未核验","草稿，未核验","",""]
                               for r in staged if isinstance(r,dict) and type(r.get("price_minor")) is int for c in r.get("channels",[""])]
                fallback=[context.get("code") or "", "", "", CHANNELS.get(context.get("channel"), ""), "", "", "", "", "", "", "", "", ""]
                for price in staged_prices or [fallback]:
                    yield price + values + [batch or "未归属批次", "", context.get("page") or "", scope, note, event["seq"], run_id or "", std_id or ""]
        for group in self.groups.values():
            for index, price in enumerate(group["prices"]):
                if (group["standard_id"], group["run_id"], index) not in seen:
                    yield price + ["", "已存价格结果", "旧版未记录按钮名称", "查看当时保存的标准或核验结果", "已保存", "", "", ""] + [
                        group["batch_id"], stamp(group["at"]) if group["at"] else "", "", "价格结果", "缺少可关联的操作记录，不补造点击时间", "", group["run_id"], group["standard_id"]]

    def batches(self):
        groups = {}
        for std in self.standards.values():
            item = groups.setdefault(std["batch_id"], {"batch_id":std["batch_id"], "at":std["at"], "versions":0, "runs":0})
            item["versions"] += 1; item["at"] = max(item["at"], std["at"])
        for group in self.groups.values():
            if group["run_id"]: groups[group["batch_id"]]["runs"] += 1
        # Include explicitly named drafts that never reached standard submission.
        for e in self.events:
            p=json.loads(e["payload"]); batch=(p.get("audit_context") or {}).get("batch_id") or p.get("batch_id")
            if batch:
                item=groups.setdefault(batch,{"batch_id":batch,"at":e["at"],"versions":0,"runs":0})
                item["at"]=max(item["at"],e["at"])
        return sorted(groups.values(), key=lambda g:g["at"], reverse=True)


def select_rows(rows, filters):
    for row in rows:
        if filters.get("batch_id") and row[21] != filters["batch_id"]: continue
        if filters.get("unassigned") and row[21] != "未归属批次": continue
        yield row


def safe_cell(value):
    text = str(value)
    # Numeric price columns are supplied by the report generator; prevent formula injection in text.
    return "'"+text if text.startswith(("=", "+", "-", "@", "\t", "\r")) else text


def csv_bytes(rows):
    output=io.StringIO(newline="");writer=csv.writer(output);writer.writerow(HEADERS)
    for row in rows:
        cells=list(row)
        # CSV cannot carry Excel number formats. Explicit timezone text keeps
        # Excel from reformatting full timestamps as minutes/seconds on open.
        for index in (13,22):
            if cells[index]:cells[index]=str(cells[index])+"（北京时间）"
        writer.writerow([safe_cell(v) for v in cells])
    return ("\ufeff"+output.getvalue()).encode("utf-8")


def html_bytes(rows, title):
    esc=lambda v:html.escape(str(v),quote=True)
    body=[]
    for row in rows:
        tone="fail" if row[9]=="价格不一致" or "失败" in row[17] else "pending" if row[9] in ("待处理","尚未核验") else ""
        body.append('<tr class="'+tone+'">'+''.join('<td>'+esc(v)+'</td>' for v in row)+'</tr>')
    page='''<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>中文价格与操作审计</title>
<style>body{font:14px "Microsoft YaHei",system-ui;margin:24px;background:#f4f7fb;color:#182a45}h1{font-size:24px}p{line-height:1.7}input{padding:10px;width:340px;max-width:80%}.table{overflow:auto;max-height:78vh;margin-top:16px;background:white}table{border-collapse:collapse}td,th{border:1px solid #dce5ef;padding:10px;min-width:100px;max-width:340px;overflow-wrap:anywhere}th{position:sticky;top:0;background:#102a58;color:white;z-index:1}td:nth-child(2),td:nth-child(17){min-width:220px}tr.fail td:nth-child(10),tr.fail td:nth-child(18){background:#ffe4e4;color:#a62222}tr.pending td:nth-child(10){background:#fff1d6}tr:nth-child(even){background:#f8faff}</style>
<h1>'''+esc(title)+'''</h1><p>左侧为当时保存的价格对照，右侧为操作时间、按钮及中文含义。同一商品可能有多行，每行对应一条操作；整批操作会显示在适用商品旁。操作时间与核验时间分列，不能混为一次操作。旧版未记录的点击和修改过程不追补。</p>
<input id="search" placeholder="输入款号、批次或操作内容筛选"><span id="count"></span><div class="table"><table><thead><tr>'''+''.join('<th>'+esc(h)+'</th>' for h in HEADERS)+'''</tr></thead><tbody>'''+''.join(body)+'''</tbody></table></div>
<script>const input=document.getElementById('search'),rows=[...document.querySelectorAll('tbody tr')];function filter(){let n=0;for(const row of rows){row.hidden=!row.textContent.toLowerCase().includes(input.value.toLowerCase());if(!row.hidden)n++;}document.getElementById('count').textContent=' 显示 '+n+' 行';}input.addEventListener('input',filter);filter();</script></html>'''
    return page.encode("utf-8")
