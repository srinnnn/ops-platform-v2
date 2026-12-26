"""Deterministic XLSX and receipt verification for the P3 result file."""
from datetime import datetime
from hashlib import sha256
from io import BytesIO
import re
from uuid import NAMESPACE_URL, uuid5
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from fastapi import HTTPException
import httpx
from openpyxl import Workbook

from platform_task_workspace import WorkspaceError
from . import APPLICATION_ID

EXPORT_NAME = "sort-preview.xlsx"
GRADES = {"SCENE_MODEL": "场景模特图", "MODEL": "模特图", "WHITE": "白底图"}


def export_workbook(plan):
    book = Workbook()
    sheet = book.active
    sheet.title = "新品排序预览"
    sheet.freeze_panes = "A2"
    sheet.append(["品牌", "上架日期", "分类", "位置", "原货号", "建议货号", "新品图片级别", "清单行号"])
    for col, width in zip("ABCDEFGH", (10, 16, 10, 10, 32, 32, 18, 14)):
        sheet.column_dimensions[col].width = width
    row = 1
    for group in plan["groups"]:
        before = group["before_order"]
        products = {p["code"]: p for p in group["ordered_new_products"]}
        for i, sku in enumerate(group["proposed_order"]):
            item = products.get(sku)
            sheet.append([plan["brand"], plan["listing_date"], group["category"], i + 1,
                          before[i] if i < len(before) else None, sku,
                          GRADES[item["grade"]] if item else None, item["source_row"] if item else None])
            # Product identifiers are always text, even when they start with "=".
            row += 1
            for col in (5, 6):
                sheet.cell(row, col).data_type = "s"

    # Normalize OOXML and ZIP timestamps for byte-identical receipt recovery.
    book.properties.created = datetime(2000, 1, 1)
    raw, result = BytesIO(), BytesIO()
    book.save(raw)
    book.close()
    with ZipFile(raw) as source, ZipFile(result, "w") as output:
        for path in source.namelist():
            content = source.read(path)
            if path == "docProps/core.xml":
                content = re.sub(rb"(<dcterms:modified[^>]*>)[^<]+", rb"\g<1>2000-01-01T00:00:00Z", content)
            output.writestr(ZipInfo(path), content, compress_type=ZIP_DEFLATED)
    return result.getvalue()


def publish(client, task):
    data = export_workbook(task)
    task_id = task["task_id"]
    scope = dict(module_id="P3", application_id=APPLICATION_ID, brand_id=task["brand_id"], task_id=task_id)
    operation = uuid5(NAMESPACE_URL, f"{client.path}/{task_id}/result")
    suffix = f"/{task_id}/files/{operation}"
    checksum = sha256(data).hexdigest()

    def receipt():
        try:
            return client._request("GET", suffix, (200,))
        except WorkspaceError as exc:
            if exc.status_code == 404 and exc.code == "ARCHIVE_RECEIPT_NOT_FOUND":
                return None
            raise

    try:
        saved = receipt()
        if saved is None:
            try:
                response = client.http.put(client.path + suffix, content=data, headers={
                    "Authorization": "Bearer " + client.bearer(),
                    "Content-Type": "application/octet-stream",
                    "Content-Disposition": "attachment; filename*=UTF-8''" + EXPORT_NAME,
                    "X-File-Role": "result", "X-File-Size": str(len(data)), "X-File-SHA256": checksum,
                })
                if response.status_code in (200, 201):
                    saved = response.json()
                elif response.status_code == 409 or response.status_code >= 500:
                    saved = receipt()
                else:
                    response.raise_for_status()
            except httpx.TransportError:
                saved = receipt()
    except (WorkspaceError, ValueError) as exc:
        raise HTTPException(503, "ARCHIVE_UNCONFIRMED") from exc
    if (not isinstance(saved, dict) or saved.get("scope") != scope or saved.get("file_role") != "result"
            or saved.get("original_name") != EXPORT_NAME or saved.get("sha256") != checksum
            or type(saved.get("size")) is not int or saved["size"] != len(data)
            or not isinstance(saved.get("file_id"), str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", saved["file_id"])):
        raise HTTPException(503, "ARCHIVE_UNCONFIRMED")
    return dict(name=EXPORT_NAME, size=len(data), sha256=checksum, file_id=saved["file_id"])
