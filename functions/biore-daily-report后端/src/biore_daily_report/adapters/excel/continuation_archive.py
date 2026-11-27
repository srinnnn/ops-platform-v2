"""Portable continuation data stored inside the cumulative XLSX, without local paths."""

from __future__ import annotations

import base64
import copy
import hashlib
import io
import json
import re
from pathlib import Path
from typing import Any
from zipfile import ZIP_DEFLATED, ZipFile

from openpyxl import load_workbook
from openpyxl.workbook import Workbook

ARCHIVE_SHEET = "_biore_continuation"
ARCHIVE_FORMAT = "biore-continuation-v2"
MAX_ARCHIVE_BYTES = 256 * 1024 * 1024


def attach_continuation(workbook: Workbook, state: dict[str, Any]) -> None:
    """Keep frozen daily workbooks, monthly templates, sources and the checked ledger."""
    payload = copy.deepcopy(
        {
            k: state[k]
            for k in (
                "shop_id",
                "days",
                "months",
                "headers",
                "number_formats",
                "catalog",
                "catalog_history",
                "catalog_pending_impact",
            )
            if k in state
        }
    )
    files: dict[str, bytes] = {}

    def store(path: str, expected: str | None = None) -> str:
        raw = Path(path).read_bytes()
        digest = hashlib.sha256(raw).hexdigest()
        if expected and digest != expected:
            raise ValueError("总表续算数据的归档文件哈希变化")
        files[digest] = raw
        return digest

    catalog_sources: dict[str, str] = {}
    for catalog in [payload.get("catalog"), *payload.get("catalog_history", [])]:
        if catalog and catalog.get("source"):
            version = catalog["version"]
            if version not in catalog_sources:
                catalog_sources[version] = store(catalog["source"], catalog["sha256"])
            catalog["source"] = catalog_sources[version]
    for month in payload["months"].values():
        month["path"] = store(month["path"], month["sha256"])
        if month.get("opening_template"):
            month["opening_template"] = store(
                month["opening_template"], month["opening_template_sha256"]
            )
    for record in payload["days"].values():
        record["source"] = store(record["source"], record["source_sha256"])
        if record.get("run_manifest"):
            record["run_manifest"] = store(record["run_manifest"])
        inputs = record.get("inputs")
        if not inputs:
            continue
        directory = Path(inputs["directory"])
        reports, extras = {}, {}
        for path, digest in inputs["hashes"].items():
            if Path(path).parent == directory:
                reports[Path(path).name] = store(path, digest)
            elif path != inputs["page"]:
                extras[Path(path).name] = store(path, digest)
        record["inputs"] = {
            "reports": reports,
            "extras": extras,
            "page": store(inputs["page"], inputs["hashes"].get(inputs["page"])),
            "page_suffix": Path(inputs["page"]).suffix,
        }
    data = io.BytesIO()
    with ZipFile(data, "w", ZIP_DEFLATED) as archive:
        archive.writestr("ledger.json", json.dumps(payload, ensure_ascii=False, allow_nan=False))
        for digest, raw in files.items():
            archive.writestr(digest, raw)
    encoded = base64.b64encode(data.getvalue()).decode("ascii")
    sheet = workbook.create_sheet(ARCHIVE_SHEET)
    sheet.sheet_state = "veryHidden"
    sheet.append([ARCHIVE_FORMAT, hashlib.sha256(data.getvalue()).hexdigest()])
    for offset in range(0, len(encoded), 30000):
        sheet.append([encoded[offset : offset + 30000]])


def read_continuation(path: Path, shop_id: str) -> dict[str, Any] | None:
    """Validate the whole archive before it can become an import preview."""
    workbook = load_workbook(path, read_only=True, data_only=True)
    try:
        if ARCHIVE_SHEET not in workbook:
            return None
        sheet = workbook[ARCHIVE_SHEET]
        if sheet["A1"].value not in {ARCHIVE_FORMAT, "biore-continuation-v1"}:
            raise ValueError("总表续算格式不支持")
        chunks = [row[0] for row in sheet.iter_rows(min_row=2, max_col=1, values_only=True)]
        if not all(isinstance(chunk, str) for chunk in chunks):
            raise ValueError("总表续算数据不完整")
        raw = base64.b64decode("".join(str(chunk) for chunk in chunks), validate=True)
        if hashlib.sha256(raw).hexdigest() != sheet["B1"].value:
            raise ValueError("总表续算数据校验失败")
        with ZipFile(io.BytesIO(raw)) as archive:
            if sum(info.file_size for info in archive.infolist()) > MAX_ARCHIVE_BYTES:
                raise ValueError("总表续算归档超出容量限制")
            payload = json.loads(archive.read("ledger.json"))
            if payload.get("shop_id") != shop_id:
                raise ValueError("总表属于其他店铺，禁止混入")
            files = {}
            for info in archive.infolist():
                if info.filename == "ledger.json":
                    continue
                if not re.fullmatch(r"[0-9a-f]{64}", info.filename):
                    raise ValueError("总表归档文件标识无效")
                content = archive.read(info)
                if hashlib.sha256(content).hexdigest() != info.filename:
                    raise ValueError("总表归档文件哈希不一致")
                files[info.filename] = content
            payload["files"] = files
            for name, labels in payload["headers"].items():
                if name not in workbook:
                    raise ValueError("总表缺少累计数据页")
                seen = set()
                for row in workbook[name].iter_rows(min_row=2, values_only=True):
                    day = str(row[0])[:10]
                    if day in seen or day not in payload["days"]:
                        raise ValueError("总表日期记录不一致")
                    seen.add(day)
                    expected = payload["days"][day]["snapshot"][name][: len(labels)]
                    expected += [None] * (len(labels) - len(expected))
                    if list(row[4 : 4 + len(labels)]) != expected:
                        raise ValueError("总表数据已被修改，请通过已核对月报更正后重新生成总表")
                if seen != payload["days"].keys():
                    raise ValueError("总表缺少日期记录")
            return dict(payload)
    finally:
        workbook.close()


def restore_continuation(payload: dict[str, Any], directory: Path) -> dict[str, Any]:
    """Materialize only known data files; uploaded paths never select filesystem targets."""
    state = copy.deepcopy({k: v for k, v in payload.items() if k != "files"})
    files = payload["files"]

    def save(digest: str, target: Path) -> str:
        if digest not in files:
            raise ValueError("总表缺少续算文件")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(files[digest])
        return str(target.resolve())

    def filename(name: str) -> str:
        if not name or Path(name).name != name or "/" in name or "\\" in name:
            raise ValueError("总表来源文件名无效")
        return name

    catalog_sources: dict[str, str] = {}
    for catalog in [state.get("catalog"), *state.get("catalog_history", [])]:
        if catalog and catalog.get("source"):
            version = catalog.get("version", "")
            if not re.fullmatch(r"[a-f0-9]{32}", version):
                raise ValueError("商品版本标识无效")
            if version not in catalog_sources:
                catalog_sources[version] = save(
                    catalog["source"], directory / "catalogs" / (version + ".xlsx")
                )
            catalog["source"] = catalog_sources[version]
    for month, record in state["months"].items():
        if not re.fullmatch(r"\d{4}-\d{2}", month):
            raise ValueError("总表月份无效")
        record["path"] = save(record["path"], directory / "months" / f"{month}.xlsx")
        if record.get("opening_template"):
            record["opening_template"] = save(
                record["opening_template"], directory / "months" / f"{month}-opening.xlsx"
            )
        record.pop("version", None)
    for day, record in state["days"].items():
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day) or day[:7] not in state["months"]:
            raise ValueError("总表日期无效")
        root = directory / "days" / day
        record["source"] = save(record["source"], root / "report.xlsx")
        record.pop("job_id", None)
        if record.get("run_manifest"):
            record["run_manifest"] = save(record["run_manifest"], root / "manifest.json")
        inputs = record.get("inputs")
        if not inputs:
            continue
        hashes = {}
        for group, folder in (("reports", root / "inputs"), ("extras", root)):
            for name, digest in inputs[group].items():
                hashes[save(digest, folder / filename(name))] = digest
        suffix = inputs["page_suffix"]
        if suffix not in {".json", ".xlsx"}:
            raise ValueError("总表页面输入格式无效")
        page = save(inputs["page"], root / ("pages" + suffix))
        hashes[page] = inputs["page"]
        record["inputs"] = {
            "directory": str((root / "inputs").resolve()),
            "page": page,
            "hashes": hashes,
        }
    return state
