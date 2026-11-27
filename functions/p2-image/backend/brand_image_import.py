"""Build a V2 naming manifest from a brand's product/image table.

This is an opt-in preparation tool. It does not change the existing workbench,
upload images, call a vision model, or write to a database.
"""

from __future__ import annotations

import argparse
import csv
import json
import sys
from collections import Counter, defaultdict
from pathlib import Path
from urllib.parse import unquote, urlsplit

from dam_image_namer import MANIFEST_COLUMNS, IMAGE_EXTENSIONS, make_name, write_csv


AUDIT_COLUMNS = ["row", "sku", "image_url", "source_path", "proposed_filename", "status", "detail"]
PRODUCT_FIELDS = (
    "category", "subcategory", "color", "season", "theme", "occasion",
    "style", "material", "audience", "series", "year", "technology",
    "list_price", "semantic_description", "tags",
)
MATCH_MODES = {"url_basename", "source_column", "download_map", "sku_filename"}


def _text(value: object) -> str:
    if value is None:
        return ""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value).strip()


def load_profile(path: Path) -> dict[str, object]:
    with path.open("r", encoding="utf-8") as handle:
        profile = json.load(handle)
    if not isinstance(profile, dict):
        raise ValueError("品牌配置必须是 JSON 对象")
    columns = profile.get("columns")
    if not isinstance(columns, dict):
        raise ValueError("品牌配置缺少 columns")
    for key in ("sku", "name"):
        if not isinstance(columns.get(key), str) or not columns[key].strip():
            raise ValueError(f"品牌配置缺少 columns.{key}")
    mode = profile.get("match_mode")
    if mode not in MATCH_MODES:
        raise ValueError("match_mode 必须是 url_basename、source_column、download_map 或 sku_filename")
    image_columns = columns.get("image_urls", [])
    if isinstance(image_columns, str):
        image_columns = [image_columns]
    if not isinstance(image_columns, list) or (mode not in {"source_column", "sku_filename"} and not image_columns) or not all(
            isinstance(name, str) and name.strip() for name in image_columns):
        raise ValueError("columns.image_urls 必须列出图片网址列；source_column 和 sku_filename 模式可留空")
    columns["image_urls"] = image_columns
    if mode == "source_column" and not columns.get("source_path"):
        raise ValueError("source_column 模式需要 columns.source_path")
    if not isinstance(profile.get("brand_code"), str) or not profile["brand_code"].strip():
        raise ValueError("品牌配置缺少 brand_code")
    delimiter = profile.get("url_separator", "")
    if not isinstance(delimiter, str):
        raise ValueError("url_separator 必须是字符串")
    return profile


def product_rows(path: Path, sheet_name: str = ""):
    if path.suffix.lower() == ".csv":
        with path.open("r", encoding="utf-8-sig", newline="") as handle:
            reader = csv.DictReader(handle)
            if not reader.fieldnames:
                raise ValueError("商品 CSV 缺少表头")
            yield [str(name).strip() for name in reader.fieldnames], (
                (line, {str(key).strip(): _text(value) for key, value in row.items() if key})
                for line, row in enumerate(reader, start=2)
            )
        return
    if path.suffix.lower() != ".xlsx":
        raise ValueError("商品表只支持 .csv 或 .xlsx")
    from openpyxl import load_workbook

    workbook = load_workbook(path, read_only=True, data_only=True)
    try:
        if sheet_name and sheet_name not in workbook.sheetnames:
            raise ValueError(f"商品表中不存在工作表：{sheet_name}")
        sheet = workbook[sheet_name] if sheet_name else workbook.active
        values = sheet.iter_rows(values_only=True)
        headers = [_text(value) for value in next(values, ())]
        if not any(headers):
            raise ValueError("商品 Excel 缺少表头")
        yield headers, (
            (line, {key: _text(value) for key, value in zip(headers, cells) if key})
            for line, cells in enumerate(values, start=2)
        )
    finally:
        workbook.close()


def _image_files(image_root: Path) -> tuple[dict[str, Path], dict[str, list[Path]], dict[str, list[Path]]]:
    by_relative: dict[str, Path] = {}
    by_basename: dict[str, list[Path]] = defaultdict(list)
    by_stem: dict[str, list[Path]] = defaultdict(list)
    for path in image_root.rglob("*"):
        if not path.is_file() or path.suffix.lower() not in IMAGE_EXTENSIONS:
            continue
        relative = path.relative_to(image_root)
        key = relative.as_posix().casefold()
        if key in by_relative:
            raise ValueError(f"图片相对路径仅大小写不同：{relative}")
        by_relative[key] = relative
        by_basename[path.name.casefold()].append(relative)
        by_stem[path.stem.casefold()].append(relative)
    if not by_relative:
        raise ValueError("图片目录中没有 JPG/JPEG/PNG 文件")
    return by_relative, by_basename, by_stem


def _safe_relative(value: str) -> str:
    path = Path(value.replace("\\", "/"))
    if path.is_absolute() or ".." in path.parts or not path.parts:
        raise ValueError("图片路径必须位于指定图片目录内")
    return path.as_posix()


def _load_download_map(path: Path) -> dict[str, str]:
    mapping: dict[str, str] = {}
    with path.open("r", encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle)
        if not reader.fieldnames or not {"image_url", "source_path"}.issubset(reader.fieldnames):
            raise ValueError("下载对照表需要 image_url,source_path 两列")
        for line, row in enumerate(reader, start=2):
            url, source = _text(row.get("image_url")), _text(row.get("source_path"))
            if not url or not source:
                raise ValueError(f"下载对照表第 {line} 行缺少网址或路径")
            source = _safe_relative(source)
            if url in mapping and mapping[url].casefold() != source.casefold():
                raise ValueError(f"同一网址对应多个本地路径：{url}")
            mapping[url] = source
    return mapping


def _urls(row: dict[str, str], columns: dict[str, object], separator: str) -> list[str]:
    if not columns["image_urls"]:
        return [row.get(columns["source_path"], "")]
    result: list[str] = []
    for name in columns["image_urls"]:
        raw = row.get(name, "")
        result.extend(part.strip() for part in (raw.split(separator) if separator else [raw])
                      if part.strip())
    return result


def build_manifest(profile: dict[str, object], products: Path, image_root: Path,
                   download_map: Path | None = None) -> tuple[list[dict[str, str]], list[dict[str, str]]]:
    if not products.is_file() or not image_root.is_dir():
        raise ValueError("商品表或图片目录不存在")
    mode = str(profile["match_mode"])
    if mode == "download_map" and (download_map is None or not download_map.is_file()):
        raise ValueError("download_map 模式需要 --download-map CSV")
    mapping = _load_download_map(download_map) if download_map else {}
    by_relative, by_basename, by_stem = _image_files(image_root)
    columns = profile["columns"]
    needed = [columns["sku"], columns["name"], *columns["image_urls"]]
    if mode == "source_column":
        needed.append(columns["source_path"])
    needed += [value for key, value in columns.items()
               if key in PRODUCT_FIELDS and isinstance(value, str) and value]
    manifest: list[dict[str, str]] = []
    audit: list[dict[str, str]] = []
    sequence: Counter[str] = Counter()
    used_files: set[str] = set()
    for headers, rows in product_rows(products, str(profile.get("sheet_name") or "")):
        missing = sorted(set(needed) - set(headers))
        if missing:
            raise ValueError("商品表缺少配置的列：" + "、".join(missing))
        for line, product in rows:
            if not any(product.values()):
                continue
            sku = product.get(columns["sku"], "")
            name = product.get(columns["name"], "")
            urls = ([""] if mode == "sku_filename" and not columns["image_urls"] else
                    list(dict.fromkeys(_urls(product, columns, str(profile.get("url_separator", ""))))))
            if not urls:
                audit.append({"row": str(line), "sku": sku, "image_url": "", "source_path": "",
                              "proposed_filename": "", "status": "待核对", "detail": "没有图片网址"})
                continue
            for url in urls:
                item = {"row": str(line), "sku": sku, "image_url": url, "source_path": "",
                        "proposed_filename": "", "status": "待核对", "detail": ""}
                audit.append(item)
                if not sku or not name:
                    item["detail"] = "缺少货号或商品名称"
                    continue
                try:
                    if mode == "source_column":
                        if len(urls) != 1:
                            raise ValueError("一行有多个图片网址，单个本地路径无法逐一对应")
                        source = product.get(columns["source_path"], "")
                        if not source:
                            raise ValueError("本地图片路径为空")
                    elif mode == "download_map":
                        source = mapping.get(url, "")
                        if not source:
                            raise ValueError("下载对照表中没有该网址")
                    elif mode == "sku_filename":
                        if len(urls) != 1:
                            raise ValueError("同一商品行有多个图片网址，不能只凭一个货号确定对应图片")
                        candidates = by_stem.get(sku.casefold(), [])
                        if len(candidates) != 1:
                            raise ValueError(f"货号对应到 {len(candidates)} 个本地图片文件；请核对完整货号与图片文件名")
                        source = candidates[0].as_posix()
                    else:
                        basename = unquote(urlsplit(url).path.rsplit("/", 1)[-1])
                        if not basename or Path(basename).suffix.lower() not in IMAGE_EXTENSIONS:
                            raise ValueError("网址没有可对应的图片文件名")
                        candidates = by_basename.get(basename.casefold(), [])
                        if len(candidates) != 1:
                            raise ValueError(f"网址文件名匹配到 {len(candidates)} 个本地文件")
                        source = candidates[0].as_posix()
                    source = _safe_relative(str(source))
                    relative = by_relative.get(source.casefold())
                    if relative is None and "/" not in source:
                        candidates = by_basename.get(source.casefold(), [])
                        if len(candidates) == 1:
                            relative = candidates[0]
                    if relative is None:
                        raise ValueError("本地图片不存在或同名文件不唯一")
                    item["source_path"] = relative.as_posix()
                    used_files.add(relative.as_posix().casefold())
                    entry = dict.fromkeys(MANIFEST_COLUMNS, "")
                    entry.update(source_path=relative.as_posix(),
                                 brand_code=str(profile["brand_code"]).strip(),
                                 asset_family="PRD", product_id=sku,
                                 semantic_name=name)
                    for field in PRODUCT_FIELDS:
                        column = columns.get(field)
                        if isinstance(column, str) and column:
                            entry[field] = product.get(column, "")
                    sequence[sku] += 1
                    entry["sequence"] = str(sequence[sku])
                    filename = make_name(entry, relative.suffix)
                    item.update(proposed_filename=filename, status="可处理", detail="")
                    manifest.append(entry)
                except ValueError as exc:
                    item["detail"] = str(exc)
    if mode == "url_basename":
        urls_by_file: dict[str, set[str]] = defaultdict(set)
        for row in audit:
            if row["status"] == "可处理":
                urls_by_file[row["source_path"].casefold()].add(row["image_url"])
        ambiguous_files = {path for path, urls in urls_by_file.items() if len(urls) > 1}
        if ambiguous_files:
            rejected_names = set()
            for row in audit:
                if row["source_path"].casefold() in ambiguous_files:
                    row.update(status="待核对", detail="不同网址对应同名文件；请使用下载对照表核实")
                    rejected_names.add(row["proposed_filename"].casefold())
            manifest = [row for row in manifest
                        if make_name(row, Path(row["source_path"]).suffix).casefold()
                        not in rejected_names]
    for key, path in by_relative.items():
        if key not in used_files:
            audit.append({"row": "", "sku": "", "image_url": "", "source_path": path.as_posix(),
                          "proposed_filename": "", "status": "待核对", "detail": "本地图片未被商品表关联"})
    counts = Counter(make_name(row, Path(row["source_path"]).suffix).casefold()
                     for row in manifest)
    for row in audit:
        if row["proposed_filename"] and counts[row["proposed_filename"].casefold()] > 1:
            row.update(status="待核对", detail="技术文件名重复")
    return manifest, audit


def main() -> int:
    parser = argparse.ArgumentParser(description="按品牌配置精确关联商品表与本地图片，生成 V2 命名清单")
    parser.add_argument("--profile", type=Path, required=True, help="品牌 JSON 配置")
    parser.add_argument("--products", type=Path, required=True, help="商品 CSV/XLSX")
    parser.add_argument("--images", type=Path, required=True, help="本地原图目录")
    parser.add_argument("--manifest", type=Path, required=True, help="输出的命名清单 CSV")
    parser.add_argument("--audit", type=Path, help="核对报告 CSV；默认与清单同目录")
    parser.add_argument("--download-map", type=Path, help="网址与本地相对路径对照 CSV")
    args = parser.parse_args()
    audit_path = args.audit or args.manifest.with_name(args.manifest.stem + "_audit.csv")
    try:
        if args.manifest.suffix.lower() != ".csv" or audit_path.suffix.lower() != ".csv":
            raise ValueError("清单和核对报告必须是 CSV")
        if args.manifest.resolve() == audit_path.resolve():
            raise ValueError("清单与核对报告不能是同一个文件")
        for path in (args.manifest, audit_path):
            if path.exists():
                raise ValueError(f"输出已存在，拒绝覆盖：{path}")
        profile = load_profile(args.profile)
        manifest, audit = build_manifest(profile, args.products, args.images, args.download_map)
        write_csv(audit_path, AUDIT_COLUMNS, audit)
        issues = sum(row["status"] != "可处理" for row in audit)
        if issues or not manifest:
            print(f"核对报告：{audit_path}；可处理 {len(manifest)} 条，待核对 {issues} 条。"
                  "未生成命名清单，也未修改图片。")
            return 2
        write_csv(args.manifest, MANIFEST_COLUMNS, manifest)
        print(f"命名清单：{args.manifest}；{len(manifest)} 条关联；核对报告：{audit_path}")
        return 0
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(f"导入失败：{exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

