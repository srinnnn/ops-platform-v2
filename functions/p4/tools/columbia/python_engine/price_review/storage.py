"""Local task snapshots, append-only event log and Excel-compatible safe CSV reports."""
from __future__ import annotations

import csv
import hashlib
import json
import os
import shutil
import tempfile
import uuid
from dataclasses import asdict
from datetime import datetime
from pathlib import Path

from . import RULE_VERSION, VERSION
from .engine import BRAND_SHEET, PLATFORM_SHEET, review_files


def now():
    return datetime.now().astimezone().isoformat(timespec="seconds")


def default_root():
    return Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "BrandPriceReview" / "tasks"


def digest(path):
    result = hashlib.sha256()
    with open(path, "rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            result.update(block)
    return result.hexdigest()


def safe_csv(value):
    value = "" if value is None else str(value)
    # Untrusted product names, identifiers, and errors must not become Excel formulas.
    if value.lstrip().startswith(("=", "+", "-", "@")) or value.startswith(("\t", "\r", "\n")):
        return "'" + value
    return value


def write_csv(path, headers, rows):
    with open(path, "w", encoding="utf-8-sig", newline="") as output:
        writer = csv.writer(output)
        writer.writerow(headers)
        for row in rows:
            writer.writerow([safe_csv(value) for value in row])


def write_json(path, data):
    path = Path(path)
    temporary = path.with_suffix(path.suffix + ".tmp")
    with open(temporary, "w", encoding="utf-8") as output:
        json.dump(data, output, ensure_ascii=False, indent=2)
        output.flush()
        os.fsync(output.fileno())
    os.replace(temporary, path)


class Task:
    def __init__(self, root=None, callback=None):
        task_id = datetime.now().strftime("%Y%m%d_%H%M%S_%f") + "_" + uuid.uuid4().hex[:8]
        self.path = Path(root or default_root()) / task_id
        self.path.mkdir(parents=True, exist_ok=False)
        self.callback = callback
        self.manifest = {"task_id": task_id, "started_at": now(), "state": "运行中",
                         "software_version": VERSION, "rule_version": RULE_VERSION,
                         "inputs": [], "all_sizes_confirmed": False}
        self.save()
        self.event("任务创建", {"task_id": task_id})

    def save(self):
        write_json(self.path / "任务信息.json", self.manifest)

    def event(self, event, detail):
        entry = {"time": now(), "event": event, "detail": detail}
        with open(self.path / "复核日志.jsonl", "a", encoding="utf-8") as log:
            log.write(json.dumps(entry, ensure_ascii=False) + "\n")
            log.flush()
            os.fsync(log.fileno())
        if self.callback:
            self.callback(entry)

    def snapshot(self, source, role):
        source = Path(source).resolve(strict=True)
        if source.suffix.lower() != ".xlsx":
            raise ValueError(f"{role}仅支持 .xlsx 文件")
        before = source.stat()
        before_hash = digest(source)
        destination = self.path / (role + "_原始快照.xlsx")
        shutil.copyfile(source, destination)
        after = source.stat()
        if before.st_size != after.st_size or before.st_mtime_ns != after.st_mtime_ns or digest(destination) != before_hash or digest(source) != before_hash:
            raise ValueError(f"{role}文件在读取时发生变化，请停止编辑并重新导出后复核")
        item = {"role": role, "source": str(source), "filename": source.name,
                "sha256": before_hash, "size": before.st_size, "snapshot": destination.name}
        self.manifest["inputs"].append(item)
        self.save()
        self.event("原始文件快照", item)
        return destination

    def run(self, platform, brand, confirmed):
        try:
            self.manifest["all_sizes_confirmed"] = bool(confirmed)
            self.save()
            if not confirmed:
                raise ValueError("请先确认品牌 SAP# 活动价适用于该款色所有尺码")
            platform = self.snapshot(platform, "平台")
            brand = self.snapshot(brand, "品牌")
            if self.manifest["inputs"][0]["sha256"] == self.manifest["inputs"][1]["sha256"]:
                raise ValueError("两份输入文件内容相同，请分别选择平台导出表和品牌基准表")
            self.event("开始结构及规则检查", {"platform_sheet": PLATFORM_SHEET, "brand_sheet": BRAND_SHEET})
            result = review_files(platform, brand, True)
            for record in result.records:
                self.event("逐条复核", asdict(record))
            for issue in result.issues:
                self.event("异常与差异", asdict(issue))
            self.write_reports(result)
            self.manifest.update({"state": result.summary["status"], "finished_at": now(), "summary": result.summary})
            self.save()
            self.event("任务完成", result.summary)
            return result
        except Exception as exc:
            self.manifest.update({"state": "执行失败，未完成复核", "finished_at": now(), "error": str(exc)})
            self.save()
            self.event("任务失败", {"type": type(exc).__name__, "message": str(exc)})
            raise

    def write_reports(self, result):
        write_json(self.path / "完整结果.json", result.to_dict())
        write_csv(self.path / "逐条价格复核.csv",
                  ["平台原始行", "SKUID", "商品名称", "款号", "规格值", "色号", "SAP#", "平台活动价原文",
                   "平台活动价", "品牌原始行", "品牌活动价原文", "品牌活动价", "差额(平台减品牌)", "结果", "原因"],
                  [list(asdict(record).values()) for record in result.records])
        write_csv(self.path / "异常与差异.csv", ["级别", "类型", "来源工作表", "原始行", "SAP#", "说明", "平台定位行"],
                  [list(asdict(issue).values()) for issue in result.issues])
        instructions = (
            f"品牌价格复核 {VERSION}\n规则版本：{RULE_VERSION}\n\n"
            "仅支持：平台 Sheet0 的活动价，与品牌 1017-1018社群选品 的活动价。\n"
            "匹配：平台7位商品编码 + 规格开头三位色号 = 品牌10位SAP#；色号保留前导零。\n"
            "品牌同款色活动价适用所有尺码，必须由使用者确认。每个尺码逐条比较。\n"
            "价格按整数分精确比较，无容差、无隐式四舍五入；允许零价。\n"
            "公式、错误单元格、负金额、超过两位小数、重复键和缺失数据均不自动通过。\n"
            "价格差额=平台-品牌。CSV 为 UTF-8 BOM，可用 Excel 打开。\n"
            "CSV中可能触发公式的文本以单引号转义；精确原值以完整结果.json及原始快照为准。\n"
            "仅核对平台导出记录；品牌表中不属于该范围的记录不核对、不警示、不影响结果。\n"
            "平台记录存在缺失匹配、重复或无效价格时仍为待确认，不能判为导出范围内全部一致。\n"
            "未执行/失败的任务没有有效通过结论；中断任务以任务信息.json状态为准。\n"
            "任务保存原始快照和SHA256，源文件不修改。日志不自动上传。\n"
        )
        (self.path / "报告说明.txt").write_text(instructions, encoding="utf-8-sig")

def list_tasks(root=None):
    result = []
    root = Path(root or default_root())
    if root.exists():
        for file in root.glob("*/任务信息.json"):
            try:
                manifest = json.loads(file.read_text(encoding="utf-8"))
                if manifest.get("state") == "运行中":
                    manifest = dict(manifest, state="未完成（运行中或此前中断）")
                result.append((file.parent, manifest))
            except (OSError, ValueError):
                result.append((file.parent, {"task_id": file.parent.name, "state": "日志损坏，需排查"}))
    return sorted(result, key=lambda item: item[0].name, reverse=True)
