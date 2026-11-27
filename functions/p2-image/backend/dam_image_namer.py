"""Prepare consistently named image copies for DAM upload.

The workbench can populate the manifest from an Excel product row and visual
matching; this module names each image from the fields that are actually known.
"""

from __future__ import annotations

import argparse
import csv
import re
import shutil
import sys
from collections import Counter
from pathlib import Path


IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png"}
PRODUCT_TYPES = {"PRODUCT", "MODEL", "DETAIL", "POSTER", "SIZECHART", "PACKAGING", "SWATCH", "CUTOUT"}
CAMPAIGN_TYPES = {"POSTER", "LOOK"}
IMAGE_TYPES = PRODUCT_TYPES | CAMPAIGN_TYPES | {"BG"}
TOKEN = re.compile(r"^[A-Z0-9\u4e00-\u9fff]+(?:-[A-Z0-9\u4e00-\u9fff]+)*$")
MISSING_NAME_VALUES = {"—", "–", "-", "/", "N/A", "NA", "NULL", "NONE"}
NAME_OPTIONAL_FIELDS = (
    ("category", "CAT"), ("subcategory", "SUB"), ("color", "CLR"),
    ("season", "SEA"), ("theme", "THM"), ("occasion", "OCC"),
    ("style", "STY"), ("material", "MAT"), ("audience", "AUD"),
    ("series", "SER"), ("year", "YR"), ("image_type", "TYP"),
    ("view", "VIEW"), ("detail_part", "PART"),
    ("composition", "COMP"), ("usage", "USE"),
    ("technology", "TECH"), ("tone", "TONE"),
)
MANIFEST_COLUMNS = [
    "source_path", "brand_code", "asset_family", "product_id", "list_price", "color",
    "campaign_id", "scene", "image_type", "view", "detail_part",
    "composition", "usage", "sequence",
    "category", "subcategory", "season", "theme", "occasion", "style",
    "material", "audience", "series", "year", "technology", "tone",
    "semantic_name", "semantic_description",
    "tags", "note",
]
PLAN_COLUMNS = MANIFEST_COLUMNS + [
    "proposed_filename", "embedding_text", "semantic_status", "status", "error",
]


def read_manifest(path: Path) -> list[dict[str, str]]:
    if path.suffix.lower() == ".xlsx":
        try:
            from openpyxl import load_workbook
        except ImportError as exc:
            raise ValueError("读取 .xlsx 需要安装 openpyxl；也可以另存为 CSV UTF-8") from exc
        workbook = load_workbook(path, read_only=True, data_only=True)
        try:
            sheet = workbook.active
            values = sheet.iter_rows(values_only=True)
            header = next(values, None)
            if not header:
                raise ValueError("Excel 清单为空")
            columns = [str(value).strip() if value is not None else "" for value in header]
            if "source_path" not in columns:
                raise ValueError("Excel 清单缺少 source_path 列")
            return [
                {column: "" if value is None else str(value).strip()
                 for column, value in zip(columns, record) if column}
                for record in values if any(value is not None and str(value).strip() for value in record)
            ]
        finally:
            workbook.close()
    if path.suffix.lower() != ".csv":
        raise ValueError("清单仅支持 .csv 或 .xlsx")
    with path.open("r", encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle)
        if not reader.fieldnames or "source_path" not in reader.fieldnames:
            raise ValueError("CSV 缺少 source_path 列")
        return list(reader)


def write_csv(path: Path, columns: list[str], rows: list[dict[str, str]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8-sig", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=columns, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(rows)


def scan(input_dir: Path, manifest: Path) -> None:
    if not input_dir.is_dir():
        raise ValueError(f"图片目录不存在：{input_dir}")
    if manifest.suffix.lower() != ".csv":
        raise ValueError("扫描清单必须保存为 .csv；填写后可另存为 .xlsx")
    if manifest.exists():
        raise ValueError(f"清单已存在，拒绝覆盖：{manifest}")
    rows = []
    for path in sorted(input_dir.rglob("*"), key=lambda p: str(p).casefold()):
        if path.is_file() and path.suffix.lower() in IMAGE_EXTENSIONS:
            row = dict.fromkeys(MANIFEST_COLUMNS, "")
            row["source_path"] = path.relative_to(input_dir).as_posix()
            row["sequence"] = "0001"
            rows.append(row)
    write_csv(manifest, MANIFEST_COLUMNS, rows)
    print(f"已生成清单：{manifest}（{len(rows)} 张图片）")
    print("请填写图片类型及所需字段，再运行 prepare。无法确认的内容请留空。")


def field(row: dict[str, str], name: str, required: bool = True) -> str:
    value = (row.get(name) or "").strip().upper()
    if not value and required:
        raise ValueError(f"缺少 {name}")
    if value and not TOKEN.fullmatch(value):
        raise ValueError(f"{name} 只能使用中文、英文大写字母、数字和中间连字符：{value}")
    return value


def optional_name_value(raw: str, name: str) -> str:
    """Turn a known short value into one filename segment without guessing it."""
    value = raw.strip().upper()
    if not value or value in MISSING_NAME_VALUES:
        return ""
    value = re.sub(r"[^A-Z0-9\u4e00-\u9fff]+", "-", value).strip("-")
    if not value or not TOKEN.fullmatch(value):
        raise ValueError(f"{name} 无法转换为安全文件名代码，请核对原值")
    return value


def make_name(row: dict[str, str], extension: str) -> str:
    brand = field(row, "brand_code")
    family = field(row, "asset_family")
    kind = field(row, "image_type", required=False)
    if kind and kind not in IMAGE_TYPES:
        raise ValueError(f"不支持的 image_type：{kind}")

    sequence = (row.get("sequence") or "").strip()
    if not sequence.isascii() or not sequence.isdigit() or not 1 <= int(sequence) <= 9999:
        raise ValueError("sequence 必须是 1–9999 的数字")

    if family == "PRD":
        if kind and kind not in PRODUCT_TYPES:
            raise ValueError("PRD 只允许产品、模特、细节等商品图片类型")
        product = field(row, "product_id")
        object_id = product
    elif family == "CMP":
        if kind and kind not in CAMPAIGN_TYPES:
            raise ValueError("CMP 只允许 POSTER 或 LOOK")
        object_id = field(row, "campaign_id")
    elif family == "BG":
        if kind and kind != "BG":
            raise ValueError("BG 素材的 image_type 只能是 BG")
        object_id = field(row, "scene")
    else:
        raise ValueError(f"不支持的 asset_family：{family}")

    parts = [brand, family, "V2", object_id]
    for column, label in NAME_OPTIONAL_FIELDS:
        value = optional_name_value(row.get(column) or "", column)
        if value:
            parts.append(f"{label}-{value}")
    name = "_".join(parts + [f"{int(sequence):04d}"]) + extension.lower()
    if len(name.encode("utf-8")) > 255:
        raise ValueError("文件名超过 255 字节；请缩短过长的字段代码，完整描述仍保存在图片清单")
    return name


def make_embedding_text(row: dict[str, str]) -> tuple[str, str]:
    """Keep natural-language retrieval text separate from the short filename."""
    name = (row.get("semantic_name") or "").strip()
    description = (row.get("semantic_description") or "").strip()
    tags = (row.get("tags") or "").strip()
    parts = [part for part in (name, description, tags) if part]
    return "。".join(parts), ("已填写" if name and description else "待补充")


def source_file(input_dir: Path, raw: str) -> Path:
    relative = Path(raw.replace("\\", "/"))
    if relative.is_absolute() or not relative.parts or ".." in relative.parts:
        raise ValueError("source_path 必须是图片目录下的相对路径")
    source = (input_dir / relative).resolve()
    if not source.is_relative_to(input_dir.resolve()):
        raise ValueError("source_path 超出图片目录")
    if not source.is_file() or source.suffix.lower() not in IMAGE_EXTENSIONS:
        raise ValueError("源图片不存在或格式不支持")
    return source


def prepare(input_dir: Path, manifest: Path, output_dir: Path, plan: Path, copy: bool,
            progress=None) -> None:
    if not input_dir.is_dir():
        raise ValueError(f"图片目录不存在：{input_dir}")
    if not manifest.is_file():
        raise ValueError(f"清单不存在：{manifest}")
    if plan.suffix.lower() != ".csv":
        raise ValueError("命名预览表必须保存为 .csv")
    if copy and output_dir.resolve().is_relative_to(input_dir.resolve()):
        raise ValueError("待上传目录必须在原图目录之外，避免重复扫描")
    if plan.resolve() == manifest.resolve():
        raise ValueError("预览表不能覆盖填写好的清单")

    rows = read_manifest(manifest)
    results = []
    for row in rows:
        result = {column: (row.get(column) or "") for column in MANIFEST_COLUMNS}
        embedding_text, semantic_status = make_embedding_text(result)
        result.update(proposed_filename="", embedding_text=embedding_text,
                      semantic_status=semantic_status, status="待确认", error="")
        try:
            source = source_file(input_dir, result["source_path"])
            result["proposed_filename"] = make_name(result, source.suffix)
            result["status"] = "可处理"
        except ValueError as exc:
            result["error"] = str(exc)
        results.append(result)

    counts = Counter(row["proposed_filename"].casefold() for row in results if row["proposed_filename"])
    for row in results:
        if row["proposed_filename"] and counts[row["proposed_filename"].casefold()] > 1:
            row["status"] = "待确认"
            row["error"] = "新文件名重复；请调整 sequence 或核对商品信息"

    write_csv(plan, PLAN_COLUMNS, results)
    ready = sum(row["status"] == "可处理" for row in results)
    print(f"命名预览：{plan}；可处理 {ready} 张，待确认 {len(results) - ready} 张")
    if not copy:
        print("预览模式：未复制或修改图片。")
        return
    if ready != len(results) or not results:
        raise ValueError("仍有待确认图片或清单为空；本次未复制任何图片")
    if output_dir.exists() and any(output_dir.iterdir()):
        raise ValueError(f"待上传目录非空，拒绝覆盖：{output_dir}")
    output_dir.mkdir(parents=True, exist_ok=True)
    for index, row in enumerate(results, start=1):
        source = source_file(input_dir, row["source_path"])
        shutil.copy2(source, output_dir / row["proposed_filename"])
        if progress is not None:
            progress(index, len(results))
    print(f"已复制并命名 {len(results)} 张图片到：{output_dir}；原图未修改。")


def main() -> None:
    parser = argparse.ArgumentParser(description="为 DAM 上传准备规范命名的图片副本")
    subparsers = parser.add_subparsers(dest="command", required=True)
    scan_parser = subparsers.add_parser("scan", help="扫描原图并生成待填写 CSV")
    scan_parser.add_argument("--input", type=Path, required=True)
    scan_parser.add_argument("--manifest", type=Path, required=True)
    prepare_parser = subparsers.add_parser("prepare", help="生成命名预览；可选复制图片")
    prepare_parser.add_argument("--input", type=Path, required=True)
    prepare_parser.add_argument("--manifest", type=Path, required=True)
    prepare_parser.add_argument("--output", type=Path, required=True)
    prepare_parser.add_argument("--plan", type=Path, required=True)
    prepare_parser.add_argument("--copy", action="store_true", help="核对无误后复制命名图片")
    args = parser.parse_args()
    try:
        if args.command == "scan":
            scan(args.input, args.manifest)
        else:
            prepare(args.input, args.manifest, args.output, args.plan, args.copy)
    except (OSError, ValueError, csv.Error) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        raise SystemExit(1) from exc


if __name__ == "__main__":
    main()
