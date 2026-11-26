# -*- coding: utf-8 -*-
"""一键补全向量库元数据并重建图上文字全文索引（标准流程脚本）。

什么时候用：
  每次「建立图片向量库」之后运行一次，把商品表字段和 DeepSeek 识别字段
  合并进向量库 metadata，并重建 OCR 全文索引。
  不重算图片向量、不动已回填的 DAM ID。

用法（默认处理当前激活的向量库，自动定位商品表与识别缓存）：
  D:\\python\\python.exe scripts\\enrich_vector_metadata.py
可选参数：
  --db <向量库.sqlite>   指定向量库（默认读 active_vector_db.txt）
  --products <.xlsx>     指定商品表（默认取最近 uploads 里的 products.xlsx）
  --imports-dir <dir>    品牌接入目录（默认 image_naming_ui/data/brand_imports）
"""
from __future__ import annotations

import argparse
import json
import re
import sqlite3
from collections import Counter
from pathlib import Path

# ---- 固定路径 ----
PROJECT_ROOT = Path(r"D:\dam")
DATA_DIR = PROJECT_ROOT / "image_naming_ui" / "data"
VECTOR_DIR = DATA_DIR / "vector_indexes"
UPLOADS_DIR = DATA_DIR / "uploads"
IMPORTS_DIR = DATA_DIR / "brand_imports"
ACTIVE_DB_FILE = DATA_DIR / "active_vector_db.txt"

# ---- 中文 -> 代码映射 ----
SEASON = {"春": "SPRING", "春季": "SPRING", "夏": "SUMMER", "夏季": "SUMMER",
          "秋": "AUTUMN", "秋季": "AUTUMN", "冬": "WINTER", "冬季": "WINTER"}
COLOR = {"黑": "BLACK", "白": "WHITE", "灰": "GREY", "红": "RED", "橙": "ORANGE",
         "黄": "YELLOW", "绿": "GREEN", "蓝": "BLUE", "紫": "PURPLE", "粉": "PINK",
         "棕": "BROWN", "米": "OFFWHITE", "青": "CYAN", "银": "SILVER",
         "金": "GOLD", "荧光": "FLUORESCENT"}


def map_color(word: str) -> str | None:
    text = str(word).strip()
    for key, value in COLOR.items():
        if key in text:
            return value
    return None


def resolve_db(value: str | None) -> Path:
    if value:
        path = Path(value)
        if not path.is_file():
            raise FileNotFoundError(path)
        return path
    name = ACTIVE_DB_FILE.read_text(encoding="utf-8").strip()
    path = VECTOR_DIR / name
    if not path.is_file():
        raise FileNotFoundError(path)
    return path


def resolve_products(value: str | None) -> Path:
    if value:
        path = Path(value)
        if not path.is_file():
            raise FileNotFoundError(path)
        return path
    candidates = sorted(UPLOADS_DIR.glob("*/products.xlsx"),
                        key=lambda p: p.stat().st_mtime, reverse=True)
    if not candidates:
        raise FileNotFoundError("未找到商品表 products.xlsx")
    return candidates[0]


def load_products(path: Path) -> tuple[dict[str, int], dict[str, tuple]]:
    import openpyxl
    workbook = openpyxl.load_workbook(path, read_only=True, data_only=True)
    sheet = workbook["商品表"] if "商品表" in workbook.sheetnames else workbook.active
    values = list(sheet.iter_rows(values_only=True))
    workbook.close()
    header = values[0]
    index = {name: i for i, name in enumerate(header) if name}
    rows_by_huo = {}
    huo_i = index["货号"]
    for row in values[1:]:
        huo = row[huo_i]
        if huo not in (None, ""):
            rows_by_huo[str(huo)] = row
    return index, rows_by_huo


def load_vision_cache(imports_dir: Path) -> dict[str, dict]:
    cache: dict[str, dict] = {}
    for path in imports_dir.glob("*/vision_cache.json"):
        data = json.loads(path.read_text(encoding="utf-8"))
        for value in data.values():
            if isinstance(value, dict):
                cache.update(value)
    return cache


def clean_description(description: str) -> str:
    text = str(description)
    if text.lstrip().startswith("{") and '"image_type"' in text:
        try:
            parsed = json.loads(text[text.index("{"):])
            return str(parsed.get("description") or "")
        except (ValueError, json.JSONDecodeError):
            return ""
    return text


def enrich(database: Path, product_index: dict[str, int],
           product_rows: dict[str, tuple], cache: dict[str, dict]) -> Counter:
    connection = sqlite3.connect(database)
    records = connection.execute(
        "SELECT filename, sha256, metadata_json FROM images").fetchall()
    coverage: Counter = Counter()
    updates = []

    for filename, sha256, metadata_json in records:
        metadata = json.loads(metadata_json) if metadata_json else {}
        pid = metadata.get("product_id")

        product = product_rows.get(str(pid))
        if product is not None:
            def get(name: str):
                if name not in product_index:
                    return None
                value = product[product_index[name]]
                return value if value not in (None, "") else None
            if get("大类") is not None:
                metadata["category"] = str(get("大类")); coverage["category"] += 1
            if get("品类") is not None:
                metadata["subcategory"] = str(get("品类")); coverage["subcategory"] += 1
            if get("系列") is not None:
                metadata["series"] = str(get("系列")); coverage["series"] += 1
            if get("科技") is not None:
                metadata["technology"] = str(get("科技")); coverage["technology"] += 1
            season = get("季节")
            if season is not None and str(season) in SEASON:
                metadata["season"] = SEASON[str(season)]; coverage["season"] += 1
            if get("年份") is not None:
                metadata["year"] = str(get("年份")); coverage["year"] += 1
            audience = "".join(str(x) for x in (get("性别"), get("年龄段")) if x)
            if audience:
                metadata["audience"] = audience; coverage["audience"] += 1
            if get("故事包") is not None:
                metadata["theme"] = str(get("故事包")); coverage["theme"] += 1

        vision = cache.get(sha256)
        if vision is not None:
            for key in ("image_type", "view", "detail_part", "composition", "tone"):
                value = vision.get(key)
                if value not in (None, "", []):
                    metadata[key] = value; coverage[key] += 1
            colors = []
            for word in vision.get("visible_colors") or []:
                code = map_color(word)
                if code and code not in colors:
                    colors.append(code)
            if colors:
                metadata["color"] = colors; coverage["color"] += 1
            if vision.get("ocr_text"):
                metadata["ocr_text"] = str(vision["ocr_text"]); coverage["ocr_text"] += 1
            if vision.get("description"):
                metadata["description"] = str(vision["description"])
                coverage["description"] += 1

        updates.append((json.dumps(metadata, ensure_ascii=False), filename))

    with connection:
        for metadata_json, filename in updates:
            connection.execute("UPDATE images SET metadata_json=? WHERE filename=?",
                               (metadata_json, filename))
    rebuild_fts(connection)
    connection.close()
    return coverage


def rebuild_fts(connection: sqlite3.Connection) -> None:
    connection.execute("DROP TABLE IF EXISTS ocr_fts")
    connection.execute("""
        CREATE VIRTUAL TABLE ocr_fts USING fts5(
            filename UNINDEXED, content, tokenize='trigram')""")
    for filename, metadata_json in connection.execute(
            "SELECT filename, metadata_json FROM images"):
        metadata = json.loads(metadata_json)
        parts = []
        if metadata.get("ocr_text"):
            parts.append(str(metadata["ocr_text"]))
        if metadata.get("description"):
            description = clean_description(metadata["description"])
            if description:
                parts.append(description)
        content = " ".join(parts).strip()
        if content:
            connection.execute("INSERT INTO ocr_fts(filename, content) VALUES(?,?)",
                               (filename, content))
    connection.commit()


def main() -> None:
    parser = argparse.ArgumentParser(description="补全向量库元数据并重建 OCR 全文索引")
    parser.add_argument("--db")
    parser.add_argument("--products")
    parser.add_argument("--imports-dir", default=str(IMPORTS_DIR))
    args = parser.parse_args()

    database = resolve_db(args.db)
    products_path = resolve_products(args.products)
    imports_dir = Path(args.imports_dir)

    print("向量库   :", database)
    print("商品表   :", products_path)
    product_index, product_rows = load_products(products_path)
    print("商品行数 :", len(product_rows))
    cache = load_vision_cache(imports_dir)
    print("识别缓存 :", len(cache), "个唯一图片")

    coverage = enrich(database, product_index, product_rows, cache)
    print("\n字段覆盖：")
    for key, value in coverage.most_common():
        print(f"  {key:14}: {value}")
    print("\n完成。向量与 DAM ID 未改动；OCR 全文索引已重建。")


if __name__ == "__main__":
    main()
