"""Local image-vector store for consistently named DAM assets.

One image = one visual embedding + filename-derived metadata. The SQLite file
can be copied as a complete version to a cloud drive after a successful build.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
import re
import sqlite3
import sys
import tempfile
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

import numpy as np
from PIL import Image, UnidentifiedImageError
from dam_image_namer import (MISSING_NAME_VALUES, NAME_OPTIONAL_FIELDS,
                             TOKEN as NAME_TOKEN, optional_name_value)


EXTENSIONS = {".jpg", ".jpeg", ".png"}
PRODUCT_TYPES = {"PRODUCT", "MODEL", "DETAIL", "POSTER", "SIZECHART", "PACKAGING", "SWATCH", "CUTOUT"}
CAMPAIGN_TYPES = {"POSTER", "LOOK"}
TOKEN = re.compile(r"^[A-Z0-9]+(?:-[A-Z0-9]+)*$")
SEASON_ALIASES = {
    "春": "SPRING", "春季": "SPRING", "SPRING": "SPRING",
    "夏": "SUMMER", "夏季": "SUMMER", "SUMMER": "SUMMER",
    "秋": "AUTUMN", "秋季": "AUTUMN", "AUTUMN": "AUTUMN", "FALL": "AUTUMN",
    "冬": "WINTER", "冬季": "WINTER", "WINTER": "WINTER",
}


def parse_filename(filename: str) -> dict[str, str | int]:
    """Parse the exact format produced by dam_image_namer.py."""
    path = Path(filename)
    if path.suffix.lower() not in EXTENSIONS:
        raise ValueError(f"不支持的图片格式：{filename}")
    parts = path.stem.split("_")
    if len(parts) >= 5 and parts[2] == "V2":
        brand, family, _, object_id = parts[:4]
        sequence = parts[-1]
        if not NAME_TOKEN.fullmatch(brand) or not NAME_TOKEN.fullmatch(object_id):
            raise ValueError(f"文件名标识字段格式无效：{filename}")
        object_field = {"PRD": "product_id", "CMP": "campaign_id", "BG": "scene"}.get(family)
        if object_field is None:
            raise ValueError(f"不支持的素材族：{family}")
        metadata: dict[str, str | int] = {"brand_code": brand,
                                          "asset_family": family, object_field: object_id}
        codes = {label: (position, column)
                 for position, (column, label) in enumerate(NAME_OPTIONAL_FIELDS)}
        last_position = -1
        for part in parts[4:-1]:
            label, separator, value = part.partition("-")
            if not separator or label not in codes or not NAME_TOKEN.fullmatch(value):
                raise ValueError(f"文件名可选字段格式无效：{filename}")
            position, column = codes[label]
            if position <= last_position:
                raise ValueError(f"文件名字段重复或顺序错误：{filename}")
            metadata[column] = value
            last_position = position
        kind = str(metadata.get("image_type", ""))
        if ((family == "PRD" and kind and kind not in PRODUCT_TYPES) or
                (family == "CMP" and kind and kind not in CAMPAIGN_TYPES) or
                (family == "BG" and kind and kind != "BG")):
            raise ValueError(f"图片类型与素材族不匹配：{filename}")
    elif not parts or any(not TOKEN.fullmatch(part) for part in parts):
        raise ValueError(f"文件名字段格式无效：{filename}")
    elif len(parts) == 6 and parts[1] == "BG" and parts[3] == "BG":
        brand, family, scene, kind, composition, sequence = parts
        metadata = dict(
            brand_code=brand, asset_family=family, image_type=kind,
            scene=scene, composition=composition,
        )
    elif len(parts) == 6 and parts[1] == "CMP" and parts[3] in CAMPAIGN_TYPES:
        brand, family, campaign_id, kind, view, sequence = parts
        metadata = dict(brand_code=brand, asset_family=family, image_type=kind,
                        campaign_id=campaign_id, view=view)
    elif len(parts) == 4 and parts[1] == "PRD":
        brand, family, product_id, sequence = parts
        metadata = dict(brand_code=brand, asset_family=family, product_id=product_id)
    elif len(parts) == 7 and parts[1] == "PRD" and parts[4] in PRODUCT_TYPES:
        brand, family, product_id, color, kind, view, sequence = parts
        metadata = dict(brand_code=brand, asset_family=family, product_id=product_id,
                        color=color, image_type=kind, view=view)
    else:
        raise ValueError(f"文件名不符合当前命名规则：{filename}")
    if not re.fullmatch(r"\d{4}", sequence) or not 1 <= int(sequence) <= 9999:
        raise ValueError(f"序号必须是 0001–9999：{filename}")
    metadata["sequence"] = int(sequence)
    return metadata


def normalize_seasons(raw: str) -> list[str]:
    if not raw.strip() or raw.strip().upper() in MISSING_NAME_VALUES:
        return []
    result = []
    for value in re.split(r"[,，;；/、]+", raw):
        key = value.strip().upper()
        if key not in SEASON_ALIASES:
            raise ValueError(f"不支持的季节：{value.strip()}")
        season = SEASON_ALIASES[key]
        if season not in result:
            result.append(season)
    return result


def read_table(path: Path) -> tuple[list[str], list[dict[str, object]]]:
    if path.suffix.lower() == ".xlsx":
        try:
            from openpyxl import load_workbook
        except ImportError as exc:
            raise ValueError("读取 .xlsx 需要 openpyxl") from exc
        workbook = load_workbook(path, read_only=True, data_only=True)
        try:
            values = workbook.active.iter_rows(values_only=True)
            headers = [str(cell).strip() if cell is not None else ""
                       for cell in (next(values, None) or [])]
            rows = [dict(zip(headers, record)) for record in values]
        finally:
            workbook.close()
    elif path.suffix.lower() == ".csv":
        with path.open("r", encoding="utf-8-sig", newline="") as handle:
            reader = csv.DictReader(handle)
            headers = reader.fieldnames or []
            rows = list(reader)
    else:
        raise ValueError("表格仅支持 .csv 或 .xlsx")
    return headers, rows


def load_metadata(path: Path) -> dict[str, dict[str, object]]:
    """Read a naming plan or image-level CSV/XLSX; key by final filename."""
    headers, rows = read_table(path)
    name_key = "proposed_filename" if "proposed_filename" in headers else "filename"
    if name_key not in headers:
        raise ValueError("补充信息表缺少 proposed_filename 或 filename 列")
    result = {}
    for row in rows:
        filename = str(row.get(name_key) or "").strip()
        if not filename:
            continue
        key = filename.casefold()
        if key in result:
            raise ValueError(f"补充信息表中图片名称重复：{filename}")
        parsed = parse_filename(filename)
        for column in ("brand_code", "asset_family", "product_id", "campaign_id",
                       "scene", "sequence") + tuple(column for column, _ in NAME_OPTIONAL_FIELDS):
            supplied = str(row.get(column) or "").strip().upper()
            if supplied and column in parsed:
                expected = (str(int(supplied)) if column == "sequence" else
                            optional_name_value(supplied, column) if filename.upper().split("_")[2] == "V2"
                            and column in dict(NAME_OPTIONAL_FIELDS) else supplied)
                if expected != str(parsed[column]):
                    raise ValueError(f"补充信息表与文件名冲突：{filename} 的 {column}")
        extras: dict[str, object] = {}
        seasons = normalize_seasons(str(row.get("season") or ""))
        if seasons:
            extras["season"] = seasons
        for column in ("color", "image_type", "view", "detail_part", "composition", "usage",
                       "series", "year", "technology", "tone", "audience"):
            value = str(row.get(column) or "").strip()
            if value and value.upper() not in MISSING_NAME_VALUES and column not in parsed:
                extras[column] = value
        for column in ("category", "subcategory", "theme", "occasion", "style",
                       "material", "semantic_name", "list_price",
                       "semantic_description", "tags"):
            value = str(row.get(column) or "").strip()
            if value and value.upper() not in MISSING_NAME_VALUES:
                extras[column] = value
        result[key] = extras
    return result


def load_dam_ids(path: Path, allow_empty_ids: bool = False) -> dict[str, str]:
    headers, rows = read_table(path)
    name_key = "technical_filename" if "technical_filename" in headers else "filename"
    if name_key not in headers or "dam_asset_id" not in headers:
        raise ValueError("DAM 对照表需要 technical_filename（或 filename）和 dam_asset_id 列")
    result = {}
    used_ids = set()
    for row in rows:
        filename = str(row.get(name_key) or "").strip()
        asset_id = str(row.get("dam_asset_id") or "").strip()
        if not filename and not asset_id:
            continue
        if filename and not asset_id and allow_empty_ids:
            continue
        if not filename or not asset_id:
            raise ValueError("DAM 对照表存在缺少文件名或 DAM ID 的行")
        key = filename.casefold()
        if key in result or asset_id in used_ids:
            raise ValueError(f"DAM 对照表存在重复文件名或 DAM ID：{filename}")
        parse_filename(filename)
        result[key] = asset_id
        used_ids.add(asset_id)
    if not result:
        raise ValueError("DAM 对照表没有有效记录")
    return result


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def model_fingerprint(model_dir: Path) -> str:
    """Identify model files by content so the index can move between machines."""
    allowed = {".json", ".txt", ".model", ".safetensors", ".bin", ".pt", ".vocab"}
    files = sorted((path for path in model_dir.rglob("*") if path.is_file() and
                    path.suffix.lower() in allowed),
                   key=lambda path: path.relative_to(model_dir).as_posix())
    if not files:
        raise ValueError("模型目录中没有配置或权重文件")
    digest = hashlib.sha256()
    for path in files:
        digest.update(path.relative_to(model_dir).as_posix().encode("utf-8"))
        digest.update(bytes.fromhex(sha256(path)))
    return digest.hexdigest()


def normalized_vector(value: object) -> np.ndarray:
    if hasattr(value, "detach"):
        value = value.detach().cpu().numpy()
    vector = np.asarray(value, dtype=np.float32).reshape(-1)
    if not vector.size or not np.isfinite(vector).all():
        raise ValueError("模型返回了空向量或非有限数值")
    norm = float(np.linalg.norm(vector))
    if norm == 0:
        raise ValueError("模型返回了零向量")
    return vector / norm


class LocalImageTextEncoder:
    """Load a locally available CLIP-compatible model; never download silently."""

    def __init__(self, model_dir: Path):
        if not model_dir.is_dir():
            raise ValueError(f"本地模型目录不存在：{model_dir}")
        import torch
        from transformers import AutoModel, AutoProcessor

        self.torch = torch
        self.model = AutoModel.from_pretrained(str(model_dir), local_files_only=True)
        self.processor = AutoProcessor.from_pretrained(str(model_dir), local_files_only=True)
        if not hasattr(self.model, "get_image_features") or not hasattr(self.model, "get_text_features"):
            raise ValueError("模型需要同时支持 get_image_features 和 get_text_features")
        self.model.eval()

    def image(self, path: Path) -> np.ndarray:
        with Image.open(path) as source:
            picture = source.convert("RGB")
            inputs = self.processor(images=picture, return_tensors="pt")
        with self.torch.inference_mode():
            output = self.model.get_image_features(**inputs)
        return normalized_vector(output.pooler_output if hasattr(output, "pooler_output") else output)

    def text(self, query: str) -> np.ndarray:
        inputs = self.processor(text=[query], return_tensors="pt", padding=True,
                                truncation=True)
        with self.torch.inference_mode():
            output = self.model.get_text_features(**inputs)
        return normalized_vector(output.pooler_output if hasattr(output, "pooler_output") else output)


def collect_images(image_dir: Path, metadata_file: Path | None = None) -> list[tuple[Path, dict[str, object]]]:
    if not image_dir.is_dir():
        raise ValueError(f"图片目录不存在：{image_dir}")
    paths = sorted((p for p in image_dir.iterdir() if p.is_file() and
                    p.suffix.lower() in EXTENSIONS), key=lambda p: p.name.casefold())
    if not paths:
        raise ValueError("图片目录中没有 JPG/JPEG/PNG 图片")
    names = [p.name.casefold() for p in paths]
    if len(names) != len(set(names)):
        raise ValueError("存在仅大小写不同的同名图片，无法作为稳定关联键")
    extras_by_name = load_metadata(metadata_file) if metadata_file else {}
    unknown = set(extras_by_name) - set(names)
    if unknown:
        raise ValueError("补充信息表中有图片目录里不存在的文件名：" + ", ".join(sorted(unknown)))
    missing = set(names) - set(extras_by_name) if metadata_file else set()
    if missing:
        raise ValueError("补充信息表中缺少图片：" + ", ".join(sorted(missing)))
    errors = []
    items = []
    for path in paths:
        try:
            metadata = parse_filename(path.name)
            metadata.update(extras_by_name.get(path.name.casefold(), {}))
            with Image.open(path) as picture:
                picture.verify()
            items.append((path, metadata))
        except (ValueError, OSError, UnidentifiedImageError) as exc:
            errors.append(f"{path.name}: {exc}")
    if errors:
        raise ValueError("图片校验未通过，未建立向量库：\n" + "\n".join(errors))
    return items


def record_library_update(connection: sqlite3.Connection, vector: bool = False) -> None:
    """Called inside the successful write transaction; rollback also rolls back time."""
    stamp = datetime.now(timezone.utc).isoformat()
    keys = ['metadata_updated_at', 'vector_updated_at'] if vector else ['metadata_updated_at']
    connection.executemany('INSERT INTO config(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
                           [(key, stamp) for key in keys])


def initialize_db(connection: sqlite3.Connection) -> None:
    connection.execute("CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
    connection.execute("""CREATE TABLE images (
        filename TEXT PRIMARY KEY COLLATE NOCASE,
        dam_asset_id TEXT UNIQUE,
        sha256 TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        vector BLOB NOT NULL
    )""")


def build(image_dir: Path, model_dir: Path, database: Path, replace: bool = False,
          encoder: object | None = None, metadata_file: Path | None = None,
          dam_map_file: Path | None = None,
          progress: Callable[[int, int, str], None] | None = None) -> None:
    items = collect_images(image_dir, metadata_file)
    dam_ids = load_dam_ids(dam_map_file) if dam_map_file else {}
    filenames = {path.name.casefold() for path, _ in items}
    if dam_map_file and set(dam_ids) != filenames:
        raise ValueError("DAM 对照表与图片目录的文件名不完全一致")
    if database.exists() and not replace:
        raise ValueError(f"向量库已存在，拒绝覆盖：{database}；需要时使用 --replace")
    fingerprint = "test-injected" if encoder is not None else model_fingerprint(model_dir)
    if encoder is None:
        encoder = LocalImageTextEncoder(model_dir)
    database.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temp_name = tempfile.mkstemp(prefix="dam_vectors_", suffix=".sqlite",
                                            dir=database.parent)
    os.close(descriptor)
    temporary = Path(temp_name)
    try:
        with closing(sqlite3.connect(temporary)) as connection:
            with connection:
                initialize_db(connection)
                dimension = None
                for position, (path, metadata) in enumerate(items, start=1):
                    vector = encoder.image(path)
                    if dimension is None:
                        dimension = len(vector)
                    elif len(vector) != dimension:
                        raise ValueError(f"向量维度不一致：{path.name}")
                    connection.execute(
                        "INSERT INTO images VALUES (?, ?, ?, ?, ?)",
                        (path.name, dam_ids.get(path.name.casefold()), sha256(path),
                         json.dumps(metadata, ensure_ascii=False), vector.tobytes()),
                    )
                    print(f"[{position}/{len(items)}] {path.name}")
                    if progress is not None:
                        progress(position, len(items), path.name)
                configuration = {
                    "schema_version": "2",
                    "model_fingerprint": fingerprint,
                    "model_path_at_build": str(model_dir.resolve()),
                    "image_dir_at_build": str(image_dir.resolve()),
                    "dimension": str(dimension),
                    "metric": "cosine_normalized",
                    "image_count": str(len(items)),
                }
                connection.executemany("INSERT INTO config VALUES (?, ?)", configuration.items())
                record_library_update(connection, vector=True)
        os.replace(temporary, database)
    finally:
        temporary.unlink(missing_ok=True)
    print(f"向量库已保存：{database}（{len(items)} 张）")


def attach_dam_ids(database: Path, dam_map_file: Path, require_all: bool = True) -> None:
    if not database.is_file():
        raise ValueError(f"向量库不存在：{database}")
    dam_ids = load_dam_ids(dam_map_file, allow_empty_ids=not require_all)
    with closing(sqlite3.connect(database)) as connection:
        load_config(connection)
        current = {filename.casefold(): (filename, asset_id) for filename, asset_id in
                   connection.execute("SELECT filename, dam_asset_id FROM images")}
        if not set(dam_ids).issubset(current) or (require_all and set(dam_ids) != set(current)):
            raise ValueError("DAM 对照表与向量库记录不完全一致，未写入任何 ID")
        existing_ids = {asset_id: filename for filename, asset_id in current.values() if asset_id}
        for key, asset_id in dam_ids.items():
            old = current[key][1]
            if old is not None and old != asset_id:
                raise ValueError(f"已有不同 DAM ID，拒绝覆盖：{current[key][0]}")
            if asset_id in existing_ids and existing_ids[asset_id].casefold() != key:
                raise ValueError(f"DAM ID 已关联其他图片：{asset_id}")
        with connection:
            for key, asset_id in dam_ids.items():
                connection.execute("UPDATE images SET dam_asset_id=? WHERE filename=?",
                                   (asset_id, current[key][0]))
            if any(current[key][1] != asset_id for key, asset_id in dam_ids.items()):
                record_library_update(connection)
    print(f"已关联 {len(dam_ids)} 个 DAM ID：{database}")


def confirm_image_metadata(database: Path, source_root: Path,
                           confirmations: list[dict[str, str]], backup_dir: Path) -> dict[str, object]:
    """Save reviewed attributes without changing names, vectors or DAM IDs.

    SHA-256 links the selected source to exactly one image stored in the index.
    """
    if not confirmations:
        raise ValueError("请选择至少一张已确认的图片")
    if not source_root.is_dir() or not database.is_file():
        raise ValueError("原图目录或所选向量库不存在")
    with closing(sqlite3.connect(database)) as connection:
        load_config(connection)
        updates: list[tuple[str, str]] = []
        seen: set[str] = set()
        seen_filenames: set[str] = set()
        for item in confirmations:
            source = str(item.get("source_path") or "").replace("\\", "/").strip()
            if not source or source in seen:
                raise ValueError(f"原图重复或为空：{source}")
            seen.add(source)
            path = (source_root / source).resolve()
            if not path.is_file() or not path.is_relative_to(source_root.resolve()):
                raise ValueError(f"原图不存在或不在当前目录：{source}")
            records = connection.execute(
                "SELECT filename, metadata_json FROM images WHERE sha256=?", (sha256(path),)
            ).fetchall()
            if len(records) != 1:
                raise ValueError(f"图片哈希在所选向量库中未找到唯一记录：{source}")
            filename, metadata_json = records[0]
            if filename in seen_filenames:
                raise ValueError(f"多张原图对应同一向量记录：{source}")
            seen_filenames.add(filename)
            parsed = parse_filename(filename)
            metadata = json.loads(metadata_json)
            changed = False
            family = parsed.get("asset_family")
            types = PRODUCT_TYPES if family == "PRD" else CAMPAIGN_TYPES if family == "CMP" else {"BG"}
            for field, valid in (("image_type", types),
                                 ("view", {"FRONT", "SIDE", "BACK"})):
                value = str(item.get(field) or "").strip().upper()
                if not value:
                    continue
                if value not in valid:
                    raise ValueError(f"{source} 的 {field} 不在允许值内")
                if field in parsed and parsed[field] != value:
                    raise ValueError(f"{source} 的 {field} 与技术文件名冲突")
                if metadata.get(field) != value:
                    metadata[field] = value
                    changed = True
            if changed:
                updates.append((json.dumps(metadata, ensure_ascii=False), filename))
        if not updates:
            return {"updated": 0, "backup": ""}

        backup_dir.mkdir(parents=True, exist_ok=True)
        backup = backup_dir / f"{database.stem}_before_confirmed_metadata.sqlite"
        if not backup.exists():
            with closing(sqlite3.connect(backup)) as backup_connection:
                connection.backup(backup_connection)
        with connection:
            connection.executemany("UPDATE images SET metadata_json=? WHERE filename=?", updates)
            record_library_update(connection)
        return {"updated": len(updates), "backup": str(backup)}


def load_config(connection: sqlite3.Connection) -> dict[str, str]:
    config = dict(connection.execute("SELECT key, value FROM config"))
    if config.get("schema_version") != "2" or config.get("metric") != "cosine_normalized":
        raise ValueError("不支持的向量库格式或相似度配置")
    return config


def _matches_filter(metadata: dict[str, object], key: str, expected: str | list[str]) -> bool:
    choices = expected if isinstance(expected, list) else [expected]
    wanted = {str(value).strip().upper() for value in choices if str(value).strip()}
    if not wanted:
        return True
    actual = metadata.get(key)
    values = actual if isinstance(actual, list) else [actual]
    available = {str(value or "").strip().upper() for value in values}
    return bool(wanted & available)


def search(database: Path, query_vector: np.ndarray,
           filters: dict[str, str | list[str]], top_k: int,
           price_min: float | None = None,
           price_max: float | None = None,
           include_history: bool = True) -> list[dict[str, object]]:
    if top_k < 1:
        raise ValueError("top-k 必须大于 0")
    with closing(sqlite3.connect(f"file:{database.resolve().as_posix()}?mode=ro", uri=True)) as connection:
        config = load_config(connection)
        query_vector = normalized_vector(query_vector)
        if len(query_vector) != int(config["dimension"]):
            raise ValueError("查询向量维度与向量库不一致")
        results = []
        for filename, dam_asset_id, metadata_json, vector_bytes in connection.execute(
                "SELECT filename, dam_asset_id, metadata_json, vector FROM images"):
            metadata = json.loads(metadata_json)
            if not include_history and (metadata.get("catalog_present") is False or
                                        metadata.get("catalog_image_current") is False):
                continue
            if any(not _matches_filter(metadata, key, value)
                   for key, value in filters.items() if value):
                continue
            if price_min is not None or price_max is not None:
                raw = metadata.get("list_price")
                value = None
                if raw is not None:
                    try:
                        value = float(str(raw).replace("¥", "").replace("元", "").strip())
                    except ValueError:
                        value = None
                if value is None:
                    continue
                if price_min is not None and value < price_min:
                    continue
                if price_max is not None and value > price_max:
                    continue
            vector = np.frombuffer(vector_bytes, dtype=np.float32)
            if len(vector) != len(query_vector):
                raise ValueError(f"记录的向量维度异常：{filename}")
            score = float(np.dot(query_vector, vector))
            results.append(dict(filename=filename, dam_asset_id=dam_asset_id,
                                score=round(score, 6), metadata=metadata))
    return sorted(results, key=lambda item: item["score"], reverse=True)[:top_k]


def main() -> None:
    parser = argparse.ArgumentParser(description="本地图片向量库：建库、检查、相似度检索")
    sub = parser.add_subparsers(dest="command", required=True)
    create = sub.add_parser("build", help="从已命名图片生成 SQLite 向量库")
    create.add_argument("--images", type=Path, required=True)
    create.add_argument("--model", type=Path, required=True, help="已下载的本地 CLIP 兼容模型目录")
    create.add_argument("--db", type=Path, required=True)
    create.add_argument("--metadata", type=Path, help="命名预览表或图片级 CSV/XLSX，补充季节等信息")
    create.add_argument("--dam-map", type=Path, help="可选：逐张图片与 DAM ID 的 CSV/XLSX 对照表")
    create.add_argument("--replace", action="store_true")
    attach = sub.add_parser("attach-ids", help="建库后按对照表写入 DAM ID")
    attach.add_argument("--db", type=Path, required=True)
    attach.add_argument("--dam-map", type=Path, required=True)
    inspect = sub.add_parser("inspect", help="查看向量库配置与数量")
    inspect.add_argument("--db", type=Path, required=True)
    for kind in ("search-image", "search-text"):
        command = sub.add_parser(kind)
        command.add_argument("--db", type=Path, required=True)
        command.add_argument("--model", type=Path, required=True)
        command.add_argument("--top-k", type=int, default=5)
        command.add_argument("--image-type", default="")
        command.add_argument("--category", default="")
        command.add_argument("--color", default="")
        command.add_argument("--season", default="")
        if kind == "search-image":
            command.add_argument("--query", type=Path, required=True)
        else:
            command.add_argument("--query", required=True)
    args = parser.parse_args()
    try:
        if args.command == "build":
            build(args.images, args.model, args.db, args.replace,
                  metadata_file=args.metadata, dam_map_file=args.dam_map)
        elif args.command == "attach-ids":
            attach_dam_ids(args.db, args.dam_map)
        elif args.command == "inspect":
            with closing(sqlite3.connect(f"file:{args.db.resolve().as_posix()}?mode=ro", uri=True)) as connection:
                print(json.dumps(load_config(connection), ensure_ascii=False, indent=2))
                total, mapped = connection.execute(
                    "SELECT COUNT(*), COUNT(dam_asset_id) FROM images").fetchone()
                print(f"实际记录数：{total}；已关联 DAM ID：{mapped}；可正式发布：{total > 0 and total == mapped}")
        else:
            with closing(sqlite3.connect(f"file:{args.db.resolve().as_posix()}?mode=ro", uri=True)) as connection:
                config = load_config(connection)
            if model_fingerprint(args.model) != config["model_fingerprint"]:
                raise ValueError("查询模型文件与建库模型不一致")
            encoder = LocalImageTextEncoder(args.model)
            vector = encoder.image(args.query) if args.command == "search-image" else encoder.text(args.query)
            seasons = normalize_seasons(args.season)
            if len(seasons) > 1:
                raise ValueError("查询时 --season 只能指定一个季节")
            filters = {"image_type": args.image_type, "category": args.category,
                       "color": args.color, "season": seasons[0] if seasons else ""}
            print(json.dumps(search(args.db, vector, filters, args.top_k),
                             ensure_ascii=False, indent=2))
    except (ValueError, OSError, sqlite3.Error, UnidentifiedImageError) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        raise SystemExit(1) from exc


if __name__ == "__main__":
    main()
