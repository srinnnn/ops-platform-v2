"""Local visual workbench for image naming. Run: python server.py"""

from __future__ import annotations

import argparse
import base64
import csv
import importlib.util
import io
import json
import mimetypes
import multipart
import numpy as np
import os
import re
import secrets
import shutil
import sqlite3
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
import urllib.error
import urllib.request
import uuid
from collections import Counter
from contextlib import closing
from datetime import datetime
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from openpyxl import load_workbook
from openpyxl.utils import column_index_from_string, get_column_letter
from PIL import Image, ImageOps

DAM_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(DAM_DIR))
import product_catalog  # noqa: E402
import brand_registry  # noqa: E402
import dam_folder_settings  # noqa: E402
from dam_image_namer import (  # noqa: E402
    IMAGE_EXTENSIONS,
    MANIFEST_COLUMNS,
    optional_name_value,
    prepare,
    read_manifest,
    source_file,
    write_csv,
)
from brand_image_import import (  # noqa: E402
    AUDIT_COLUMNS as BRAND_AUDIT_COLUMNS,
    build_manifest as build_brand_manifest,
    load_profile as load_brand_profile,
)
from dam_auto_matcher import (  # noqa: E402
    apply_vision_color_evidence,
    apply_ocr_name_evidence,
    apply_technology_evidence,
    auto_assign,
    build_name_index,
)
from dam_query_parser import FIELD_SOURCES, parse_query  # noqa: E402
from dam_metadata_semantic import MetadataSemanticMatcher  # noqa: E402
from dam_vision_enricher import (  # noqa: E402
    analyze_image,
    resolve_vision_config,
    vision_provider_options,
)
from dam_vector_store import (  # noqa: E402
    LocalImageTextEncoder,
    attach_dam_ids,
    build as build_vectors,
    collect_images,
    confirm_image_metadata,
    load_config,
    model_fingerprint,
    normalized_vector,
    search as search_vectors,
    sha256,
)
from price_store import (  # noqa: E402
    answer_price_question,
    current_prices,
    import_price_file as _import_price_file,
    price_status,
)

HERE = Path(__file__).resolve().parent
STATIC = HERE / "dist"
_BRAND_CONTEXT = globals().get("_BRAND_CONTEXT")
DATA = (_BRAND_CONTEXT["registry"].data_dir(_BRAND_CONTEXT["code"])
        if _BRAND_CONTEXT else Path(os.environ.get("DAM_DATA_DIR", str(HERE / "data"))))
DEFAULT_IMAGES = DAM_DIR / "图片"
DEFAULT_WORKBOOK = Path(os.environ.get("DAM_WORKBOOK", str(DAM_DIR / "商品大表.xlsx")))
if _BRAND_CONTEXT:
    DEFAULT_IMAGES = DATA / "images"
    DEFAULT_WORKBOOK = DATA / "products.xlsx"
COLOR_CODES = {"黑色": "BLACK", "米白色": "OFFWHITE", "棕黄色": "BROWNYELLOW"}
SEASONS = {"秋冬": "AUTUMN,WINTER", "春夏": "SPRING,SUMMER", "四季": "SPRING,SUMMER,AUTUMN,WINTER"}
VIEW_CODES = {"正面": "FRONT", "侧面": "SIDE", "背面": "BACK", "后面": "BACK",
              "全身": "FULL", "半身": "HALF", "近景": "CLOSEUP", "领口": "COLLAR",
              "口袋": "POCKET", "鞋底": "SOLE", "鞋跟": "HEEL", "左侧": "LEFT", "右侧": "RIGHT"}
MAX_BODY = 50 * 1024 * 1024
MAX_UPLOAD_FILE = 100 * 1024 * 1024
VECTOR_DIR = DATA / "vector_indexes"
DEFAULT_MODEL = Path(os.environ.get("DAM_MODEL_DIR", str(DAM_DIR / "models" / "chinese-clip-vit-base-patch16")))
AUTO_REVIEW_CACHE = DATA / "auto_review_cache.json"
ACTIVE_DB_FILE = DATA / "active_vector_db.txt"
PRICE_DB = DATA / "product_prices.sqlite"
BRAND_IMPORT_DIR = DATA / "brand_imports"
LOG_DIR = DATA / "logs"
ACCESS_LOG = LOG_DIR / "workbench-access.log"
VISUAL_METADATA_FIELDS = ("image_type", "view", "detail_part", "composition", "tone")
DAM_CONTROL_SERVER_PY = os.environ.get("DAM_CONTROL_SERVER_PY", str(DAM_DIR / "dam_control_center" / "server.py"))
CATALOG_DB = DATA / "product_catalog.sqlite"
CATALOG_DIR = DATA / "catalog_imports"

dam_control = None
if os.path.isfile(DAM_CONTROL_SERVER_PY):
    try:
        _dam_spec = importlib.util.spec_from_file_location(
            "dam_control_server", DAM_CONTROL_SERVER_PY)
        dam_control = importlib.util.module_from_spec(_dam_spec)
        _dam_spec.loader.exec_module(dam_control)
    except Exception:
        dam_control = None


def current_brand():
    return (_BRAND_CONTEXT["registry"].get(_BRAND_CONTEXT["code"])
            if _BRAND_CONTEXT else None)


def import_price_file(database, source, source_name=None, activity_name=""):
    return _import_price_file(database, source, source_name, activity_name,
                              brand_context=current_brand())


def string(value: object) -> str:
    return "" if value is None else str(value).strip()


def dam_image_urls_by_id(payload: object) -> dict[str, str]:
    """Extract refreshed DAM image URLs, keyed by asset ID.

    DAM response envelopes vary slightly between deployments. Walk the payload
    rather than assuming that URL fields are always at the same nesting level.
    Prefer thumbnails/previews over original or download URLs.
    """
    urls: dict[str, tuple[int, str]] = {}
    url_keys = ("thumbnailurl", "thumbnail", "previewurl", "preview",
                "imageurl", "image", "originalurl", "url", "downloadurl")
    id_keys = ("assetid", "asset_id", "id")

    def walk(value: object, asset_id: str = "") -> None:
        if isinstance(value, dict):
            current_id = asset_id
            for key, item in value.items():
                if str(key).casefold() in id_keys and item not in (None, ""):
                    current_id = str(item)
                    break
            for key, item in value.items():
                normalized_key = str(key).casefold()
                if (current_id and any(token in normalized_key for token in url_keys)
                        and isinstance(item, str)
                        and item.startswith(("https://", "http://"))):
                    rank = next((index for index, token in enumerate(url_keys)
                                 if token in normalized_key), len(url_keys))
                    previous = urls.get(current_id)
                    if previous is None or rank < previous[0]:
                        urls[current_id] = (rank, item)
                elif normalized_key.isdigit() and isinstance(item, str):
                    if item.startswith(("https://", "http://")):
                        urls[normalized_key] = (0, item)
                elif normalized_key.isdigit() and isinstance(item, (dict, list)):
                    walk(item, normalized_key)
                else:
                    walk(item, current_id)
        elif isinstance(value, list):
            for item in value:
                walk(item, asset_id)

    walk(payload)
    return {asset_id: value for asset_id, (_rank, value) in urls.items()}


# 列名别名：系统字段 → 可接受的表头（按优先级），用于兼容不同品牌导出表的列名差异
PRODUCT_COLUMN_ALIASES = {
    "sku": ["SKU编码", "货号", "SKU"],
    "name": ["商品名称", "标题", "商品名"],
    "spu": ["SPU编码", "产品ID"],
    "brand": ["品牌"],
    "gender": ["性别"],
    "category": ["一级品类", "大类"],
    "subcategory": ["二级品类", "品类", "副标题（品名）"],
    "color": ["主色", "货号名称", "颜色"],
    "list_price": ["吊牌价"],
    "season": ["适用季节", "季节"],
    "technology": ["核心技术", "科技"],
    "year": ["年份"],
    "series": ["系列"],
    "theme": ["主题", "活动主题"],
    "occasion": ["适用场合"],
    "style": ["风格"],
    "material": ["材质"],
    "tone": ["色调"],
}


def _clean_brand(value: str) -> str:
    """去除品牌值里的平台前缀，如 '4:示例甲' -> '示例甲'。"""
    text = str(value or "").strip()
    for sep in (":", "："):
        head, _, rest = text.partition(sep)
        if head.strip().isdigit() and rest.strip():
            return rest.strip()
    return text


def _resolve_columns(headers: list[str]) -> dict[str, str]:
    """按别名把真实表头解析为 系统字段 -> 表头名。SKU/商品名称缺失时报错。"""
    header_set = {name for name in headers}
    resolved: dict[str, str] = {}
    for field, names in PRODUCT_COLUMN_ALIASES.items():
        for name in names:
            if name in header_set:
                resolved[field] = name
                break
    missing = [field for field in ("sku", "name") if field not in resolved]
    if missing:
        hint = "、".join("/".join(PRODUCT_COLUMN_ALIASES[field]) for field in missing)
        raise ValueError(f"产品表缺少必要列，请包含：{hint}")
    return resolved


def read_products(path: Path) -> list[dict[str, str]]:
    if not path.is_file() or path.suffix.lower() != ".xlsx":
        raise ValueError("请选择存在的 .xlsx 产品表")
    workbook = load_workbook(path, data_only=True)
    try:
        sheet = workbook["图片命名规则表"] if "图片命名规则表" in workbook else workbook.active
        values = sheet.iter_rows(values_only=True)
        headers = [string(value) for value in next(values, ())]
        columns = _resolve_columns(headers)
        products: dict[str, dict[str, str]] = {}
        for cells in values:
            row = {key: string(value) for key, value in zip(headers, cells) if key}
            sku = row.get(columns["sku"], "")
            if not sku:
                continue
            color = row.get(columns.get("color", ""), "")
            brand = _clean_brand(row.get(columns.get("brand", ""), ""))
            item = {
                "sku": sku,
                "spu": row.get(columns.get("spu", ""), ""),
                "name": row.get(columns["name"], ""),
                "brand": brand,
                "brand_code": optional_name_value(
                    row.get("品牌码", "") or brand, "brand_code"),
                "gender": row.get(columns.get("gender", ""), ""),
                "category": row.get(columns.get("category", ""), ""),
                "subcategory": row.get(columns.get("subcategory", ""), ""),
                "color": color,
                "color_code": COLOR_CODES.get(color, color),
                "season": SEASONS.get(row.get(columns.get("season", ""), ""),
                                      row.get(columns.get("season", ""), "")),
                "technology": row.get(columns.get("technology", ""), ""),
                "year": row.get(columns.get("year", ""), ""),
                "series": row.get(columns.get("series", ""), ""),
                "theme": row.get(columns.get("theme", ""), ""),
                "occasion": row.get(columns.get("occasion", ""), ""),
                "style": row.get(columns.get("style", ""), ""),
                "material": row.get(columns.get("material", ""), ""),
                "tone": row.get(columns.get("tone", ""), ""),
                "list_price": row.get(columns.get("list_price", ""), ""),
            }
            if current_brand():
                item = brand_registry.normalize_product(item, current_brand(), row.get("品牌码", ""))
            if sku in products:
                previous = products[sku]
                important = ("name", "brand", "color", "spu", "category", "subcategory")
                if any(previous[key] != item[key] for key in important):
                    raise ValueError(f"同一 SKU 的产品信息冲突：{sku}")
            else:
                products[sku] = item
        if not products:
            raise ValueError("产品表没有有效 SKU")
        return list(products.values())
    finally:
        workbook.close()


def scan_images(root: Path) -> list[str]:
    if not root.is_dir():
        raise ValueError(f"图片目录不存在：{root}")
    names = [p.relative_to(root).as_posix() for p in root.rglob("*")
             if p.is_file() and p.suffix.lower() in IMAGE_EXTENSIONS]
    if not names:
        raise ValueError("目录中没有 JPG/JPEG/PNG 图片")
    return sorted(names, key=str.casefold)


def require_v2_image_names(root: Path) -> None:
    legacy = sorted(
        (path.name for path in root.iterdir()
         if path.is_file() and path.suffix.lower() in IMAGE_EXTENSIONS
         and path.stem.split("_")[2:3] != ["V2"]),
        key=str.casefold,
    )
    if legacy:
        raise ValueError(
            f"当前网页只允许 V2 图片建库；目录中有 {len(legacy)} 张非 V2 图片，"
            f"例如：{legacy[0]}。请选择 V2 已命名图片目录。"
        )


def make_rows(images: list[str], products: list[dict[str, str]],
              edits: list[dict[str, object]]) -> list[dict[str, str]]:
    product_by_sku = {item["sku"]: item for item in products}
    edit_by_source = {string(row.get("source_path")): row for row in edits}
    if len(edit_by_source) != len(edits) or set(edit_by_source) != set(images):
        raise ValueError("图片编辑清单与当前图片目录不一致，请重新载入")
    used: dict[str, set[int]] = {}
    output = []
    for source in images:
        edit = edit_by_source[source]
        sku = string(edit.get("sku"))
        if sku and sku not in product_by_sku:
            raise ValueError(f"{source} 关联了产品表中不存在的 SKU：{sku}")
        item = product_by_sku.get(sku)
        sequence = string(edit.get("sequence"))
        if sku and sequence:
            if not sequence.isascii() or not sequence.isdigit() or not 1 <= int(sequence) <= 9999:
                raise ValueError(f"{source} 的序号必须是 1–9999")
            used.setdefault(sku, set()).add(int(sequence))
        row = dict.fromkeys(MANIFEST_COLUMNS, "")
        row.update(
            source_path=source,
            brand_code="" if item is None else item["brand_code"],
            asset_family="PRD",
            product_id=sku,
            color="" if item is None else item["color_code"],
            image_type=string(edit.get("image_type")).upper(),
            view=VIEW_CODES.get(string(edit.get("view")), string(edit.get("view")).upper()),
            detail_part=string(edit.get("detail_part")),
            composition=string(edit.get("composition")),
            usage=string(edit.get("usage")),
            sequence=sequence,
            category="" if item is None else item["category"],
            subcategory="" if item is None else item["subcategory"],
            season="" if item is None else item["season"],
            theme="" if item is None else item["theme"],
            occasion="" if item is None else item["occasion"],
            style="" if item is None else item["style"],
            material="" if item is None else item["material"],
            audience="" if item is None else item["gender"],
            series="" if item is None else item["series"],
            year="" if item is None else item["year"],
            technology="" if item is None else item["technology"],
            tone=string(edit.get("tone")),
            list_price="" if item is None else item["list_price"],
            semantic_name="" if item is None else item["name"],
            semantic_description="" if item is None else "；".join(
                part for part in (item["brand"], item["name"], item["technology"]) if part),
            tags="" if item is None else "；".join(
                part for part in (item["series"], item["year"], f"SPU {item['spu']}" if item["spu"] else "") if part),
            note=string(edit.get("note")),
        )
        output.append(row)
    counters: Counter[str] = Counter()
    for row in output:
        sku = row["product_id"] or "__UNMATCHED__"
        if not row["sequence"]:
            while True:
                counters[sku] += 1
                if counters[sku] not in used.setdefault(sku, set()):
                    row["sequence"] = str(counters[sku])
                    used[sku].add(counters[sku])
                    break
    return output


class Workspace:
    """Project state and handlers share only the gateway's access policy and transport."""

    def __init__(self, owner):
        self.gateway = None
        self.listen_host = owner.listen_host
        self.server_port = owner.server_port
        self.access = owner.access
        self.token = secrets.token_urlsafe(32)
        self.image_root = DEFAULT_IMAGES
        self.lock = threading.Lock()
        self.vector_job: dict[str, object] = {"state": "idle", "done": 0, "total": 0, "message": "尚未建库"}
        self.vector_job_lock = threading.Lock()
        self.encoder: LocalImageTextEncoder | None = None
        self.encoder_dir: Path | None = None
        self.verified_fingerprint: str | None = None
        self.semantic_matcher: MetadataSemanticMatcher | None = None
        self.semantic_matcher_key: tuple[str, int] | None = None
        self.auto_job: dict[str, object] = cached_auto_job()
        self.auto_job_lock = threading.Lock()
        self.active_database = configured_vector_db()
        self.metadata_lock = threading.Lock()
        self.brand_job: dict[str, object] = {"state": "idle", "message": "尚未复制命名图片"}
        self.brand_job_lock = threading.Lock()
        self.catalog_lock = threading.Lock()
        self.catalog_job = {"state": "idle", "done": 0, "total": 0, "message": "尚未执行大表更新"}

    def dispatch(self, request):
        # Reuse the parsed request and streams. Keep the gateway handler
        # intact for connection cleanup and the next HTTP request.
        local = Handler.__new__(Handler)
        local.__dict__.update(vars(request))
        local.server = self
        try:
            {"GET": local.do_GET, "POST": local.do_POST, "PUT": local.do_PUT}[request.command]()
        finally:
            request.close_connection = local.close_connection


class Workbench(ThreadingHTTPServer):
    def __init__(self, address: tuple[str, int], *, registry=None):
        super().__init__(address, Handler)
        from workbench_auth import AccessControl
        self.access = AccessControl()
        self.listen_host = address[0]
        if self.listen_host not in {'127.0.0.1', 'localhost', '::1'} and not self.access.enabled:
            self.server_close()
            raise ValueError('非本机监听必须启用 DAM_AUTH_REQUIRED=1 或统一登录')
        if registry is None:
            Workspace.__init__(self, self)
        else:
            self.token = secrets.token_urlsafe(32)
            self.gateway = brand_registry.Gateway(self, Path(__file__), registry)


def brand_batch_dir(batch: str) -> Path:
    if len(batch) != 32 or any(char not in "0123456789abcdef" for char in batch):
        raise ValueError("核对批次无效")
    path = BRAND_IMPORT_DIR / batch
    if not path.is_dir():
        raise ValueError("核对批次不存在")
    return path


def create_brand_review(profile_path: Path, products: Path, images: Path,
                        download_map: Path | None, batch_root: Path = BRAND_IMPORT_DIR) -> dict[str, object]:
    profile = load_brand_profile(profile_path)
    manifest, audit = build_brand_manifest(profile, products, images, download_map)
    batch = uuid.uuid4().hex
    directory = batch_root / batch
    directory.mkdir(parents=True, exist_ok=False)
    audit_file = directory / "audit.csv"
    write_csv(audit_file, BRAND_AUDIT_COLUMNS, audit)
    issues = [row for row in audit if row["status"] != "可处理"]
    ready = bool(manifest) and not issues
    if ready:
        write_csv(directory / "manifest.csv", MANIFEST_COLUMNS, manifest)
    (directory / "run.json").write_text(json.dumps({
        "profile": str(profile_path), "products": str(products), "images": str(images),
        "download_map": str(download_map) if download_map else "",
        "ready": ready, "count": len(manifest),
    }, ensure_ascii=False), encoding="utf-8")
    return {"batch": batch, "ready": ready, "matched": len(manifest),
            "issues": len(issues), "total": len(audit), "examples": issues[:10],
            "audit": str(audit_file)}


def brand_review_results(batch: str, page: int = 0, query: str = "",
                         batch_root: Path = BRAND_IMPORT_DIR) -> dict[str, object]:
    """Read saved exact associations for the workbench; never rerun a model."""
    directory = brand_batch_dir(batch) if batch_root == BRAND_IMPORT_DIR else batch_root / batch
    config = json.loads((directory / "run.json").read_text(encoding="utf-8"))
    if not config.get("ready"):
        raise ValueError("该批次尚未全部关联成功")
    base = directory / "manifest.csv"
    enriched = directory / "visual_manifest.csv"
    rows = read_manifest(enriched if enriched.is_file() else base)
    all_count = len(rows)
    typed = sum(bool(row.get("image_type")) for row in rows)
    viewed = sum(bool(row.get("view")) for row in rows)
    needle = query.strip().casefold()[:100]
    if needle:
        rows = [row for row in rows if needle in " ".join(
            (row.get("product_id", ""), row.get("source_path", ""),
             row.get("semantic_name", ""))).casefold()]
    page_size = 30
    page = max(0, min(page, max(0, (len(rows) - 1) // page_size)))
    completed = directory / "completed.json"
    output = json.loads(completed.read_text(encoding="utf-8")).get("output", "") if completed.is_file() else ""
    return {"batch": batch, "config": config, "matched": all_count, "total": all_count,
            "typed": typed, "viewed": viewed, "vision_ready": enriched.is_file(),
            "vision_audit_available": (directory / "vision_audit.csv").is_file(),
            "completed": completed.is_file(), "output": output,
            "filtered": len(rows), "page": page, "page_size": page_size,
            "rows": [{"sku": row["product_id"], "source_path": row["source_path"],
                      "name": row["semantic_name"], "image_type": row["image_type"],
                      "view": row["view"]} for row in rows[page * page_size:(page + 1) * page_size]]}


def brand_review_image(batch: str, source: str, full: bool = False,
                       batch_root: Path = BRAND_IMPORT_DIR) -> tuple[bytes, str]:
    """Read one image from the saved batch; return a small preview by default."""
    directory = brand_batch_dir(batch) if batch_root == BRAND_IMPORT_DIR else batch_root / batch
    config = json.loads((directory / "run.json").read_text(encoding="utf-8"))
    if not config.get("ready"):
        raise ValueError("该批次尚未全部关联成功")
    path = source_file(Path(config["images"]), source)
    if full:
        return path.read_bytes(), mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    with Image.open(path) as original:
        preview = ImageOps.exif_transpose(original)
        preview.thumbnail((160, 160))
        if preview.mode in {"RGBA", "LA"} or (preview.mode == "P" and "transparency" in preview.info):
            preview = preview.convert("RGBA")
            background = Image.new("RGB", preview.size, "white")
            background.paste(preview, mask=preview.getchannel("A"))
            preview = background
        elif preview.mode != "RGB":
            preview = preview.convert("RGB")
        buffer = io.BytesIO()
        preview.save(buffer, format="JPEG", quality=80)
        return buffer.getvalue(), "image/jpeg"


def latest_brand_review(batch_root: Path = BRAND_IMPORT_DIR) -> str:
    if not batch_root.is_dir():
        return ""
    runs = sorted(batch_root.glob("*/run.json"), key=lambda path: path.stat().st_mtime, reverse=True)
    for run in runs:
        if len(run.parent.name) == 32 and (run.parent / "manifest.csv").is_file():
            try:
                if json.loads(run.read_text(encoding="utf-8")).get("ready"):
                    return run.parent.name
            except (OSError, ValueError, json.JSONDecodeError):
                continue
    return ""


def copy_brand_review(batch: str, batch_root: Path = BRAND_IMPORT_DIR,
                      output_root: Path = DATA, progress=None) -> tuple[Path, int]:
    directory = brand_batch_dir(batch) if batch_root == BRAND_IMPORT_DIR else batch_root / batch
    config = json.loads((directory / "run.json").read_text(encoding="utf-8"))
    manifest = directory / "manifest.csv"
    if (directory / "completed.json").exists():
        raise ValueError("该核对批次已复制完成；如需再处理请重新核对")
    if not config.get("ready") or not manifest.is_file():
        raise ValueError("仍有待核对记录，不能复制图片")
    images = Path(config["images"])
    download_map = Path(config["download_map"]) if config.get("download_map") else None
    current_manifest, audit = build_brand_manifest(
        load_brand_profile(Path(config["profile"])), Path(config["products"]), images, download_map)
    if any(row["status"] != "可处理" for row in audit) or current_manifest != read_manifest(manifest):
        raise ValueError("核对后商品表、品牌映射或图片目录已变化；请重新核对")
    enriched = directory / "visual_manifest.csv"
    if enriched.is_file():
        image_hashes = json.loads((directory / "vision_hashes.json").read_text(encoding="utf-8"))
        if any(sha256(source_file(images, relative)) != digest for relative, digest in image_hashes.items()):
            raise ValueError("图片内容在属性识别后发生变化；请重新核对并识别")
        manifest = enriched
    output = output_root / f"named_images_{datetime.now().strftime('%Y%m%d_%H%M%S')}_{uuid.uuid4().hex[:6]}"
    plan = directory / "naming_preview.csv"
    prepare(images, manifest, output, plan, copy=True, progress=progress)
    shutil.copy2(plan, output / "naming_preview.csv")
    (directory / "completed.json").write_text(json.dumps({
        "output": str(output), "count": int(config["count"]),
    }, ensure_ascii=False), encoding="utf-8")
    return output, int(config["count"])


def enrich_brand_review(batch: str, provider: str, model: str,
                        batch_root: Path = BRAND_IMPORT_DIR, progress=None,
                        analyzer=None) -> dict[str, object]:
    """Analyze distinct image bytes; keep exact SKU association unchanged."""
    directory = brand_batch_dir(batch) if batch_root == BRAND_IMPORT_DIR else batch_root / batch
    config = json.loads((directory / "run.json").read_text(encoding="utf-8"))
    if not config.get("ready") or (directory / "completed.json").exists():
        raise ValueError("请先完成核对；已复制批次不能再修改图片属性")
    base = read_manifest(directory / "manifest.csv")
    image_root = Path(config["images"])
    vision_config = resolve_vision_config(provider, model)
    if analyzer is None and not os.environ.get(vision_config["key_env"], "").strip():
        raise ValueError(f"未设置 {vision_config['key_env']}；请配置图片分析服务后重启")
    analyze = analyzer or analyze_image
    (directory / "visual_manifest.csv").unlink(missing_ok=True)
    (directory / "vision_hashes.json").unlink(missing_ok=True)
    cache_file = directory / "vision_cache.json"
    cache = json.loads(cache_file.read_text(encoding="utf-8")) if cache_file.is_file() else {}
    cache_key = f"{vision_config['provider']}:{vision_config['model']}"
    results = cache.setdefault(cache_key, {})
    hashes: dict[str, str] = {}
    representatives: dict[str, Path] = {}
    for row in base:
        source = source_file(image_root, row["source_path"])
        digest = hashes.setdefault(row["source_path"], sha256(source))
        representatives.setdefault(digest, source)
    failures: dict[str, str] = {}
    total = len(representatives)
    reused = sum(digest in results for digest in representatives)
    pending_cache = 0

    def flush_cache() -> None:
        temporary = cache_file.with_suffix(".tmp")
        temporary.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")
        temporary.replace(cache_file)

    pending_items = [(digest, source) for digest, source in representatives.items()
                     if digest not in results]
    cache_lock = threading.Lock()
    finished = 0

    def recognize(item):
        _digest, source = item
        return analyze(source, vision_config["provider"], vision_config["model"])

    workers = max(1, int(os.environ.get("VISION_WORKERS", "8")))
    with ThreadPoolExecutor(max_workers=workers) as executor:
        future_map = {executor.submit(recognize, item): item[0] for item in pending_items}
        for future in as_completed(future_map):
            digest = future_map[future]
            try:
                results[digest] = future.result()
                with cache_lock:
                    pending_cache += 1
                    if pending_cache >= 10:
                        flush_cache()
                        pending_cache = 0
            except Exception as exc:
                failures[digest] = f"{type(exc).__name__}: {exc}"
            finished += 1
            if progress:
                progress(reused + finished, total)
    with cache_lock:
        if pending_cache:
            flush_cache()
    rows = []
    audit = []
    for base_row in base:
        row = dict(base_row)
        digest = hashes[row["source_path"]]
        vision = results.get(digest)
        if isinstance(vision, dict):
            for field in VISUAL_METADATA_FIELDS:
                value = string(vision.get(field)).upper()
                if field == "image_type" and value not in {"PRODUCT", "MODEL", "DETAIL", "POSTER", "SIZECHART", "PACKAGING", "SWATCH", "CUTOUT"}:
                    value = ""
                row[field] = value
            description = string(vision.get("description"))
            if description:
                row["semantic_description"] = "。".join(
                    part for part in [row["semantic_description"], description] if part)
        status = "识别失败" if digest in failures else ("类型待确认" if not row["image_type"] else "已识别")
        audit.append({"source_path": row["source_path"], "product_id": row["product_id"],
                      **{field: row[field] for field in VISUAL_METADATA_FIELDS},
                      "status": status, "error": failures.get(digest, "")})
        rows.append(row)
    write_csv(directory / "vision_audit.csv",
              ["source_path", "product_id", *VISUAL_METADATA_FIELDS, "status", "error"], audit)
    if failures:
        (directory / "visual_manifest.csv").unlink(missing_ok=True)
    else:
        write_csv(directory / "visual_manifest.csv", MANIFEST_COLUMNS, rows)
        (directory / "vision_hashes.json").write_text(json.dumps(hashes, ensure_ascii=False), encoding="utf-8")
    return {"batch": batch, "total": total, "reused": reused,
            "failed": len(failures), "review": sum(item["status"] == "类型待确认" for item in audit),
            "audit": str(directory / "vision_audit.csv")}


def latest_named_dir() -> Path | None:
    paths = sorted((p for p in DATA.glob("named_images_*")
                    if p.is_dir() and (p / "naming_preview.csv").is_file()),
                   key=lambda p: p.stat().st_mtime, reverse=True)
    return paths[0] if paths else None


def latest_vector_db() -> Path | None:
    # build_vectors writes dam_vectors_*.sqlite before atomically publishing an
    # images_*.sqlite database. Polling must never open the temporary file:
    # on Windows that reader can prevent the final rename.
    paths = sorted((p for p in VECTOR_DIR.glob("images_*.sqlite") if p.is_file()),
                   key=lambda p: p.stat().st_mtime, reverse=True)
    return paths[0] if paths else None


def configured_vector_db() -> Path | None:
    if ACTIVE_DB_FILE.is_file():
        name = ACTIVE_DB_FILE.read_text(encoding="utf-8").strip()
        if name and Path(name).name == name:
            path = VECTOR_DIR / name
            if path.is_file() and path.suffix == ".sqlite":
                return path
    return latest_vector_db()


def selected_vector_db(server: Workbench) -> Path | None:
    return server.active_database if server.active_database and server.active_database.is_file() else latest_vector_db()


HUOPAN_CONFIG_FILE = DATA / "huopan_config.json"


def _default_huopan_config() -> dict[str, object]:
    return {"active_id": "", "boards": []}


def load_huopan_config() -> dict[str, object]:
    if not HUOPAN_CONFIG_FILE.is_file():
        cfg = _default_huopan_config()
        save_huopan_config(cfg)
        return cfg
    try:
        cfg = json.loads(HUOPAN_CONFIG_FILE.read_text(encoding="utf-8"))
        if not isinstance(cfg, dict) or not isinstance(cfg.get("boards"), list):
            raise ValueError("货盘配置格式错误")
        return cfg
    except (OSError, ValueError) as exc:
        raise ValueError("货盘配置无法读取，请检查配置文件；不会自动改用其他列") from exc


def save_huopan_config(cfg: dict[str, object]) -> None:
    HUOPAN_CONFIG_FILE.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=HUOPAN_CONFIG_FILE.parent,
                                         prefix=".huopan-", suffix=".tmp", delete=False) as handle:
            temporary = Path(handle.name)
            json.dump(cfg, handle, ensure_ascii=False, indent=2)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, HUOPAN_CONFIG_FILE)
    finally:
        if temporary is not None and temporary.exists():
            temporary.unlink()


def checked_input(path: Path) -> Path:
    """Allow selected sources outside the runtime, never another workspace or its parent."""
    resolved = path.expanduser().resolve()
    if _BRAND_CONTEXT:
        root = _BRAND_CONTEXT["registry"].root
        if root.is_relative_to(resolved) or (resolved.is_relative_to(root) and not resolved.is_relative_to(DATA)):
            raise ValueError("请使用当前品牌的文件，不能读取其他品牌或旧数据目录")
    return resolved


def indexed_image(folder: Path, filename: str) -> Path:
    if not filename or Path(filename).is_absolute():
        raise ValueError("请核实当前品牌向量库中的图片名称")
    path = checked_input(folder / filename)
    if not path.is_relative_to(folder):
        raise ValueError("图片不在当前品牌的索引目录内")
    return path


def check_catalog_sources(db, version: str, index: Path | None) -> None:
    # Check the complete selection before the job can write prices or send files.
    if not _BRAND_CONTEXT:
        return
    for (raw,) in db.execute("SELECT data FROM snapshot WHERE version_id=? AND kind!='missing'", (version,)):
        for source in json.loads(raw).get('image_sources', []):
            if urlsplit(source).scheme not in ('http', 'https'):
                checked_input(Path(source))
    for (path,) in db.execute("SELECT path FROM assets WHERE path IS NOT NULL AND path!=''"):
        checked_input(Path(path))
    if index and index.is_file():
        with closing(sqlite3.connect(checked_input(index).as_uri() + '?mode=ro', uri=True)) as vectors:
            folder = checked_input(Path(load_config(vectors)['image_dir_at_build']))
            for (filename,) in vectors.execute("SELECT filename FROM images"):
                indexed_image(folder, filename)


def _resolve_huopan_path(raw: str) -> Path:
    p = Path(str(raw)).expanduser()
    if not p.is_absolute():
        p = (DATA if _BRAND_CONTEXT else DAM_DIR) / p
    return checked_input(p)


def huopan_boards() -> dict[str, object]:
    cfg = load_huopan_config()
    boards = []
    for b in cfg.get("boards", []):
        path = _resolve_huopan_path(str(b.get("file", "")))
        boards.append({
            "id": b.get("id"),
            "name": b.get("name"),
            "file": str(path),
            "exists": path.is_file(),
            "sheets": b.get("sheets", []),
        })
    return {"active_id": cfg.get("active_id"), "boards": boards}


def huopan_set_active(board_id: str) -> dict[str, object]:
    cfg = load_huopan_config()
    if not any(b.get("id") == board_id for b in cfg.get("boards", [])):
        raise ValueError("货盘不存在")
    cfg["active_id"] = board_id
    save_huopan_config(cfg)
    return {"active_id": board_id}


def huopan_delete_board(board_id: str) -> dict[str, object]:
    cfg = load_huopan_config()
    boards = [b for b in cfg.get("boards", []) if b.get("id") != board_id]
    if len(boards) == len(cfg.get("boards", [])):
        raise ValueError("货盘不存在")
    if not boards:
        raise ValueError("至少保留一个货盘，不能全部删除")
    cfg["boards"] = boards
    if cfg.get("active_id") == board_id:
        cfg["active_id"] = boards[0].get("id")
    save_huopan_config(cfg)
    return {"active_id": cfg["active_id"], "boards": huopan_boards()["boards"]}


def huopan_add_board(payload: dict[str, object]) -> dict[str, object]:
    name = str(payload.get("name", "")).strip()
    file_raw = str(payload.get("file", "")).strip()
    sheets = payload.get("sheets", [])
    if not name:
        raise ValueError("请填写货盘名称")
    if not file_raw:
        raise ValueError("请填写货盘 Excel 文件路径")
    if not isinstance(sheets, list) or not sheets:
        raise ValueError("至少配置一个 sheet")
    path = _resolve_huopan_path(file_raw)
    if not path.is_file():
        raise ValueError(f"货盘文件不存在：{path}")
    normalized_sheets = validate_huopan_sheets(path, sheets)
    cfg = load_huopan_config()
    board_id = datetime.now().strftime("%Y%m%d_%H%M%S") + "_" + uuid.uuid4().hex[:4]
    new_board = {"id": board_id, "name": name, "file": str(path), "sheets": normalized_sheets}
    cfg.setdefault("boards", []).append(new_board)
    cfg["active_id"] = board_id
    save_huopan_config(cfg)
    return {"board": new_board, "active_id": board_id}


def huopan_column(value):
    col = str(value or '').strip().upper()
    if not re.fullmatch(r'[A-Z]{1,3}', col):
        raise ValueError('请明确填写货号列字母，例如 B；不能留空或自动选择')
    index = column_index_from_string(col)
    if index > 16384:
        raise ValueError('货号列不能超过 Excel 的 XFD 列')
    return col, index


def huopan_header_row(value):
    if isinstance(value, bool) or not re.fullmatch(r'[1-9][0-9]{0,6}', str(value)) or int(value) > 1048576:
        raise ValueError('表头行号必须是有效的正整数')
    return int(value)


def validate_huopan_sheets(path, sheets):
    if not isinstance(sheets, list) or not sheets:
        raise ValueError('请至少选择一个 Sheet，并明确填写它的货号列')
    wb = load_workbook(path, read_only=True, data_only=True)
    try:
        result, seen = [], set()
        for item in sheets:
            if not isinstance(item, dict):
                raise ValueError('Sheet 配置格式无效')
            sheet = str(item.get('sheet', '')).strip()
            if sheet not in wb.sheetnames:
                raise ValueError(f'Sheet「{sheet}」不存在，请重新检查表格')
            if sheet in seen:
                raise ValueError(f'Sheet「{sheet}」重复配置')
            seen.add(sheet)
            col, index = huopan_column(item.get('kuan_col'))
            row = huopan_header_row(item.get('header_row', 1))
            if index > (wb[sheet].max_column or 0):
                raise ValueError(f'Sheet「{sheet}」没有 {col} 列，请核对列字母')
            if row > (wb[sheet].max_row or 0):
                raise ValueError(f'Sheet「{sheet}」没有第 {row} 行，请核对表头行号')
            result.append({'sheet': sheet, 'label': str(item.get('label', '')).strip() or sheet,
                           'kuan_col': col, 'header_row': row})
        return result
    finally:
        wb.close()


def huopan_inspect_board(board_id):
    cfg = load_huopan_config()
    board = next((b for b in cfg.get('boards', []) if b.get('id') == board_id), None)
    if board is None:
        raise ValueError('货盘不存在')
    return {**huopan_inspect_workbook(board['file']), 'board': board}


def huopan_update_board(payload):
    cfg = load_huopan_config()
    board = next((b for b in cfg.get('boards', []) if b.get('id') == payload.get('board_id')), None)
    if board is None:
        raise ValueError('货盘不存在')
    normalized = validate_huopan_sheets(_resolve_huopan_path(board['file']), payload.get('sheets'))
    board['sheets'] = normalized
    save_huopan_config(cfg)
    return {'board': board, 'active_id': cfg.get('active_id')}


def huopan_inspect_workbook(file_raw: str) -> dict[str, object]:
    if not file_raw:
        raise ValueError("请填写货盘 Excel 文件路径")
    path = _resolve_huopan_path(file_raw)
    if not path.is_file():
        raise ValueError(f"货盘文件不存在：{path}")
    wb = load_workbook(path, read_only=True, data_only=True)
    try:
        result_sheets = []
        for sheet_name in wb.sheetnames:
            ws = wb[sheet_name]
            preview_rows = []
            for r_idx, row in enumerate(ws.iter_rows(values_only=True)):
                if r_idx >= 5:
                    break
                preview_rows.append([("" if v is None else str(v))[:30] for v in row[:40]])
            result_sheets.append({"sheet": sheet_name, "preview": preview_rows,
                                  "columns": [get_column_letter(i + 1) for i in range(min(ws.max_column or 0, 40))],
                                  "max_column": ws.max_column or 0, "max_row": ws.max_row or 0})
        return {"file": str(path), "sheets": result_sheets}
    finally:
        wb.close()


def huopan_themes() -> dict[str, object]:
    cfg = load_huopan_config()
    active_id = cfg.get("active_id")
    board = next((b for b in cfg.get("boards", []) if b.get("id") == active_id), None)
    if board is None:
        return {"file":"", "board_name":"", "themes":[],
                "state":"not_configured", "message":"当前没有激活的货盘，请先导入货盘"}
    path = _resolve_huopan_path(str(board.get("file", "")))
    if not path.is_file():
        return {"file":str(path), "board_name":board.get("name"), "themes":[],
                "state":"not_configured", "message":"货盘文件不存在，请由管理员重新配置"}
    wb = load_workbook(path, read_only=True, data_only=True)
    themes = []
    try:
        for conf in board.get("sheets", []):
            sheet_name = str(conf.get("sheet", ""))
            label = str(conf.get("label", "")) or sheet_name
            col_letter = str(conf.get("kuan_col", "")).strip().upper()
            header_row = conf.get("header_row", 1)
            try:
                _, kuan_col_idx = huopan_column(col_letter)
                header_row = huopan_header_row(header_row)
                if sheet_name not in wb.sheetnames:
                    raise ValueError('Sheet 不存在')
                if kuan_col_idx > (wb[sheet_name].max_column or 0):
                    raise ValueError('指定列不存在')
                if header_row > (wb[sheet_name].max_row or 0):
                    raise ValueError('表头行号不存在')
            except ValueError as exc:
                themes.append({"key": sheet_name, "label": label, "sheet": sheet_name,
                               "count": 0, "models": [], "kuan_col": col_letter,
                               "header_row": header_row, "error": str(exc)})
                continue
            ws = wb[sheet_name]
            rows = ws.iter_rows(min_row=header_row + 1, min_col=kuan_col_idx,
                                max_col=kuan_col_idx, values_only=True)
            seen = []
            uniq = set()
            for row in rows:
                v = row[0]
                if v is None:
                    continue
                kuan = str(v).strip()
                if kuan and kuan not in uniq:
                    uniq.add(kuan)
                    seen.append(kuan)
            themes.append({"key": sheet_name, "label": label, "sheet": sheet_name,
                           "count": len(seen), "models": seen, "kuan_col": col_letter, "header_row": header_row})
    finally:
        wb.close()
    return {"file": str(path), "board_name": board.get("name"), "themes": themes}


def apply_vision_fields(row: dict[str, object]) -> None:
    """Use DeepSeek's structured visual fields unless a person already corrected them."""
    if row.get("metadata_saved"):
        return
    vision = row.get("vision")
    for field in ("image_type", "view", "detail_part", "composition", "tone"):
        row[field] = string(vision.get(field)).upper() if isinstance(vision, dict) else ""


def cached_auto_job() -> dict[str, object]:
    if AUTO_REVIEW_CACHE.is_file():
        try:
            job = json.loads(AUTO_REVIEW_CACHE.read_text(encoding="utf-8"))
            if (isinstance(job, dict) and job.get("state") == "complete" and
                    isinstance(job.get("rows"), list)):
                for key in ("images_dir", "product_file"):
                    if job.get(key):
                        checked_input(Path(job[key]))
                for row in job["rows"]:
                    if isinstance(row, dict):
                        apply_vision_fields(row)
                return job
        except (OSError, ValueError):
            pass
    return {"state": "idle", "done": 0, "total": 0,
            "message": "尚未运行自动匹配", "rows": []}


def successful_vision_by_hash(job: dict[str, object], provider: str = "deepseek",
                              model: str = "deepseek-flash") -> dict[str, dict[str, object]]:
    """Reuse only same-provider/model visual results for the same image content."""
    root = Path(string(job.get("images_dir")))
    rows = job.get("rows")
    if not root.is_dir() or not isinstance(rows, list):
        return {}
    result: dict[str, dict[str, object]] = {}
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("vision"), dict):
            continue
        vision = row["vision"]
        previous_provider = string(vision.get("provider")) or (
            "deepseek" if string(vision.get("model")) == "deepseek-flash" else "")
        if previous_provider != provider or string(vision.get("model")) != model:
            continue
        try:
            path = source_file(root, string(row.get("source_path")))
            result[sha256(path)] = dict(vision)
        except (OSError, ValueError):
            continue
    return result


def confirmed_match_by_hash(job: dict[str, object]) -> dict[str, dict[str, object]]:
    """Return only explicit human SKU decisions, keyed by image content."""
    root = Path(string(job.get("images_dir")))
    rows = job.get("rows")
    if not root.is_dir() or not isinstance(rows, list):
        return {}
    result: dict[str, dict[str, object]] = {}
    for row in rows:
        if not isinstance(row, dict) or not row.get("manual_match_confirmed"):
            continue
        try:
            result[sha256(source_file(root, string(row.get("source_path"))))] = {
                "sku": string(row.get("sku")),
                "no_product": bool(row.get("manual_no_product")),
            }
        except (OSError, ValueError):
            continue
    return result


def save_auto_job(job: dict[str, object]) -> None:
    """Atomically persist the completed matching review state."""
    DATA.mkdir(parents=True, exist_ok=True)
    temporary = AUTO_REVIEW_CACHE.with_suffix(".tmp")
    temporary.write_text(json.dumps(job, ensure_ascii=False), encoding="utf-8")
    os.replace(temporary, AUTO_REVIEW_CACHE)


def metadata_with_cached_vision(metadata: Path, images_dir: Path,
                                reference_database: Path | None = None) -> tuple[Path, int]:
    """Merge confirmed/cached visual fields into a build-only metadata copy.

    Older named-image folders may contain a naming preview produced before the
    visual analysis was confirmed.  source_path is the stable join key; the
    original preview and technical filenames remain untouched.
    """
    rows = read_manifest(metadata)
    references: list[dict[str, object]] = []
    for path in (DATA / "naming_preview.csv", DATA / "image_manifest.csv"):
        if path.is_file() and path.resolve() != metadata.resolve():
            try:
                references.extend(read_manifest(path))
            except (OSError, ValueError, csv.Error):
                pass
    cached_rows = cached_auto_job().get("rows") or []
    if isinstance(cached_rows, list):
        references.extend(item for item in cached_rows if isinstance(item, dict))
    references_by_source: dict[str, list[dict[str, object]]] = {}
    for item in references:
        key = string(item.get("source_path")).replace("\\", "/").casefold()
        if key:
            references_by_source.setdefault(key, []).append(item)
    historical_by_sha: dict[str, dict[str, set[str]]] = {}
    if reference_database and reference_database.is_file():
        try:
            with closing(sqlite3.connect(
                    f"file:{reference_database.resolve().as_posix()}?mode=ro", uri=True)) as connection:
                load_config(connection)
                records = connection.execute("SELECT sha256, metadata_json FROM images").fetchall()
            for digest, metadata_json in records:
                old = json.loads(metadata_json)
                fields = historical_by_sha.setdefault(digest, {
                    field: set() for field in VISUAL_METADATA_FIELDS
                })
                for field in VISUAL_METADATA_FIELDS:
                    value = string(old.get(field)).upper()
                    if value:
                        fields[field].add(value)
        except (OSError, ValueError, sqlite3.Error, json.JSONDecodeError):
            historical_by_sha = {}
    changed_rows = 0
    for row in rows:
        key = string(row.get("source_path")).replace("\\", "/").casefold()
        changed = False
        expected_sku = string(row.get("product_id"))
        for reference in references_by_source.get(key, []):
            reference_sku = string(reference.get("product_id") or reference.get("sku"))
            if expected_sku and reference_sku and expected_sku != reference_sku:
                continue
            vision = reference.get("vision") if isinstance(reference.get("vision"), dict) else {}
            for field in VISUAL_METADATA_FIELDS:
                if string(row.get(field)):
                    continue
                value = string(reference.get(field) or vision.get(field)).upper()
                if value:
                    row[field] = value
                    changed = True
        filename = string(row.get("proposed_filename") or row.get("filename"))
        image_path = images_dir / filename
        if filename and image_path.is_file():
            historical = historical_by_sha.get(sha256(image_path), {})
            for field in VISUAL_METADATA_FIELDS:
                values = historical.get(field, set())
                if not string(row.get(field)) and len(values) == 1:
                    row[field] = next(iter(values))
                    changed = True
        changed_rows += int(changed)
    if not changed_rows:
        return metadata, 0
    columns = list(rows[0]) if rows else []
    for field in VISUAL_METADATA_FIELDS:
        if field not in columns:
            columns.append(field)
    merged = DATA / f"vector_metadata_{datetime.now().strftime('%Y%m%d_%H%M%S')}_{uuid.uuid4().hex[:4]}.csv"
    write_csv(merged, columns, rows)
    return merged, changed_rows


def vector_database_options() -> list[dict[str, object]]:
    options = []
    for path in sorted(VECTOR_DIR.glob("images_*.sqlite"),
                       key=lambda item: item.stat().st_mtime, reverse=True):
        with closing(sqlite3.connect(f"file:{path.resolve().as_posix()}?mode=ro", uri=True)) as connection:
            count, mapped = connection.execute(
                "SELECT COUNT(*), COUNT(dam_asset_id) FROM images").fetchone()
        options.append({"name": path.name, "count": count, "mapped": mapped})
    return options


def vector_status(server: Workbench) -> dict[str, object]:
    with server.vector_job_lock:
        job = dict(server.vector_job)
    database = selected_vector_db(server)
    details: dict[str, object] = {"database": "", "count": 0, "mapped": 0, "ready": False,
                                  "model_dir": "", "dimension": 0}
    if database:
        with sqlite3.connect(f"file:{database.resolve().as_posix()}?mode=ro", uri=True) as connection:
            config = load_config(connection)
            count, mapped = connection.execute("SELECT COUNT(*), COUNT(dam_asset_id) FROM images").fetchone()
        details = {"database": str(database), "count": count, "mapped": mapped,
                   "ready": count > 0 and count == mapped,
                   "model_dir": config["model_path_at_build"], "dimension": int(config["dimension"])}
    return {"job": job, "index": details, "databases": vector_database_options()}


def vector_filter_options(database: Path) -> dict[str, object]:
    """List confirmed metadata values available in the active image index."""
    values: dict[str, set[str]] = {"colors": set(), "categories": set(), "seasons": set(),
                                   "views": set()}
    with closing(sqlite3.connect(f"file:{database.resolve().as_posix()}?mode=ro", uri=True)) as connection:
        load_config(connection)
        for (metadata_json,) in connection.execute("SELECT metadata_json FROM images"):
            metadata = json.loads(metadata_json)
            for key, column in (("colors", "color"), ("categories", "category")):
                value = metadata.get(column)
                if isinstance(value, str) and value.strip():
                    values[key].add(value.strip())
            view = metadata.get("view")
            if isinstance(view, str) and view.strip():
                values["views"].add(view.strip())
            seasons = metadata.get("season", [])
            for season in seasons if isinstance(seasons, list) else [seasons]:
                if isinstance(season, str) and season.strip():
                    values["seasons"].add(season.strip())
    return {"database": str(database), **{
        key: sorted(items, key=str.casefold) for key, items in values.items()
    }}


def strict_product_filter(query, explicit, metadata_rows):
    """Product identity queries must never borrow another product's image."""
    code = query.strip().upper()
    indexed_skus = {string(row.get('product_id')).upper() for row in metadata_rows
                    if string(row.get('product_id'))}

    def related_skus(base_codes):
        # A board's base style code covers its numbered SKU variants only.
        # Never use a loose prefix: A100 must not match A1009 or A100X.
        matches = set(base_codes)
        for base in base_codes:
            pattern = re.compile(re.escape(base) + r'-[0-9]+')
            matches.update(sku for sku in indexed_skus if pattern.fullmatch(sku))
        return sorted(matches)

    catalog_skus = set()
    if CATALOG_DB.is_file():
        with closing(sqlite3.connect(f"file:{CATALOG_DB.resolve().as_posix()}?mode=ro", uri=True)) as db:
            for sku, raw in db.execute('SELECT sku,data FROM products WHERE present=1'):
                item = json.loads(raw)
                if (code == string(item.get('name')).upper() or
                        re.search(r'(?<![A-Z0-9])' + re.escape(sku.upper()) + r'(?![A-Z0-9])', code)):
                    catalog_skus.add(sku.upper())
    if catalog_skus:
        return {'product_id': related_skus(catalog_skus)}
    if explicit or (re.fullmatch(r'[A-Z0-9][A-Z0-9._/-]*', code) and re.search(r'\d', code)):
        for field in ('product_id', 'product_model'):
            if any(string(row.get(field)).upper() == code for row in metadata_rows):
                return {field: related_skus({code}) if field == 'product_id' else [code]}
        return {'product_id': related_skus({code})}
    return None


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: object) -> None:
        """Keep request logging independent from an interactive terminal.

        The workbench is normally launched with pythonw.exe so it can remain
        available after the starter window closes.  pythonw has no stderr;
        BaseHTTPRequestHandler would then abort a response while trying to
        print its access log.  Write a bounded local text log instead.
        """
        try:
            LOG_DIR.mkdir(parents=True, exist_ok=True)
            line = f"{datetime.now().isoformat(timespec='seconds')} {self.client_address[0]} {format % args}\n"
            with ACCESS_LOG.open("a", encoding="utf-8") as handle:
                handle.write(line)
        except (OSError, TypeError):
            pass

    server: Workbench

    def _authorized(self) -> bool:
        if self.headers.get("X-Workbench-Token") != self.server.token:
            self._error("页面会话已失效，请刷新", 403)
            return False
        origin = self.headers.get("Origin")
        if self.server.listen_host == "0.0.0.0":
            return True
        allowed = {f"http://127.0.0.1:{self.server.server_port}",
                   f"http://localhost:{self.server.server_port}"}
        if self.server.access.core:
            allowed.add(self.server.access.core.public_origin)
        if origin and origin not in allowed:
            self._error("请求来源无效", 403)
            return False
        return True

    def _json(self, payload: object, status: int = 200) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _error(self, message: str, status: int = 400) -> None:
        self._json({"error": message}, status)

    def do_GET(self) -> None:  # noqa: N802
        if self.server.gateway and self.server.access.handle(self):
            return
        if urlsplit(self.path).path == '/api/admin/library-status':
            from library_status import library_status
            try:
                root = self.server.gateway.registry.root if self.server.gateway else DATA
                self._json(library_status(root))
            except (OSError, ValueError, sqlite3.Error):
                self._error('读取品牌向量库状态失败', 503)
            return
        if self.server.gateway and self.server.gateway.dispatch(self):
            return
        url = urlsplit(self.path)
        try:
            if url.path == "/api/dam/folders":
                self._json({"folder_ids": current_brand()["folder_ids"]} if current_brand()
                           else dam_folder_settings.status(self._dam_module()))
                return
            if url.path == "/api/catalog/status":
                with self.server.catalog_lock:
                    job = dict(self.server.catalog_job)
                self._json({**product_catalog.status(CATALOG_DB), "job": job})
                return
            if url.path == "/api/catalog/detail":
                query = parse_qs(url.query)
                self._json(product_catalog.detail(CATALOG_DB, query.get("version", [""])[0],
                                                  query.get("kind", [""])[0], int(query.get("page", ["0"])[0])))
                return
            if url.path == "/api/config":
                remembered = cached_auto_job()
                remembered_images = Path(string(remembered.get("images_dir")))
                remembered_products = Path(string(remembered.get("product_file")))
                resume = remembered_images.is_dir() and remembered_products.is_file()
                self._json({
                    "token": self.server.token,
                    "images_dir": str(remembered_images if resume else DEFAULT_IMAGES),
                    "product_file": str(remembered_products if resume else DEFAULT_WORKBOOK),
                    "data_dir": str(DATA),
                    "brand": current_brand(),
                    "has_input": resume or (DEFAULT_IMAGES.is_dir() and DEFAULT_WORKBOOK.is_file()),
                    "brand_profile": str(DATA / "brand_profile.json"),
                    "named_images_dir": str(latest_named_dir() or ""),
                    "model_dir": str(DEFAULT_MODEL),
                    "vision_providers": vision_provider_options(),
                    "vision_selection": {
                        "provider": string(remembered.get("vision_provider")) or "deepseek",
                        "model": string(remembered.get("vision_model")),
                    },
                })
                return
            if url.path == "/api/huopan/themes":
                self._json(huopan_themes())
                return
            if url.path == "/api/huopan/boards":
                self._json(huopan_boards())
                return
            if url.path == "/api/vector/status":
                self._json(vector_status(self.server))
                return
            if url.path == "/api/price/status":
                self._json(price_status(PRICE_DB))
                return
            if url.path == "/api/vector/filters":
                database = selected_vector_db(self.server)
                self._json(vector_filter_options(database) if database else {
                    "database": "", "colors": [], "categories": [], "seasons": [], "views": [],
                })
                return
            if url.path == "/api/auto/status":
                with self.server.auto_job_lock:
                    self._json(dict(self.server.auto_job))
                return
            if url.path == "/api/brand/status":
                with self.server.brand_job_lock:
                    self._json(dict(self.server.brand_job))
                return
            if url.path == "/api/brand/latest":
                self._json({"batch": latest_brand_review()})
                return
            if url.path == "/api/brand/results":
                query = parse_qs(url.query)
                batch = query.get("batch", [""])[0]
                page = int(query.get("page", ["0"])[0])
                term = query.get("q", [""])[0]
                self._json(brand_review_results(batch, page, term))
                return
            if url.path == "/api/brand/image":
                query = parse_qs(url.query)
                body, content_type = brand_review_image(
                    query.get("batch", [""])[0],
                    query.get("source", [""])[0],
                    query.get("full", [""])[0] == "1",
                )
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", content_type)
                self.send_header("Cache-Control", "private, max-age=3600")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if url.path == "/api/brand/audit":
                batch = parse_qs(url.query).get("batch", [""])[0]
                body = (brand_batch_dir(batch) / "audit.csv").read_bytes()
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "text/csv; charset=utf-8")
                self.send_header("Content-Disposition", 'attachment; filename="brand_audit.csv"')
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if url.path == "/api/brand/vision/audit":
                batch = parse_qs(url.query).get("batch", [""])[0]
                body = (brand_batch_dir(batch) / "vision_audit.csv").read_bytes()
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "text/csv; charset=utf-8")
                self.send_header("Content-Disposition", 'attachment; filename="brand_vision_audit.csv"')
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if url.path == "/api/vector/image":
                database = selected_vector_db(self.server)
                if database is None:
                    raise ValueError("向量库不存在")
                filename = parse_qs(url.query).get("filename", [""])[0]
                if not filename or Path(filename).name != filename:
                    raise ValueError("图片名称无效")
                bodies = self._dam_image_bytes(database, [filename])
                body = bodies[filename]
                with Image.open(io.BytesIO(body)) as picture:
                    mime = Image.MIME.get(picture.format, "application/octet-stream")
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", mime)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if url.path == "/api/dam/template":
                database = selected_vector_db(self.server)
                if database is None:
                    raise ValueError("请先建立图片向量库")
                with sqlite3.connect(f"file:{database.resolve().as_posix()}?mode=ro", uri=True) as connection:
                    records = connection.execute("SELECT filename, dam_asset_id FROM images ORDER BY filename").fetchall()
                buffer = io.StringIO()
                writer = csv.writer(buffer)
                writer.writerow(["technical_filename", "dam_asset_id"])
                writer.writerows((filename, asset_id or "") for filename, asset_id in records)
                body = ("\ufeff" + buffer.getvalue()).encode("utf-8")
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "text/csv; charset=utf-8")
                self.send_header("Content-Disposition", 'attachment; filename="dam_id_template.csv"')
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if url.path == "/api/dam/items":
                database = selected_vector_db(self.server)
                if database is None:
                    raise ValueError("请先建立图片向量库")
                with sqlite3.connect(f"file:{database.resolve().as_posix()}?mode=ro", uri=True) as connection:
                    rows = connection.execute(
                        "SELECT filename, dam_asset_id FROM images ORDER BY filename"
                    ).fetchall()
                self._json({"database": str(database), "items": [
                    {"filename": filename, "dam_asset_id": asset_id or ""}
                    for filename, asset_id in rows
                ]})
                return
            if url.path.startswith("/dam/"):
                self._dam_get(url)
                return
            if url.path == "/api/image":
                source = parse_qs(url.query).get("source", [""])[0]
                with self.server.lock:
                    root = self.server.image_root
                path = source_file(root, source)
                body = path.read_bytes()
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", mimetypes.guess_type(path.name)[0] or "application/octet-stream")
                self.send_header("Cache-Control", "private, max-age=3600")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if url.path == "/admin":
                self.send_response(HTTPStatus.TEMPORARY_REDIRECT)
                self.send_header("Location", "/admin/" + ("?" + url.query if url.query else ""))
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            route = ("library-status.html" if url.path == "/admin/vector-status/" else
                     "index.html" if url.path == "/admin/" else (url.path.lstrip("/") or "index.html"))
            path = (STATIC / route).resolve()
            if not path.is_relative_to(STATIC.resolve()) or not path.is_file():
                self.send_error(HTTPStatus.NOT_FOUND)
                return
            body = path.read_bytes()
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", mimetypes.guess_type(path.name)[0] or "application/octet-stream")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (OSError, ValueError) as exc:
            self._error(str(exc), 404)

    def do_POST(self) -> None:  # noqa: N802
        if self.server.gateway and self.server.access.handle(self):
            return
        if self.server.gateway and self.server.gateway.dispatch(self):
            return
        if not self._authorized():
            return
        if urlsplit(self.path).path.startswith("/dam/"):
            self._dam_post(urlsplit(self.path).path)
            return
        if urlsplit(self.path).path == "/api/vector/image-search":
            self._image_search()
            return
        if not self.headers.get("Content-Type", "").startswith("application/json"):
            self._error("需要 JSON 请求")
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length < 1 or length > MAX_BODY:
                raise ValueError("请求数据大小无效")
            data = json.loads(self.rfile.read(length))
            if not isinstance(data, dict):
                raise ValueError("请求体必须是 JSON 对象")
            for field in ("path", "images_dir", "product_file", "profile_path", "download_map", "metadata_file", "model_dir"):
                if string(data.get(field)):
                    checked_input(Path(string(data[field])))
            route = urlsplit(self.path).path
            with self.server.catalog_lock:
                if self.server.catalog_job.get("state") == "running" and route in {
                    "/api/catalog/confirm", "/api/catalog/run", "/api/vector/build", "/api/vector/select",
                    "/api/vector/metadata/confirm", "/api/dam/attach", "/api/dam/push", "/api/price/import"}:
                    raise ValueError("大表增量更新正在执行，请等待完成")
            if route in {"/api/collage/export", "/api/collage/save", "/api/wireframe/save", "/api/collage/download", "/api/wireframe/download", "/api/product-list/preview", "/api/product-list/download"}:
                from collage_export import export_collage, save_collage
                brand = current_brand()
                if not brand:
                    raise ValueError("请先选择已登记的品牌")
                source = DEFAULT_WORKBOOK
                if not source.is_file() and CATALOG_DB.is_file():
                    with closing(sqlite3.connect(f"file:{CATALOG_DB.resolve().as_posix()}?mode=ro", uri=True)) as db:
                        version = db.execute("SELECT v.file FROM versions v JOIN settings s ON s.value=v.id WHERE s.key='active_version'").fetchone()
                        if version:
                            source = checked_input(Path(version[0]))
                def product_list_dam_urls(asset_ids):
                    module = self._dam_module()
                    client = module.DamClient(module.load_config())
                    urls = {}
                    for start in range(0, len(asset_ids), 50):
                        refreshed = client.refresh_urls([int(asset) for asset in asset_ids[start:start+50]], thumbnail_height=480)
                        urls.update(dam_image_urls_by_id(refreshed))
                    return urls
                image_loader = lambda names: self._dam_image_bytes(selected_vector_db(self.server), names)
                if route == "/api/product-list/preview":
                    from product_list import preview_product_list
                    base_url = "http://" + self.headers.get("Host", "127.0.0.1:8766")
                    self._json(preview_product_list(data, selected_vector_db(self.server), source, brand, base_url, product_list_dam_urls))
                    return
                if route in {"/api/collage/download", "/api/wireframe/download", "/api/product-list/download"}:
                    if route == "/api/product-list/download":
                        from product_list import build_product_list_file
                        files = build_product_list_file(data, selected_vector_db(self.server), product_list_dam_urls)
                        label = "商品清单"
                    elif route == "/api/collage/download":
                        from collage_export import build_collage_files
                        files = build_collage_files(data, selected_vector_db(self.server), source, brand, image_loader)
                        label = "拼图"
                    else:
                        from wireframe_export import build_wireframe_files
                        files = build_wireframe_files(data, selected_vector_db(self.server), source, brand, image_loader)
                        files = {name: body for name, body in files.items() if name.endswith(".xlsx")}
                        label = "线框"
                    folder = label + "_" + brand["code"] + "_" + datetime.now().strftime("%Y%m%d_%H%M%S") + "_" + secrets.token_hex(3)
                    self._json({"folder": folder, "files": [
                        {"name": name, "type": "image/png" if name.endswith(".png") else "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                         "content": base64.b64encode(body).decode("ascii")}
                        for name, body in files.items()]})
                    return
                if route == "/api/wireframe/save":
                    from wireframe_export import save_wireframe
                    self._json(save_wireframe(data, selected_vector_db(self.server), source, brand, image_loader))
                    return
                if route == "/api/collage/save":
                    self._json(save_collage(data, selected_vector_db(self.server), source, brand, image_loader))
                    return
                body = export_collage(data, selected_vector_db(self.server), source, brand, image_loader)
                self.send_response(200)
                self.send_header("Content-Type", "application/zip")
                self.send_header("Content-Disposition", 'attachment; filename="collage.zip"')
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if route == "/api/dam/folders/add":
                if not isinstance(data, dict):
                    raise ValueError("请求体必须是 JSON 对象")
                self._json(_BRAND_CONTEXT["registry"].add_pool(current_brand()["code"], data.get("folder_id"), dam_control)
                           if current_brand() else dam_folder_settings.add(self._dam_module(), data.get("folder_id")))
                return
            if route == "/api/catalog/confirm":
                with self.server.catalog_lock:
                    self._json(product_catalog.confirm(CATALOG_DB, string(data.get("version_id"))))
                return
            if route == "/api/catalog/run":
                self._catalog_run(data)
                return
            if route == "/api/load":
                self._load(data)
            elif route == "/api/brand/check":
                self._brand_check(data)
            elif route == "/api/brand/copy":
                self._brand_copy(data)
            elif route == "/api/brand/vision/start":
                self._brand_vision_start(data)
            elif route in {"/api/preview", "/api/copy"}:
                self._prepare(data, copy=route == "/api/copy")
            elif route == "/api/upload/start":
                self._upload_start()
            elif route == "/api/upload/finish":
                self._upload_finish(data)
            elif route == "/api/vector/build":
                self._vector_build(data)
            elif route == "/api/auto/start":
                self._auto_start(data)
            elif route == "/api/auto/confirm":
                self._auto_confirm(data)
            elif route == "/api/vector/search":
                self._vector_search(data)
            elif route == "/api/price/import":
                source = Path(string(data.get("path"))).expanduser().resolve()
                self._json({"import": import_price_file(
                    PRICE_DB, source, activity_name=string(data.get("activity_name"))),
                            "status": price_status(PRICE_DB)})
            elif route == "/api/huopan/boards/active":
                self._json(huopan_set_active(string(data.get("board_id"))))
            elif route == "/api/huopan/boards/inspect":
                self._json(huopan_inspect_board(string(data.get("board_id"))))
            elif route == "/api/huopan/boards/update":
                with self.server.lock:
                    self._json(huopan_update_board(data))
            elif route == "/api/huopan/boards/add":
                self._json(huopan_add_board(data))
            elif route == "/api/huopan/boards/delete":
                self._json(huopan_delete_board(string(data.get("board_id"))))
            elif route == "/api/huopan/inspect":
                self._json(huopan_inspect_workbook(string(data.get("file", ""))))
            elif route == "/api/vector/select":
                self._vector_select(data)
            elif route == "/api/vector/metadata/confirm":
                self._vector_metadata_confirm(data)
            elif route == "/api/dam/attach":
                self._dam_attach(data)
            elif route == "/api/dam/push":
                self._dam_push(data)
            else:
                self._error("未知操作", 404)
        except Exception as exc:
            self._error(str(exc))

    def do_PUT(self) -> None:  # noqa: N802
        if self.server.gateway and self.server.access.handle(self):
            return
        if self.server.gateway and self.server.gateway.dispatch(self):
            return
        if not self._authorized():
            return
        try:
            route = urlsplit(self.path).path
            with self.server.catalog_lock:
                if self.server.catalog_job.get("state") == "running" and route in {"/api/price/file", "/api/dam/file"}:
                    raise ValueError("大表增量更新正在执行，请等待完成后导入价格或 DAM 对照表")
            if route == "/api/catalog/file":
                self._catalog_upload()
                return
            if route == "/api/huopan/file":
                params = parse_qs(urlsplit(self.path).query)
                name = Path(params.get("name", [""])[0]).name
                extension = Path(name).suffix.lower()
                if extension not in {".xlsx", ".xlsm"} or name.startswith("~$"):
                    raise ValueError("货盘请使用 XLSX 或 XLSM 文件")
                length = int(self.headers.get("Content-Length", "0"))
                if length < 1 or length > MAX_BODY:
                    raise ValueError("货盘 Excel 必须在 50 MB 以内")
                imports_dir = DATA / "huopan_imports"
                imports_dir.mkdir(parents=True, exist_ok=True)
                source = imports_dir / f"{uuid.uuid4().hex}{extension}"
                try:
                    with source.open("wb") as handle:
                        remaining = length
                        while remaining:
                            block = self.rfile.read(min(1024 * 1024, remaining))
                            if not block:
                                raise ValueError("货盘上传中断")
                            handle.write(block)
                            remaining -= len(block)
                    result = huopan_inspect_workbook(str(source))
                except Exception as exc:
                    source.unlink(missing_ok=True)
                    raise ValueError("货盘 Excel 读取失败，请检查文件格式或文件是否损坏") from exc
                self._json({**result, "name": Path(name).stem})
                return
            if route == "/api/price/file":
                params = parse_qs(urlsplit(self.path).query)
                name = params.get("name", [""])[0]
                activity_name = params.get("activity", [""])[0]
                extension = Path(name).suffix.lower()
                if extension not in {".csv", ".xlsx"}:
                    raise ValueError("价格表请使用 CSV 或 XLSX")
                length = int(self.headers.get("Content-Length", "0"))
                if length < 1 or length > 20 * 1024 * 1024:
                    raise ValueError("价格表必须在 20 MB 以内")
                imports_dir = DATA / "price_imports"
                imports_dir.mkdir(parents=True, exist_ok=True)
                source = imports_dir / f"prices_{datetime.now().strftime('%Y%m%d_%H%M%S')}_{uuid.uuid4().hex[:4]}{extension}"
                with source.open("wb") as handle:
                    remaining = length
                    while remaining:
                        block = self.rfile.read(min(1024 * 1024, remaining))
                        if not block:
                            raise ValueError("价格表上传中断")
                        handle.write(block)
                        remaining -= len(block)
                self._json({"import": import_price_file(
                    PRICE_DB, source, Path(name).name, activity_name),
                            "status": price_status(PRICE_DB)})
                return
            if route == "/api/dam/file":
                database = selected_vector_db(self.server)
                if database is None:
                    raise ValueError("请先建立图片向量库")
                name = parse_qs(urlsplit(self.path).query).get("name", [""])[0]
                extension = Path(name).suffix.lower()
                if extension not in {".csv", ".xlsx"}:
                    raise ValueError("DAM ID 对照表请使用 CSV 或 XLSX")
                length = int(self.headers.get("Content-Length", "0"))
                if length < 1 or length > 20 * 1024 * 1024:
                    raise ValueError("DAM ID 对照表必须在 20 MB 以内")
                DATA.mkdir(parents=True, exist_ok=True)
                map_file = DATA / f"dam_id_import_{datetime.now().strftime('%Y%m%d_%H%M%S')}_{uuid.uuid4().hex[:4]}{extension}"
                with map_file.open("wb") as handle:
                    remaining = length
                    while remaining:
                        block = self.rfile.read(min(1024 * 1024, remaining))
                        if not block:
                            raise ValueError("对照表上传中断")
                        handle.write(block)
                        remaining -= len(block)
                attach_dam_ids(database, map_file, require_all=False)
                self._json(vector_status(self.server))
                return
            if route != "/api/upload/file":
                self._error("未知操作", 404)
                return
            query = parse_qs(urlsplit(self.path).query)
            batch = query.get("batch", [""])[0]
            kind = query.get("kind", [""])[0]
            filename = query.get("path", [""])[0].replace("\\", "/")
            if not batch or not batch.isascii() or not batch.replace("_", "").isalnum():
                raise ValueError("上传批次无效")
            batch_dir = DATA / "uploads" / batch
            if not batch_dir.is_dir():
                raise ValueError("上传批次不存在")
            if kind == "workbook":
                if Path(filename).suffix.lower() != ".xlsx":
                    raise ValueError("产品信息需要 .xlsx 文件")
                destination = batch_dir / "products.xlsx"
            elif kind == "image":
                relative = Path(filename)
                if relative.is_absolute() or not relative.parts or ".." in relative.parts:
                    raise ValueError("图片相对路径无效")
                if relative.suffix.lower() not in IMAGE_EXTENSIONS:
                    raise ValueError("只接受 JPG/JPEG/PNG 图片")
                destination = (batch_dir / "images" / relative).resolve()
                if not destination.is_relative_to((batch_dir / "images").resolve()):
                    raise ValueError("图片路径超出上传目录")
            else:
                raise ValueError("上传类型无效")
            length = int(self.headers.get("Content-Length", "0"))
            if length < 1 or length > MAX_UPLOAD_FILE:
                raise ValueError("单个文件必须在 100 MB 以内")
            if destination.exists():
                raise ValueError(f"批次中已有同名文件：{filename}")
            destination.parent.mkdir(parents=True, exist_ok=True)
            temporary = destination.with_name(destination.name + ".uploading")
            try:
                with temporary.open("wb") as handle:
                    remaining = length
                    while remaining:
                        block = self.rfile.read(min(1024 * 1024, remaining))
                        if not block:
                            raise ValueError("上传中断")
                        handle.write(block)
                        remaining -= len(block)
                os.replace(temporary, destination)
            finally:
                temporary.unlink(missing_ok=True)
            self._json({"saved": str(destination)})
        except (OSError, ValueError, sqlite3.Error) as exc:
            self._error(str(exc))

    def _catalog_upload(self) -> None:
        with self.server.catalog_lock:
            if self.server.catalog_job.get("state") == "running":
                raise ValueError("大表增量更新正在执行，请等待完成")
        name = Path(parse_qs(urlsplit(self.path).query).get("name", [""])[0]).name
        if Path(name).suffix.lower() != ".xlsx":
            raise ValueError("商品大表需要 .xlsx 文件")
        length = int(self.headers.get("Content-Length", "0"))
        if not 0 < length <= MAX_BODY:
            raise ValueError("商品大表必须在 50 MB 以内")
        CATALOG_DIR.mkdir(parents=True, exist_ok=True)
        source = CATALOG_DIR / f"{uuid.uuid4().hex}.xlsx"
        try:
            with source.open("wb") as handle:
                remaining = length
                while remaining:
                    block = self.rfile.read(min(1024 * 1024, remaining))
                    if not block:
                        raise ValueError("商品大表上传中断")
                    handle.write(block)
                    remaining -= len(block)
            with self.server.catalog_lock:
                result = product_catalog.preview(CATALOG_DB, source, name, brand=current_brand())
        except Exception as exc:
            source.unlink(missing_ok=True)
            raise ValueError(f"大表校验失败：{exc}") from exc
        self._json(result)

    def _catalog_run(self, data: dict[str, object]) -> None:
        version = string(data.get("version_id"))
        database = selected_vector_db(self.server)
        upload = None
        folder_id = int(data.get("folder_id") or 0)
        if data.get("upload"):
            if folder_id <= 0:
                raise ValueError("请先选择 DAM 目标图池")
            module = self._dam_module()
            config = module.load_config()
            module.ControlHandler._require_write(config, "UPLOAD", "UPLOAD")
            module.ControlHandler._require_allowed(folder_id, config.get("allowed_folder_ids", []),
                                                  "上传目标不在本机允许的专属图池白名单中")
            client = module.DamClient(config)
            def upload(path):
                result = client.upload_file(folder_id, checked_input(path), path.name)
                asset = result.get("asset") or {}
                return asset.get("id") or asset.get("assetId") or ""
        with self.server.catalog_lock:
            if self.server.catalog_job.get("state") == "running":
                raise ValueError("大表增量更新正在执行")
            with product_catalog.connection(CATALOG_DB) as db:
                if product_catalog.latest_id(db) != version:
                    raise ValueError("请先确认当前大表更新")
                check_catalog_sources(db, version, database)
            if self.server.vector_job.get("state") == "running":
                raise ValueError("图片向量建库正在运行，请等待完成")
            self.server.catalog_job = {"state": "running", "done": 0, "total": 0,
                                       "message": "正在比较现有资产并保存索引快照", "version_id": version}
        def progress(done, total, message):
            with self.server.catalog_lock:
                self.server.catalog_job.update(done=done, total=total, message=message)
        def worker():
            try:
                result = product_catalog.process(CATALOG_DB, database, PRICE_DB, version, CATALOG_DIR,
                                                 named_dirs=sorted(DATA.glob("named_images_*")),
                                                 upload=upload, progress=progress,
                                                 retry_unknown=bool(data.get("retry_unknown")),
                                                 recheck_sources=bool(data.get("recheck_sources")))
                needs_attention = any(item["state"] != "complete" for item in result["tasks"]) or any(
                    item["state"] != "complete" for item in result["steps"])
                with self.server.catalog_lock:
                    self.server.catalog_job.update(state="needs_attention" if needs_attention else "complete",
                                                   message="增量处理结束，请查看待处理清单" if needs_attention else "增量更新完成")
                self.server.semantic_matcher_key = None
            except Exception as exc:
                with self.server.catalog_lock:
                    self.server.catalog_job.update(state="failed", message=str(exc))
        threading.Thread(target=worker, name="catalog-incremental-update", daemon=True).start()
        self._json({"started": True, "version_id": version})

    def _upload_start(self) -> None:
        batch = datetime.now().strftime("%Y%m%d_%H%M%S") + "_" + secrets.token_hex(3)
        batch_dir = DATA / "uploads" / batch
        (batch_dir / "images").mkdir(parents=True, exist_ok=False)
        self._json({"batch": batch, "images_dir": str(batch_dir / "images"),
                    "product_file": str(batch_dir / "products.xlsx")})

    def _upload_finish(self, data: dict[str, object]) -> None:
        batch = string(data.get("batch"))
        if not batch or not batch.isascii() or not batch.replace("_", "").isalnum():
            raise ValueError("上传批次无效")
        batch_dir = DATA / "uploads" / batch
        images_dir = batch_dir / "images"
        product_file = batch_dir / "products.xlsx"
        images = scan_images(images_dir)
        products = read_products(product_file)
        self._json({"images_dir": str(images_dir), "product_file": str(product_file),
                    "images": len(images), "products": len(products)})

    def _load(self, data: dict[str, object]) -> None:
        root = Path(string(data.get("images_dir"))).expanduser().resolve()
        workbook = Path(string(data.get("product_file"))).expanduser().resolve()
        products = read_products(workbook)
        images = scan_images(root)
        rows = [{"source_path": source, "sku": "", "image_type": "", "view": "",
                 "sequence": "", "note": "", "match_status": "待匹配"} for source in images]
        with self.server.lock:
            self.server.image_root = root
        self._json({"products": products, "images": rows})

    def _auto_start(self, data: dict[str, object]) -> None:
        root = Path(string(data.get("images_dir"))).expanduser().resolve()
        workbook = Path(string(data.get("product_file"))).expanduser().resolve()
        model_raw = string(data.get("model_dir"))
        model_dir = Path(model_raw).expanduser().resolve() if model_raw else None
        use_visual_model = bool(model_dir and model_dir.is_dir())
        use_vision = data.get("use_vision") is True
        vision_config = resolve_vision_config(
            string(data.get("vision_provider")) or "deepseek",
            string(data.get("vision_model")))
        if use_vision and not os.environ.get(vision_config["key_env"], "").strip():
            raise ValueError(f"未设置 {vision_config['key_env']}；"
                             "请在启动网页服务的环境中配置后重启")
        images = scan_images(root)
        products = read_products(workbook)
        with self.server.lock:
            self.server.image_root = root
        previous_job = cached_auto_job()
        prior_vision = successful_vision_by_hash(
            previous_job, vision_config["provider"], vision_config["model"])
        prior_confirmations = confirmed_match_by_hash(previous_job)
        total_steps = len(images) * (2 if use_vision else 1)
        with self.server.auto_job_lock:
            if self.server.auto_job.get("state") == "running":
                raise ValueError("批量匹配正在运行")
            self.server.auto_job = {"state": "running", "done": 0, "total": total_steps,
                                    "message": "正在准备批量匹配", "rows": [],
                                    "images_dir": str(root), "product_file": str(workbook),
                                    "vision_enabled": use_vision,
                                    "vision_provider": vision_config["provider"],
                                    "vision_model": vision_config["model"]}

        def update(done: int, total: int, filename: str) -> None:
            with self.server.auto_job_lock:
                self.server.auto_job.update(done=done, total=total_steps,
                                            message=f"CLIP 已处理：{filename}")

        def worker() -> None:
            try:
                encoder = LocalImageTextEncoder(model_dir) if use_visual_model else None
                name_index = build_name_index(products) if use_vision else None
                rows = auto_assign(root, images, products, encoder=encoder, progress=update)
                vision_ok = 0
                vision_reused = 0
                vision_failed = 0
                if use_vision:
                    for position, row in enumerate(rows, 1):
                        source = source_file(root, str(row["source_path"]))
                        try:
                            row["vision"] = analyze_image(
                                source, vision_config["provider"], vision_config["model"])
                            apply_vision_fields(row)
                            apply_technology_evidence(row, products)
                            apply_ocr_name_evidence(row, products, name_index, encoder, root)
                            apply_vision_color_evidence(row, products)
                            vision_ok += 1
                        except (OSError, ValueError) as exc:
                            prior = prior_vision.get(sha256(source))
                            if prior:
                                row["vision"] = prior
                                row["vision_reused"] = True
                                row["vision_error"] = str(exc)
                                apply_vision_fields(row)
                                apply_technology_evidence(row, products)
                                apply_ocr_name_evidence(row, products, name_index, encoder, root)
                                apply_vision_color_evidence(row, products)
                                vision_reused += 1
                            else:
                                row["vision_error"] = str(exc)
                                vision_failed += 1
                        with self.server.auto_job_lock:
                            self.server.auto_job.update(
                                done=len(images) + position, total=total_steps,
                                message=f"{vision_config['label']} 已处理：{row['source_path']}")
                known_skus = {string(product.get("sku")) for product in products}
                for row in rows:
                    decision = prior_confirmations.get(sha256(source_file(root, string(row["source_path"]))))
                    if not decision:
                        continue
                    if decision["no_product"]:
                        row.update(sku="", sequence="", match_status="无对应产品",
                                   match_method="复用人工确认：Excel 无对应产品",
                                   reason="Excel 中没有对应产品", review_resolved=True,
                                   manual_match_confirmed=True, manual_no_product=True)
                    elif decision["sku"] in known_skus:
                        row.update(sku=decision["sku"], sequence="", match_status="人工确认",
                                   match_method="复用人工确认 SKU", reason="", review_resolved=True,
                                   manual_match_confirmed=True, manual_no_product=False)
            except Exception as exc:
                with self.server.auto_job_lock:
                    self.server.auto_job.update(state="failed", message=str(exc))
            else:
                matched = sum(bool(row["sku"]) for row in rows)
                summary = f"自动匹配 {matched} / {len(rows)} 张"
                summary += "；使用了视觉模型" if use_visual_model else "；视觉模型尚未就位"
                if use_vision:
                    summary += (f"；{vision_config['label']} {vision_config['model']} "
                                f"新识别 {vision_ok} 张、复用缓存 {vision_reused} 张、"
                                f"未完成 {vision_failed} 张")
                with self.server.auto_job_lock:
                    self.server.auto_job.update(state="complete", rows=rows,
                                                message=summary)
                    cached = dict(self.server.auto_job)
                save_auto_job(cached)

        threading.Thread(target=worker, name="image-auto-match", daemon=True).start()
        self._json({"started": True, "total": total_steps})

    def _auto_confirm(self, data: dict[str, object]) -> None:
        """Save a person's decision for the same image across later reruns."""
        source = string(data.get("source_path"))
        sku = string(data.get("sku"))
        no_product = data.get("no_product") is True
        if not source or (not sku and not no_product) or (sku and no_product):
            raise ValueError("人工确认内容无效")
        with self.server.auto_job_lock:
            job = self.server.auto_job
            rows = job.get("rows")
            if job.get("state") != "complete" or not isinstance(rows, list):
                raise ValueError("请先完成一次自动匹配")
            row = next((item for item in rows if isinstance(item, dict) and
                        string(item.get("source_path")) == source), None)
            if row is None:
                raise ValueError("未找到待确认图片")
            if sku:
                workbook = Path(string(job.get("product_file")))
                if sku not in {string(product.get("sku")) for product in read_products(workbook)}:
                    raise ValueError("SKU 不在当前 Excel 中")
                row.update(sku=sku, sequence="", match_status="人工确认",
                           match_method="人工确认 SKU", reason="", review_resolved=True,
                           manual_match_confirmed=True, manual_no_product=False)
            else:
                row.update(sku="", sequence="", match_status="无对应产品",
                           match_method="人工标记", reason="Excel 中没有对应产品",
                           review_resolved=True, manual_match_confirmed=True,
                           manual_no_product=True)
            cached = dict(job)
        save_auto_job(cached)
        self._json({"row": row})

    def _brand_check(self, data: dict[str, object]) -> None:
        profile = Path(string(data.get("profile_path"))).expanduser().resolve()
        products = Path(string(data.get("product_file"))).expanduser().resolve()
        images = Path(string(data.get("images_dir"))).expanduser().resolve()
        map_name = string(data.get("download_map"))
        download_map = Path(map_name).expanduser().resolve() if map_name else None
        if current_brand() and not profile.exists() and profile == (DATA / 'brand_profile.json').resolve():
            read_products(products)
            book = load_workbook(products, read_only=True, data_only=True)
            try:
                sheet = book['图片命名规则表'] if '图片命名规则表' in book.sheetnames else book.active
                headers = [string(v) for v in next(sheet.iter_rows(values_only=True), ())]
                columns = _resolve_columns(headers)
            finally:
                book.close()
            mapping = {key: columns[key] for key in ('sku', 'name', 'list_price') if key in columns}
            urls = [h for h in ('商品主图', '图片网址', '图片地址', '商家主图') if h in headers]
            if urls:
                mapping['image_urls'] = urls
            DATA.mkdir(parents=True, exist_ok=True)
            profile.write_text(json.dumps({'brand_code': current_brand()['code'],
                'match_mode': 'url_basename' if urls else 'sku_filename', 'columns': mapping},
                ensure_ascii=False, indent=2), encoding='utf-8')
        if not profile.is_file():
            raise ValueError("请填写有效的品牌配置 JSON 路径")
        if download_map and not download_map.is_file():
            raise ValueError("下载对照表不存在")
        if current_brand():
            read_products(products)
            if load_brand_profile(profile).get("brand_code") != current_brand()["code"]:
                raise ValueError("品牌字段映射与当前品牌不一致")
        self._json(create_brand_review(profile, products, images, download_map))

    def _brand_copy(self, data: dict[str, object]) -> None:
        batch = string(data.get("batch"))
        directory = brand_batch_dir(batch)
        config = json.loads((directory / "run.json").read_text(encoding="utf-8"))
        if not config.get("ready") or not (directory / "manifest.csv").is_file():
            raise ValueError("核对尚未全部通过，不能复制图片")
        if (directory / "completed.json").exists():
            raise ValueError("该核对批次已复制完成；如需再处理请重新核对")
        with self.server.brand_job_lock:
            if self.server.brand_job.get("state") == "running":
                raise ValueError("已有命名复制任务在运行")
            self.server.brand_job = {"state": "running", "kind": "copy", "message": "正在复制并命名图片，请保持服务运行",
                                     "batch": batch, "done": 0, "total": config["count"]}

        def run() -> None:
            try:
                def progress(done: int, total: int) -> None:
                    with self.server.brand_job_lock:
                        self.server.brand_job.update(done=done, total=total,
                                                     message=f"正在复制并命名图片 {done}/{total}")

                output, count = copy_brand_review(batch, progress=progress)
                job = {"state": "complete", "kind": "copy", "message": f"已复制 {count} 条货号—图片关联",
                       "batch": batch, "done": count, "total": count, "output": str(output)}
            except (OSError, ValueError, KeyError, json.JSONDecodeError, csv.Error) as exc:
                job = {"state": "failed", "kind": "copy", "message": str(exc), "batch": batch}
            with self.server.brand_job_lock:
                self.server.brand_job = job

        threading.Thread(target=run, daemon=True, name="brand-image-copy").start()
        self._json({"state": "running", "batch": batch, "total": config["count"]})

    def _brand_vision_start(self, data: dict[str, object]) -> None:
        batch = string(data.get("batch"))
        directory = brand_batch_dir(batch)
        config = json.loads((directory / "run.json").read_text(encoding="utf-8"))
        if not config.get("ready") or not (directory / "manifest.csv").is_file():
            raise ValueError("请先核对商品表与图片")
        if (directory / "completed.json").exists():
            raise ValueError("该批次已完成命名副本")
        vision_config = resolve_vision_config(string(data.get("provider")) or "deepseek",
                                              string(data.get("model")))
        if not os.environ.get(vision_config["key_env"], "").strip():
            raise ValueError(f"未设置 {vision_config['key_env']}；请配置图片分析服务后重启")
        with self.server.brand_job_lock:
            if self.server.brand_job.get("state") == "running":
                raise ValueError("已有品牌图片任务在运行")
            self.server.brand_job = {"state": "running", "kind": "vision", "batch": batch,
                                     "done": 0, "total": 0, "message": "正在统计去重后的图片"}

        def run() -> None:
            try:
                def progress(done: int, total: int) -> None:
                    with self.server.brand_job_lock:
                        self.server.brand_job.update(done=done, total=total,
                                                     message=f"{vision_config['label']} 已识别不同图片 {done}/{total}")
                result = enrich_brand_review(batch, vision_config["provider"], vision_config["model"],
                                             progress=progress)
                failed = result["failed"]
                message = (f"图片属性识别完成：不同图片 {result['total']} 张；复用 {result['reused']} 张缓存；"
                           f"类型待确认 {result['review']} 条；失败 {failed} 张")
                job = {"state": "complete" if not failed else "failed", "kind": "vision",
                       "batch": batch, "message": message, **result}
            except Exception as exc:
                job = {"state": "failed", "kind": "vision", "batch": batch, "message": str(exc)}
            with self.server.brand_job_lock:
                self.server.brand_job = job

        threading.Thread(target=run, daemon=True, name="brand-image-vision").start()
        self._json({"state": "running", "kind": "vision", "batch": batch})

    def _prepare(self, data: dict[str, object], copy: bool) -> None:
        root = Path(string(data.get("images_dir"))).expanduser().resolve()
        workbook = Path(string(data.get("product_file"))).expanduser().resolve()
        edits = data.get("images")
        if not isinstance(edits, list) or not all(isinstance(item, dict) for item in edits):
            raise ValueError("图片清单格式无效")
        products = read_products(workbook)
        images = scan_images(root)
        rows = make_rows(images, products, edits)
        DATA.mkdir(parents=True, exist_ok=True)
        manifest = DATA / "image_manifest.csv"
        plan = DATA / "naming_preview.csv"
        write_csv(manifest, MANIFEST_COLUMNS, rows)
        output = DATA / "named_images"
        if copy:
            stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
            output = DATA / f"named_images_{stamp}"
            position = 2
            while output.exists():
                output = DATA / f"named_images_{stamp}_{position}"
                position += 1
        prepare(root, manifest, output, plan, copy=copy)
        if copy:
            shutil.copyfile(plan, output / "naming_preview.csv")
        preview = read_manifest(plan)
        self._json({
            "rows": [{"source_path": row["source_path"], "filename": row["proposed_filename"],
                      "status": row["status"], "error": row["error"], "sequence": row["sequence"]}
                     for row in preview],
            "ready": sum(row["status"] == "可处理" for row in preview),
            "total": len(preview),
            "manifest": str(manifest),
            "plan": str(plan),
            "output": str(output) if copy else "",
        })

    def _vector_build(self, data: dict[str, object]) -> None:
        images_dir = Path(string(data.get("images_dir"))).expanduser().resolve()
        metadata_raw = string(data.get("metadata_file"))
        metadata = (Path(metadata_raw).expanduser().resolve() if metadata_raw else
                    images_dir / "naming_preview.csv")
        model_dir = Path(string(data.get("model_dir"))).expanduser().resolve()
        if not images_dir.is_dir():
            raise ValueError("请先复制已命名图片，或指定该图片目录")
        require_v2_image_names(images_dir)
        if not metadata.is_file():
            raise ValueError("命名预览表不存在，请先生成命名预览")
        if not model_dir.is_dir():
            raise ValueError("本地图片文字模型目录不存在；需要先准备 Chinese-CLIP 等兼容模型")
        reference_database = selected_vector_db(self.server)
        metadata, merged_visual_rows = metadata_with_cached_vision(
            metadata, images_dir, reference_database)
        items = collect_images(images_dir, metadata)
        if current_brand() and any(str(meta.get("brand_code", "")).upper() != current_brand()["code"] for _, meta in items):
            raise ValueError("图片品牌码与当前品牌不一致，未建立向量库")
        VECTOR_DIR.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        database = VECTOR_DIR / f"images_{stamp}_{secrets.token_hex(2)}.sqlite"
        with self.server.vector_job_lock:
            if self.server.vector_job.get("state") == "running":
                raise ValueError("向量建库正在运行，请等待当前任务完成")
            self.server.vector_job = {"state": "running", "done": 0, "total": len(items),
                                      "message": "正在载入图片文字模型", "database": str(database),
                                      "merged_visual_rows": merged_visual_rows}

        def update(done: int, total: int, filename: str) -> None:
            with self.server.vector_job_lock:
                self.server.vector_job.update(done=done, total=total, message=f"已处理：{filename}")

        def worker() -> None:
            try:
                build_vectors(images_dir, model_dir, database, metadata_file=metadata, progress=update)
            except Exception as exc:
                with self.server.vector_job_lock:
                    self.server.vector_job.update(state="failed", message=str(exc))
            else:
                self.server.active_database = database
                ACTIVE_DB_FILE.write_text(database.name, encoding="utf-8")
                with self.server.vector_job_lock:
                    message = "图片向量化完成"
                    if merged_visual_rows:
                        message += f"；已合并 {merged_visual_rows} 张缓存视觉元数据"
                    self.server.vector_job.update(state="complete", message=message)

        threading.Thread(target=worker, name="image-vector-build", daemon=True).start()
        self._json({"started": True, "total": len(items), "database": str(database)})

    def _dam_attach(self, data: dict[str, object]) -> None:
        database = selected_vector_db(self.server)
        if database is None:
            raise ValueError("请先建立图片向量库")
        entries = data.get("entries")
        if not isinstance(entries, list) or not entries or not all(isinstance(row, dict) for row in entries):
            raise ValueError("请提供图片技术名称与 DAM ID 对照数据")
        DATA.mkdir(parents=True, exist_ok=True)
        map_file = DATA / f"dam_id_import_{datetime.now().strftime('%Y%m%d_%H%M%S')}_{uuid.uuid4().hex[:4]}.csv"
        with map_file.open("w", encoding="utf-8-sig", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=["technical_filename", "dam_asset_id"])
            writer.writeheader()
            for row in entries:
                writer.writerow({"technical_filename": string(row.get("technical_filename") or row.get("filename")),
                                 "dam_asset_id": string(row.get("dam_asset_id"))})
        attach_dam_ids(database, map_file, require_all=False)
        self._json(vector_status(self.server))

    def _dam_push(self, data: dict[str, object]) -> None:
        database = selected_vector_db(self.server)
        if database is None:
            raise ValueError("请先建立图片向量库")
        folder_id = int(data.get("folder_id") or 0)
        if folder_id <= 0:
            raise ValueError("请填写 DAM 目标图池 folderId")
        with closing(sqlite3.connect(checked_input(database).as_uri() + '?mode=ro', uri=True)) as connection:
            config = load_config(connection)
            pending = connection.execute(
                "SELECT filename FROM images WHERE dam_asset_id IS NULL OR dam_asset_id='' ORDER BY filename"
            ).fetchall()
        image_dir = checked_input(Path(config["image_dir_at_build"]))
        if not image_dir.is_dir():
            raise ValueError(f"向量库记录的图片目录不存在：{image_dir}")
        files: list[tuple[Path, str]] = []
        for (filename,) in pending:
            path = indexed_image(image_dir, filename)
            if not path.is_file():
                raise ValueError(f"图片不在磁盘上：{filename}")
            files.append((path, filename))
        if not files:
            raise ValueError("所有图片都已关联 DAM ID，无需上传")
        module = self._dam_module()
        config = module.load_config()
        module.ControlHandler._require_write(config, "UPLOAD", "UPLOAD")
        module.ControlHandler._require_allowed(
            folder_id, config.get("allowed_folder_ids", []),
            "上传目标不在本机允许的专属测试图池白名单中。")
        client = module.DamClient(config)
        try:
            import alibabacloud_oss_v2 as oss
        except ImportError as exc:
            raise ValueError("未安装 alibabacloud-oss-v2，无法执行真实上传。") from exc

        DATA.mkdir(parents=True, exist_ok=True)
        push_batch_size = 10
        total_uploaded = 0
        all_failed: list[str] = []
        total = len(files)
        for start in range(0, total, push_batch_size):
            chunk = files[start : start + push_batch_size]
            chunk_results = client._upload_sub_batch(folder_id, chunk, oss, 4, 2)
            entries = []
            for (_path, name), result in zip(chunk, chunk_results):
                if result.get("status") == "uploaded":
                    asset = result.get("asset") or {}
                    asset_id = asset.get("id") or asset.get("assetId") or ""
                    if asset_id:
                        entries.append({"technical_filename": name,
                                        "dam_asset_id": str(asset_id)})
                    else:
                        all_failed.append(f"{name}: 未返回 assetId")
                else:
                    all_failed.append(f"{name}: {result.get('error')}")
            if entries:
                map_file = DATA / f"dam_id_import_{datetime.now().strftime('%Y%m%d_%H%M%S')}_{uuid.uuid4().hex[:4]}.csv"
                with map_file.open("w", encoding="utf-8-sig", newline="") as handle:
                    writer = csv.DictWriter(handle, fieldnames=["technical_filename", "dam_asset_id"])
                    writer.writeheader()
                    for row in entries:
                        writer.writerow(row)
                attach_dam_ids(database, map_file, require_all=False)
                total_uploaded += len(entries)
            if start + push_batch_size < total:
                time.sleep(1)
        self._json({
            **vector_status(self.server),
            "uploaded": total_uploaded,
            "failed": all_failed,
            "total": total,
        })

    # ---- DAM 控制台集成（原 8767 端口功能，挂载到 /dam/* 前缀） ----

    def _dam_image_bytes(self, database, names):
        from dam_images import load_dam_images
        def resolve(asset_ids):
            module = self._dam_module()
            client = module.DamClient(module.load_config())
            urls = {}
            for start in range(0, len(asset_ids), 50):
                payload = client.refresh_urls([int(asset) for asset in asset_ids[start:start+50]], thumbnail_height=1600)
                urls.update(dam_image_urls_by_id(payload))
            return urls
        return load_dam_images(database, names, resolve)

    def _dam_module(self):
        if dam_control is None:
            raise ValueError(
                "DAM 控制端代码未加载，请检查 DAM_CONTROL_SERVER_PY 指向的文件，"
                "以及 requests、multipart 依赖是否已安装。")
        return (brand_registry.ScopedDam(dam_control, _BRAND_CONTEXT["registry"], current_brand()["code"])
                if current_brand() else dam_control)

    def _dam_respond(self, payload: object, status: int = 200) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _dam_fail(self, exc: Exception) -> None:
        module = self._dam_module()
        if isinstance(exc, module.DamError):
            self._dam_respond({"ok": False, "code": exc.code, "message": exc.message},
                              exc.http_status)
        elif isinstance(exc, ValueError):
            self._dam_respond({"ok": False, "code": "INVALID_INPUT", "message": str(exc)}, 400)
        else:
            self._dam_respond({"ok": False, "code": "UNEXPECTED_ERROR",
                               "message": f"本地控制台异常：{exc}"}, 500)

    def _dam_read_json(self) -> dict[str, object]:
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length)
        try:
            value = json.loads(raw.decode("utf-8") or "{}")
        except json.JSONDecodeError as exc:
            raise self._dam_module().DamError("INVALID_JSON", "请求体不是合法 JSON。") from exc
        if not isinstance(value, dict):
            raise self._dam_module().DamError("INVALID_JSON", "请求体必须是 JSON 对象。")
        return value

    def _dam_read_multipart(self) -> tuple[object, object]:
        environ = {
            "wsgi.input": self.rfile,
            "CONTENT_TYPE": self.headers.get("Content-Type", ""),
            "CONTENT_LENGTH": self.headers.get("Content-Length", "0"),
            "REQUEST_METHOD": "POST",
        }
        try:
            return multipart.parse_form_data(environ)
        except multipart.MultipartError as exc:
            raise self._dam_module().DamError(
                "INVALID_MULTIPART", f"multipart 请求体无法解析：{exc}") from exc


    def _image_search(self) -> None:
        database = selected_vector_db(self.server)
        if database is None:
            raise ValueError("请先建立图片向量库")
        environ = {
            "wsgi.input": self.rfile,
            "CONTENT_TYPE": self.headers.get("Content-Type", ""),
            "CONTENT_LENGTH": self.headers.get("Content-Length", "0"),
            "REQUEST_METHOD": "POST",
        }
        try:
            form, files = multipart.parse_form_data(environ)
        except Exception as exc:
            raise ValueError(f"图片上传解析失败：{exc}") from exc
        uploaded = files.get("image")
        if uploaded is None or not getattr(uploaded, "file", None):
            raise ValueError("请上传一张图片")
        top_k = min(max(int(form.get("top_k", "10")), 1), 100)
        import tempfile
        suffix = Path(uploaded.filename or "upload.jpg").suffix.lower()
        if suffix not in {".jpg", ".jpeg", ".png", ".webp"}:
            suffix = ".jpg"
        with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
            tmp.write(uploaded.file.read())
            tmp_path = Path(tmp.name)
        try:
            with sqlite3.connect(f"file:{database.resolve().as_posix()}?mode=ro", uri=True) as connection:
                config = load_config(connection)
            model_dir = Path(os.environ.get("DAM_MODEL_DIR", config["model_path_at_build"]))
            with self.server.vector_job_lock:
                if (self.server.encoder is None or self.server.encoder_dir != model_dir or
                        self.server.verified_fingerprint != config["model_fingerprint"]):
                    if model_fingerprint(model_dir) != config["model_fingerprint"]:
                        raise ValueError("检索模型与建库时的模型不一致")
                    self.server.encoder = LocalImageTextEncoder(model_dir)
                    self.server.encoder_dir = model_dir
                    self.server.verified_fingerprint = config["model_fingerprint"]
                encoder = self.server.encoder
            query_vector = encoder.image(tmp_path)
            results = search_vectors(database, query_vector, {}, top_k,
                                     include_history=form.get("include_history") == "true")
            matched_skus = sorted({string(r.get("metadata", {}).get("product_id"))
                                   for r in results if r.get("metadata", {}).get("product_id")})
            prices = current_prices(PRICE_DB, matched_skus)
            prices_by_key = {(row["brand"], row["sku"]): row for row in prices}
            unique_prices = {row["sku"]: row for row in prices
                             if sum(other["sku"] == row["sku"] for other in prices) == 1}
            import base64
            mime = "image/jpeg" if suffix in {".jpg", ".jpeg"} else "image/png" if suffix == ".png" else "image/webp"
            b64 = base64.b64encode(tmp_path.read_bytes()).decode("ascii")
            out = []
            for r in results:
                meta = r.get("metadata", {})
                sku = string(meta.get("product_id"))
                brand = string(meta.get("brand_code"))
                cp = prices_by_key.get((brand, sku)) or unique_prices.get(sku)
                out.append({
                    "filename": r["filename"],
                    "score": r["score"],
                    "metadata": meta,
                    "dam_asset_id": r.get("dam_asset_id", ""),
                    "current_price": cp,
                })
            self._json({
                "results": out,
                "query_image": f"data:{mime};base64,{b64}",
                "count": len(results),
            })
        finally:
            tmp_path.unlink(missing_ok=True)

    def _dam_get(self, url) -> None:
        try:
            module = self._dam_module()
            path = url.path
            if path == "/dam/api/health":
                config = module.load_config()
                client = module.DamClient(config)
                self._dam_respond({
                    "ok": True,
                    "environment": "UAT" if "uat" in client.host.lower() else "CUSTOM",
                    "host": client.host,
                    "writeEnabled": bool(config.get("write_enabled", False)),
                    "allowedParentIds": config.get("allowed_parent_ids", []),
                    "allowedFolderIds": config.get("allowed_folder_ids", []),
                })
                return
            if path == "/dam/api/folders":
                client = module.DamClient(module.load_config())
                query = parse_qs(url.query)
                raw_parent = query.get("parentId", [None])[0]
                parent_id = int(raw_parent) if raw_parent not in (None, "") else None
                folders = client.children(parent_id)
                self._dam_respond({"ok": True, "folders": [module.safe_folder(item) for item in folders]})
                return
            if path == "/dam/api/upload-config":
                client = module.DamClient(module.load_config())
                data = client.request("GET", "upload/config")
                self._dam_respond({"ok": True, "config": data})
                return
            if path.startswith("/dam/api/assets/") and path.count("/") == 4:
                client = module.DamClient(module.load_config())
                asset_id = int(path.rsplit("/", 1)[-1])
                data = client.get_asset(asset_id)
                self._dam_respond({"ok": True, "asset": data})
                return
            if path == "/dam/api/tags/tree":
                client = module.DamClient(module.load_config())
                self._dam_respond({"ok": True, "tags": client.tags_tree()})
                return
            if path == "/dam/api/tags/folder-scoped":
                query = parse_qs(url.query)
                collection_id = int(query.get("collectionId", [None])[0])
                client = module.DamClient(module.load_config())
                self._dam_respond({"ok": True, "tags": client.tags_folder_scoped(collection_id)})
                return
            if path == "/dam/api/upload/sts/status":
                query = parse_qs(url.query)
                batch_id = str(query.get("uploadBatchId", [""])[0])
                if not batch_id:
                    raise module.DamError("VALIDATION_ERROR", "缺少 uploadBatchId。")
                client = module.DamClient(module.load_config())
                self._dam_respond({"ok": True, "status": client.sts_status(batch_id)})
                return
            raise module.DamError("NOT_FOUND", "接口不存在。", 404)
        except Exception as exc:
            self._dam_fail(exc)

    def _dam_post(self, path: str) -> None:
        try:
            module = self._dam_module()
            if path == "/dam/api/diagnose":
                client = module.DamClient(module.load_config())
                binding = client.resolve_context()
                folders = client.root_folders()
                self._dam_respond({
                    "ok": True,
                    "environment": "UAT" if "uat" in client.host.lower() else "CUSTOM",
                    "binding": {
                        "tenantCode": binding.get("tenantCode"),
                        "catalogCode": binding.get("catalogCode"),
                        "scopeMode": binding.get("scopeMode"),
                        "rootCollectionIds": binding.get("rootCollectionIds") or [],
                    },
                    "rootFolders": [module.safe_folder(folder) for folder in folders],
                    "interpretation": "绑定、目录读取已连通。目录 assetCount 与 assets/query 实际结果需分别展示，不可互相替代。",
                })
                return
            if path == "/dam/api/assets/query":
                body = self._dam_read_json()
                folder_id = int(body.get("folderId"))
                client = module.DamClient(module.load_config())
                data = client.query_assets(folder_id, bool(body.get("includeSubfolders", False)))
                self._dam_respond({"ok": True, "result": data})
                return
            if path == "/dam/api/folders/create":
                body = self._dam_read_json()
                config = module.load_config()
                client = module.DamClient(config)
                name = str(body.get("name") or "").strip()
                parent_id = int(body.get("parentId")) if body.get("parentId") not in (None, "") else None
                if not 1 <= len(name) <= 80:
                    raise module.DamError("INVALID_FOLDER_NAME", "图池名称长度须为 1 至 80 个字符。")
                module.ControlHandler._require_write(config, str(body.get("confirmation") or ""), "CREATE")
                module.ControlHandler._require_allowed(
                    parent_id, config.get("allowed_parent_ids", []),
                    "父目录不在本机允许的测试目录白名单中。")
                result = client.create_folder(name, parent_id)
                self._dam_respond({"ok": True, "folder": module.safe_folder(result),
                                   "message": "图池已创建，请记录返回的 folderId。"})
                return
            if path == "/dam/api/upload":
                config = module.load_config()
                client = module.DamClient(config)
                form, files = self._dam_read_multipart()
                confirmation = str((form.getall("confirmation") or [""])[0])
                folder_id = int((form.getall("folderId") or ["0"])[0])
                module.ControlHandler._require_write(config, confirmation, "UPLOAD")
                module.ControlHandler._require_allowed(
                    folder_id, config.get("allowed_folder_ids", []),
                    "上传目标不在本机允许的专属测试图池白名单中。")
                file_parts = files.getall("file")
                if not file_parts or not getattr(file_parts[0], "file", None):
                    raise module.DamError("FILE_MISSING", "请选择要上传的图片文件。")
                upload = file_parts[0]
                filename = Path(str(upload.filename or "upload.bin")).name
                suffix = Path(filename).suffix
                temp_path: Path | None = None
                try:
                    with tempfile.NamedTemporaryFile(delete=False, suffix=suffix) as tmp:
                        remaining = 50 * 1024 * 1024 + 1
                        while remaining:
                            chunk = upload.file.read(min(1024 * 1024, remaining))
                            if not chunk:
                                break
                            tmp.write(chunk)
                            remaining -= len(chunk)
                        temp_path = Path(tmp.name)
                    if temp_path.stat().st_size > 50 * 1024 * 1024:
                        raise module.DamError(
                            "LOCAL_FILE_TOO_LARGE",
                            "演示控制台单文件限制为 50MB；请改用正式批量上传能力。")
                    result = client.upload_file(folder_id, temp_path, filename)
                finally:
                    if temp_path and temp_path.exists():
                        temp_path.unlink()
                self._dam_respond({"ok": True, "asset": result["asset"],
                                   "uploadBatchId": result.get("uploadBatchId", ""),
                                   "message": "DAM 已返回素材结果。请继续按 assetId 回查确认归属和状态。"})
                return
            if path == "/dam/api/upload/batch":
                body = self._dam_read_json()
                config = module.load_config()
                client = module.DamClient(config)
                folder_id = int(body.get("folderId") or 0)
                module.ControlHandler._require_write(config, str(body.get("confirmation") or ""), "UPLOAD")
                module.ControlHandler._require_allowed(
                    folder_id, config.get("allowed_folder_ids", []),
                    "上传目标不在本机允许的专属测试图池白名单中。")
                raw_files = body.get("files") or []
                files: list[tuple[Path, str]] = []
                for item in raw_files:
                    path = checked_input(Path(str(item.get("path") or "")))
                    name = str(item.get("originalName") or path.name)
                    if not path.is_file():
                        raise module.DamError("FILE_MISSING", f"本地文件不存在：{path}", 400)
                    files.append((path, name))
                if not files:
                    raise module.DamError("FILE_MISSING", "没有可上传的文件。", 400)
                results = client.upload_files_batch(folder_id, files, batch_size=10)
                out = []
                for (_path, name), result in zip(files, results):
                    asset = result.get("asset") or {}
                    out.append({
                        "originalName": name,
                        "status": result.get("status"),
                        "assetId": asset.get("id") or asset.get("assetId") or "",
                        "error": result.get("error"),
                    })
                self._dam_respond({"ok": True, "results": out})
                return
            if path == "/dam/api/assets/urls/refresh":
                body = self._dam_read_json()
                client = module.DamClient(module.load_config())
                asset_ids = [int(x) for x in (body.get("assetIds") or [])]
                if not asset_ids:
                    raise module.DamError("VALIDATION_ERROR", "assetIds 不能为空。")
                data = client.refresh_urls(asset_ids)
                self._dam_respond({"ok": True, "result": data})
                return
            if path.startswith("/dam/api/assets/") and path.endswith("/tags"):
                body = self._dam_read_json()
                config = module.load_config()
                client = module.DamClient(config)
                asset_id = int(path.split("/")[-2])
                tag_ids = [int(x) for x in (body.get("tagIds") or [])]
                if not tag_ids:
                    raise module.DamError("VALIDATION_ERROR", "tagIds 不能为空。")
                module.ControlHandler._require_write(config, str(body.get("confirmation") or ""), "TAG")
                data = client.bind_tags(asset_id, tag_ids)
                self._dam_respond({"ok": True, "asset": data, "message": "标签已绑定。"})
                return
            if path == "/dam/api/upload/sts/refresh":
                body = self._dam_read_json()
                config = module.load_config()
                client = module.DamClient(config)
                batch_id = str(body.get("uploadBatchId") or "")
                if not batch_id:
                    raise module.DamError("VALIDATION_ERROR", "uploadBatchId 不能为空。")
                module.ControlHandler._require_write(config, str(body.get("confirmation") or ""), "REFRESH")
                client_file_ids = body.get("clientFileIds")
                data = client.refresh_sts(
                    batch_id, client_file_ids if isinstance(client_file_ids, list) else None)
                self._dam_respond({"ok": True, "result": data, "message": "STS 凭证已刷新。"})
                return
            raise module.DamError("NOT_FOUND", "接口不存在。", 404)
        except Exception as exc:
            self._dam_fail(exc)

    def _vector_search(self, data: dict[str, object]) -> None:
        query = string(data.get("query"))
        if not query:
            raise ValueError("请输入检索内容")
        price_answer = answer_price_question(PRICE_DB, query)
        if price_answer is not None:
            if price_answer.get("kind") == "actual_price_filter" and price_answer.get("results"):
                database = selected_vector_db(self.server)
                if database is not None:
                    wanted = {(string(row.get("brand")), string(row.get("sku"))): row
                              for row in price_answer["results"]}
                    with sqlite3.connect(f"file:{database.resolve().as_posix()}?mode=ro",
                                         uri=True) as connection:
                        for filename, dam_asset_id, metadata_json in connection.execute(
                                "SELECT filename, dam_asset_id, metadata_json FROM images"):
                            metadata = json.loads(metadata_json)
                            key = (string(metadata.get("brand_code")),
                                   string(metadata.get("product_id")))
                            row = wanted.get(key)
                            if row is not None and "image_filename" not in row:
                                row["image_filename"] = filename
                                row["dam_asset_id"] = dam_asset_id or ""
            self._json({"query": query, "mode": "price", "price_answer": price_answer,
                        "results": []})
            return
        database = selected_vector_db(self.server)
        if database is None:
            if strict_product_filter(query, bool(data.get('exact_product')), []) is not None:
                self._json({'query': query, 'results': [], 'message': '无图片：未找到对应货号的图片'})
                return
            raise ValueError("请先建立图片向量库")
        with closing(sqlite3.connect(f"file:{database.resolve().as_posix()}?mode=ro", uri=True)) as connection:
            config = load_config(connection)
            metadata_rows = [json.loads(row[0]) for row in connection.execute(
                "SELECT metadata_json FROM images")]
        product_filter = strict_product_filter(query, bool(data.get("exact_product")), metadata_rows)
        if product_filter is not None and not any(
                any(string(row.get(key)).upper() in values for key, values in product_filter.items())
                and (data.get("include_history") or (row.get("catalog_present") is not False
                     and row.get("catalog_image_current") is not False)) for row in metadata_rows):
            self._json({"query": query, "results": [], "message": "无图片：未找到对应货号的图片",
                        "filters": product_filter, "recognized_conditions": [],
                        "unrecognized_terms": [], "issues": [], "dam_image_status": "unlinked"})
            return
        model_dir = Path(os.environ.get("DAM_MODEL_DIR", config["model_path_at_build"]))
        with self.server.vector_job_lock:
            if (self.server.encoder is None or self.server.encoder_dir != model_dir or
                    self.server.verified_fingerprint != config["model_fingerprint"]):
                if model_fingerprint(model_dir) != config["model_fingerprint"]:
                    raise ValueError("检索模型与建库时的模型不一致")
                self.server.encoder = LocalImageTextEncoder(model_dir)
                self.server.encoder_dir = model_dir
                self.server.verified_fingerprint = config["model_fingerprint"]
            encoder = self.server.encoder
            matcher_key = (str(database.resolve()), database.stat().st_mtime_ns)
            if (self.server.semantic_matcher is None or
                    self.server.semantic_matcher_key != matcher_key):
                from dam_query_parser import build_catalog
                self.server.semantic_matcher = MetadataSemanticMatcher(
                    build_catalog(metadata_rows), encoder.text)
                self.server.semantic_matcher_key = matcher_key
            semantic_matcher = self.server.semantic_matcher
        parsed = parse_query(query, metadata_rows, semantic_matcher)
        if product_filter is not None:
            parsed.update(filters=product_filter, issues=[], unrecognized_terms=[], visual_query='')
        elif parsed["unrecognized_terms"]:
            self._json({"query": query, **parsed, "results": [],
                        "message": "无图片：未找到对应货号的图片", "dam_image_status": "unlinked"})
            return
        if parsed["issues"]:
            self._json({"query": query, **parsed, "results": [],
                        "message": "；".join(parsed["issues"])})
            return
        top_k = min(max(int(data.get("top_k") or 5), 1), 100)
        filters = parsed["filters"]
        hard_filtered = any(values for values in filters.values())
        vector_query = string(parsed["visual_query"]) or query
        results = search_vectors(database, encoder.text(vector_query), filters, top_k,
                                 price_min=parsed.get("price_min"),
                                 price_max=parsed.get("price_max"),
                                 include_history=bool(data.get("include_history")))
        if results and not hard_filtered:
            visual_floor = max(0.35, results[0]["score"] - 0.02)
            results = [row for row in results if row["score"] >= visual_floor]
        identity_search = product_filter is not None or bool(filters.get('product_id') or filters.get('product_model'))
        ocr_hits = {} if identity_search else self._ocr_text_match(database, query, parsed)
        ocr_mode = bool(ocr_hits)
        if ocr_hits:
            present = {result["filename"] for result in results}
            missing = [fn for fn in ocr_hits if fn not in present]
            if missing:
                placeholders = ",".join("?" for _ in missing)
                ranking_vector = normalized_vector(encoder.text(vector_query))
                with sqlite3.connect(f"file:{database.resolve().as_posix()}?mode=ro",
                                     uri=True) as ocr_connection:
                    for (filename, dam_asset_id, metadata_json,
                            vector_bytes) in ocr_connection.execute(
                            f"SELECT filename, dam_asset_id, metadata_json, vector FROM images "
                            f"WHERE filename IN ({placeholders})", missing):
                        ocr_score = round(float(np.dot(
                            ranking_vector,
                            normalized_vector(np.frombuffer(vector_bytes, dtype=np.float32)))), 6)
                        results.append(dict(filename=filename, dam_asset_id=dam_asset_id,
                                           score=ocr_score, metadata=json.loads(metadata_json)))
            for result in results:
                terms = ocr_hits.get(result["filename"])
                if terms:
                    result["ocr_match"] = sorted(terms)
            results.sort(key=lambda result: (bool(result.get("ocr_match")),
                                             len(result.get("ocr_match", [])),
                                             result.get("score", 0.0)), reverse=True)
            results = results[:top_k]
        if not data.get("include_history"):
            results = [row for row in results if row.get("metadata", {}).get("catalog_present") is not False
                       and row.get("metadata", {}).get("catalog_image_current") is not False]
        matched_skus = sorted({string(result.get("metadata", {}).get("product_id"))
                               for result in results if result.get("metadata", {}).get("product_id")})
        prices = current_prices(PRICE_DB, matched_skus)
        prices_by_key = {(row["brand"], row["sku"]): row for row in prices}
        unique_prices = {row["sku"]: row for row in prices
                         if sum(other["sku"] == row["sku"] for other in prices) == 1}
        for result in results:
            metadata = result.get("metadata", {})
            sku = string(metadata.get("product_id"))
            brand = string(metadata.get("brand_code"))
            result["current_price"] = prices_by_key.get((brand, sku)) or unique_prices.get(sku)
        # Retrieval exposes asset associations; image bytes are fetched via /api/vector/image.
        linked_count = sum(bool(result.get("dam_asset_id")) for result in results)
        dam_image_status = ("ok" if linked_count == len(results) else
                            "partial" if linked_count else "unlinked")
        for result in results:
            metadata = result.get("metadata", {})
            result["metadata_sources"] = {
                key: FIELD_SOURCES[key] for key in metadata if key in FIELD_SOURCES
            }
        ocr_result_count = sum(1 for result in results if result.get("ocr_match"))
        if ocr_mode and ocr_result_count:
            matched_terms = sorted({term for result in results
                                    for term in result.get("ocr_match", [])})
            message = f"图上文字匹配 {ocr_result_count} 张（{'、'.join(matched_terms[:5])}）"
            if len(results) > ocr_result_count:
                message += f"，视觉相似补充 {len(results) - ocr_result_count} 张"
        elif results and not hard_filtered:
            message = f"按视觉相似度展示 {len(results)} 张（已过滤低相似结果）"
        elif results:
            message = f"找到 {len(results)} 张符合条件的图片"
        elif identity_search:
            message = "无图片：未找到对应货号的图片"
        elif filters:
            message = "没有找到同时符合已识别条件的图片"
        else:
            message = "没有找到相关图片"
        if parsed["unrecognized_terms"]:
            message += "；未识别编号：" + "、".join(parsed["unrecognized_terms"])
        payload = {"query": query, **parsed, "results": results, "message": message,
                   "dam_image_status": dam_image_status}
        self._json(payload)

    OCR_INDEX_VERSION = "ocrtext_v2"

    def _ocr_ensure(self, database: Path) -> None:
        need_build = True
        with sqlite3.connect(f"file:{database.resolve().as_posix()}?mode=ro",
                             uri=True) as connection:
            has_meta = connection.execute(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name='ocr_meta'"
            ).fetchone()
            if has_meta:
                row = connection.execute("SELECT version FROM ocr_meta").fetchone()
                if row and row[0] == self.OCR_INDEX_VERSION:
                    need_build = False
        if need_build:
            self._ocr_build(database)

    def _ocr_build(self, database: Path) -> None:
        with sqlite3.connect(database) as connection:
            connection.execute("DROP TABLE IF EXISTS ocr_fts")
            connection.execute("DROP TABLE IF EXISTS ocr_meta")
            connection.execute("""
                CREATE VIRTUAL TABLE ocr_fts USING fts5(
                    filename UNINDEXED, content, tokenize='trigram')""")
            connection.execute("CREATE TABLE ocr_meta(version TEXT)")
            connection.execute("INSERT INTO ocr_meta(version) VALUES(?)",
                               (self.OCR_INDEX_VERSION,))
            for filename, metadata_json in connection.execute(
                    "SELECT filename, metadata_json FROM images"):
                metadata = json.loads(metadata_json)
                content = str(metadata.get("ocr_text") or "").strip()
                if content:
                    connection.execute(
                        "INSERT INTO ocr_fts(filename, content) VALUES(?,?)",
                        (filename, content))

    def _ocr_text_match(self, database: Path, query: str, parsed: dict[str, object]
                        ) -> dict[str, list[str]]:
        self._ocr_ensure(database)
        edge = set("吗呢啊的是有了在和与这那些个上下带写找图")
        field_terms = {str(condition.get("term")) for condition
                       in parsed.get("recognized_conditions", [])
                       if condition.get("field") != "list_price"}
        masked = query
        for term in sorted(field_terms, key=len, reverse=True):
            masked = masked.replace(term, " ")
        candidates = set()
        for run in re.split(r"[^0-9A-Za-z一-鿿]+", masked):
            for size in range(2, min(4, len(run)) + 1):
                for i in range(len(run) - size + 1):
                    piece = run[i:i + size]
                    if (re.search(r"[一-鿿]", piece) and
                            piece[0] not in edge and piece[-1] not in edge):
                        candidates.add(piece)
        hits: dict[str, set[str]] = {}
        with sqlite3.connect(f"file:{database.resolve().as_posix()}?mode=ro",
                             uri=True) as connection:
            for piece in sorted(candidates, key=lambda x: (-len(x), x)):
                if len(piece) >= 3:
                    found_rows = connection.execute(
                        "SELECT filename FROM ocr_fts WHERE ocr_fts MATCH ?", (piece,))
                else:
                    found_rows = connection.execute(
                        "SELECT filename FROM ocr_fts WHERE content LIKE ?",
                        ("%" + piece + "%",))
                for (filename,) in found_rows:
                    hits.setdefault(filename, set()).add(piece)
        return {filename: sorted(terms) for filename, terms in hits.items()}

    def _vector_select(self, data: dict[str, object]) -> None:
        name = string(data.get("database"))
        if not name or Path(name).name != name or not name.startswith("images_") or not name.endswith(".sqlite"):
            raise ValueError("向量库名称无效")
        database = VECTOR_DIR / name
        if not database.is_file():
            raise ValueError("所选向量库不存在")
        with closing(sqlite3.connect(f"file:{database.resolve().as_posix()}?mode=ro", uri=True)) as connection:
            load_config(connection)
        self.server.active_database = database
        ACTIVE_DB_FILE.write_text(name, encoding="utf-8")
        self._json(vector_status(self.server))

    def _vector_metadata_confirm(self, data: dict[str, object]) -> None:
        database = selected_vector_db(self.server)
        if database is None:
            raise ValueError("请先选择向量库")
        entries = data.get("entries")
        if not isinstance(entries, list) or not entries or not all(isinstance(row, dict) for row in entries):
            raise ValueError("请选择已核对的图片类型或视角")
        root = Path(string(data.get("images_dir"))).expanduser().resolve()
        with self.server.lock:
            if root != self.server.image_root:
                raise ValueError("原图目录已变化，请重新载入")
        with self.server.metadata_lock:
            result = confirm_image_metadata(database, root, entries, VECTOR_DIR / "backups")
            with self.server.auto_job_lock:
                job = self.server.auto_job
                if (job.get("state") == "complete" and
                        Path(string(job.get("images_dir"))).resolve() == root):
                    confirmed = {string(item.get("source_path")): item for item in entries}
                    for row in job.get("rows", []):
                        item = confirmed.get(string(row.get("source_path")))
                        if item is None:
                            continue
                        for field in ("image_type", "view"):
                            value = string(item.get(field)).upper()
                            if value:
                                row[field] = value
                        row["metadata_saved"] = True
                        row["metadata_database"] = str(database)
                    temporary = AUTO_REVIEW_CACHE.with_suffix(".tmp")
                    temporary.write_text(json.dumps(job, ensure_ascii=False), encoding="utf-8")
                    os.replace(temporary, AUTO_REVIEW_CACHE)
        self._json({**result, "database": str(database), "filters": vector_filter_options(database)})


def main() -> None:
    parser = argparse.ArgumentParser(description="本地图片命名工作台")
    parser.add_argument("--host", default="127.0.0.1",
                        help="监听地址，默认仅本机；需要局域网共享时使用 0.0.0.0")
    parser.add_argument("--port", type=int, default=8766)
    args = parser.parse_args()
    registry = brand_registry.Registry(DATA)
    registry.require_active()
    server = Workbench((args.host, args.port), registry=registry)
    if args.host == "0.0.0.0":
        print(f"图片命名工作台已开放局域网访问：http://<本机局域网IP>:{args.port}/", flush=True)
        print(f"本机访问：http://127.0.0.1:{args.port}/", flush=True)
    else:
        print(f"图片命名工作台：http://127.0.0.1:{args.port}/", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.gateway.close()
        server.server_close()


if __name__ == "__main__":
    main()
