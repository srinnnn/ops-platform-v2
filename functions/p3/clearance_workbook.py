"""Translate a Core-authorized XLSX original into a clearance snapshot."""

import io
import json
import re
from hashlib import sha256
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request
from xml.etree.ElementTree import ParseError
from zipfile import BadZipFile, ZipFile

from .auth import SESSION_COOKIE, _cookie
from .clearance_preview import APPLICATION, BRANDS, codes
from .clearance_rules import build_pool, eligibility, resolve_supplements
from .validation import PreviewError, fields

MAX_FILE_BYTES = 20 * 1024 * 1024
MAX_EXPANDED_BYTES = 180 * 1024 * 1024
MAX_WORKBOOK_ROWS = 30000
READ_LIMIT = 16 * 1024
ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
HEX = re.compile(r"[a-f0-9]{64}")
COLUMNS = ("商品编号", "Brand2", "时间备注", "性别", "生效时间", "RP/RL", "在售款", "库存", "sale专区")


def core_read(authorizer, cookie, path, limit):
    req = Request(authorizer.core_origin + path,
                  headers={"Cookie": f"{SESSION_COOKIE}={cookie}"}, method="GET")
    try:
        with authorizer.open_request(req, timeout=12) as response:
            raw = response.read(limit + 1)
            if response.status != 200 or len(raw) > limit:
                raise PreviewError("CORE_FILE_UNAVAILABLE", status=503)
            return raw
    except HTTPError as exc:
        with exc:
            if exc.code in (401, 403, 404):
                raise PreviewError("FILE_ACCESS_DENIED", status=exc.code) from exc
            raise PreviewError("CORE_FILE_UNAVAILABLE", status=503) from exc
    except (URLError, OSError, ValueError) as exc:
        raise PreviewError("CORE_FILE_UNAVAILABLE", status=503) from exc


def scoped_file(authorizer, environ, brand_id, value):
    ref = fields(value, "file", ("file_id", "authorization_id", "sha256"))
    if (not isinstance(ref["file_id"], str) or not ID.fullmatch(ref["file_id"])
            or not isinstance(ref["authorization_id"], str) or not ID.fullmatch(ref["authorization_id"])
            or not isinstance(ref["sha256"], str) or not HEX.fullmatch(ref["sha256"])):
        raise PreviewError("INVALID_FILE_REFERENCE", "file")
    cookie = _cookie(environ.get("HTTP_COOKIE", ""), SESSION_COOKIE)
    if not cookie:
        raise PreviewError("UNAUTHENTICATED", status=401)
    base = f"/api/core/v1/files/{ref['file_id']}"
    query = urlencode({"brand_id": brand_id})
    try:
        metadata = json.loads(core_read(authorizer, cookie, f"{base}/metadata?{query}", READ_LIMIT))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise PreviewError("INVALID_FILE_METADATA", status=503) from exc
    if not isinstance(metadata, dict):
        raise PreviewError("INVALID_FILE_METADATA", status=503)
    expected = {"file_id": ref["file_id"], "brand_id": brand_id, "module_id": "P3",
                "application_id": APPLICATION, "sha256": ref["sha256"]}
    if any(metadata.get(key) != expected[key] for key in expected):
        raise PreviewError("FILE_SCOPE_MISMATCH", "file", status=403)
    length = metadata.get("size")
    name = metadata.get("original_name")
    if (type(length) is not int or not 0 < length <= MAX_FILE_BYTES
            or not isinstance(name, str) or not name.lower().endswith(".xlsx")):
        raise PreviewError("INVALID_CLEARANCE_ORIGINAL", "file")
    authorized = urlencode({"brand_id": brand_id, "authorization_id": ref["authorization_id"]})
    original = core_read(authorizer, cookie, f"{base}/content?{authorized}", length)
    if len(original) != length or sha256(original).hexdigest() != ref["sha256"]:
        raise PreviewError("FILE_DIGEST_MISMATCH", "file", status=409)
    return original


def workbook_rows(raw):
    try:
        from openpyxl import load_workbook
        from openpyxl.utils.exceptions import InvalidFileException
    except ImportError as exc:
        raise PreviewError("WORKBOOK_PARSER_UNAVAILABLE", status=503) from exc
    try:
        with ZipFile(io.BytesIO(raw)) as archive:
            members = archive.infolist()
            if len(members) > 2000 or sum(item.file_size for item in members) > MAX_EXPANDED_BYTES:
                raise PreviewError("INVALID_CLEARANCE_ORIGINAL", "file")
        workbook = load_workbook(io.BytesIO(raw), read_only=True, data_only=True, keep_links=False)
        try:
            sheet = workbook["资料表"]
            if (sheet.max_row is None or sheet.max_column is None
                    or not 3 <= sheet.max_row <= MAX_WORKBOOK_ROWS + 3
                    or not len(COLUMNS) <= sheet.max_column <= 256):
                raise PreviewError("INVALID_CLEARANCE_ORIGINAL", "file")
            rows = sheet.iter_rows(min_row=3, values_only=True)
            header = next(rows, ())
            if any(header.count(name) != 1 for name in COLUMNS):
                raise PreviewError("INVALID_CLEARANCE_COLUMNS", "file")
            index = {name: header.index(name) for name in COLUMNS}
            return [(number, {name: values[col] for name, col in index.items()})
                    for number, values in enumerate(rows, 4) if any(cell is not None for cell in values)]
        finally:
            workbook.close()
    except (BadZipFile, InvalidFileException, ParseError, SyntaxError, KeyError, OSError,
            ValueError, AttributeError, IndexError, TypeError) as exc:
        if isinstance(exc, PreviewError):
            raise
        raise PreviewError("INVALID_CLEARANCE_ORIGINAL", "file") from exc


def workbook_preview_input(payload, brand_id, environ, authorizer):
    fields(payload, "request", ("mode", "gender", "category_date", "file", "observed_at"),
           ("supplements", "exclusions"))
    if payload["mode"] not in ("new", "rebuild"):
        raise PreviewError("INVALID_MODE", "mode")
    if not hasattr(authorizer, "core_origin") or not callable(getattr(authorizer, "open_request", None)):
        raise PreviewError("CORE_FILE_UNAVAILABLE", status=503)
    raw = scoped_file(authorizer, environ, brand_id, payload["file"])
    rows = workbook_rows(raw)
    brand = BRANDS[brand_id][0]
    result = {key: value for key, value in payload.items() if key not in ("file", "observed_at")}
    supplements = codes(payload.get("supplements", []), "supplements")
    try:
        # Preserve M48's whole-original validation, then return the requested
        # brand only. Scope never comes from an uploaded workbook.
        build_pool(rows, payload["mode"] == "new")
        resolved = resolve_supplements(rows, supplements)
    except ValueError as exc:
        raise PreviewError("PRICE_SCOPE_REQUIRES_REVIEW", "file") from exc
    if any(group != brand + str(payload["gender"]) for group in resolved.values()):
        raise PreviewError("PREVIEW_SCOPE_MISMATCH", "supplements")
    products = []
    for number, row in rows:
        if row["时间备注"] in (f"{brand}女", f"{brand}男"):
            if not row["商品编号"] and eligibility(row):
                continue
            products.append({
                "source_row": number, "code": row["商品编号"], "brand": row["Brand2"],
                "group": row["时间备注"], "gender": row["性别"], "price_type": row["RP/RL"],
                "on_sale": row["在售款"], "stock": row["库存"],
                "marked": row["sale专区"] == "Y-新增",
            })
    result["snapshot"] = {"brand_id": brand_id, "observed_at": payload["observed_at"], "products": products}
    return result
