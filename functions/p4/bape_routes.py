"""Price verification facade over the scoped P4 pilot task and file APIs."""
import hashlib
import json
from io import BytesIO
from zipfile import BadZipFile, ZipFile
from xml.etree.ElementTree import ParseError

from fastapi import Form, Header, HTTPException, Query, Request, Response, UploadFile
from openpyxl import load_workbook
from openpyxl.utils.exceptions import InvalidFileException

from . import chrome_bape
from .bape_pilot import validate_parameters
from .file_archive import MAX_FILE_BYTES
from .platform import digest

PREFIX = "/api/p4/v1/bape/price-verifications"


def _workbook(file):
    if not (file.filename or "").lower().endswith(".xlsx"):
        raise HTTPException(422, "BAPE_TARGET_XLSX_REQUIRED")
    content = file.file.read(MAX_FILE_BYTES + 1)
    return content, inspect_source_bytes(content)


def validate_source_archive(content, *, max_bytes=MAX_FILE_BYTES, max_expanded_bytes=80 * 1024**2):
    if len(content) > max_bytes:
        raise HTTPException(413, "BAPE_TARGET_TOO_LARGE")
    try:
        with ZipFile(BytesIO(content)) as archive:
            entries = archive.infolist()
            if len(entries) > 2000 or sum(item.file_size for item in entries) > max_expanded_bytes:
                raise HTTPException(413, "BAPE_TARGET_TOO_LARGE")
    except (BadZipFile, ValueError, KeyError, OSError):
        raise HTTPException(422, "BAPE_INVALID_WORKBOOK") from None


def inspect_source_bytes(content, *, max_bytes=MAX_FILE_BYTES, max_expanded_bytes=80 * 1024**2):
    validate_source_archive(content, max_bytes=max_bytes, max_expanded_bytes=max_expanded_bytes)
    try:
        book = load_workbook(BytesIO(content), read_only=True, data_only=False, keep_links=False)
    except (BadZipFile, ValueError, KeyError, OSError, InvalidFileException, ParseError):
        raise HTTPException(422, "BAPE_INVALID_WORKBOOK") from None
    return book


def validate_workbook_mapping(book, mapping, *, require_target=False):
    if mapping["sheet"] not in book.sheetnames:
        raise HTTPException(422, "BAPE_UNKNOWN_SHEET")
    sheet = book[mapping["sheet"]]
    sheet.reset_dimensions()
    rows = sheet.iter_rows(min_row=mapping["header_row"], values_only=True)
    header = next(rows, ())
    columns = [mapping["code_column"], mapping["price_column"]]
    if "product_column" in mapping:
        columns.append(mapping["product_column"])
    if any(col > len(header) or header[col - 1] is None or
           (require_target and not str(header[col - 1]).strip()) for col in columns):
        raise HTTPException(422, "BAPE_INVALID_FIELD_MAPPING")

    # The preview is truncated. Only the original sheet can rule out a blank target list.
    if require_target and not any(
        all(col <= len(row) and row[col - 1] is not None and str(row[col - 1]).strip() for col in columns[:2])
        for row in rows
    ):
        raise HTTPException(422, "BAPE_INVALID_FIELD_MAPPING")


def install_bape_routes(app):
    from .bape_capture_routes import install_bape_capture_routes
    install_bape_capture_routes(app)
    workspace = app.state.pilot

    @app.post(PREFIX + "/inspection")
    def inspect(request: Request, file: UploadFile, brand_id: str = Form(), application_id: str = Form(),
                shop_id: str = Form()):
        workspace.employee(request, brand_id, application_id, shop_id, "bape", "execute")
        workspace.employee(request, brand_id, application_id, shop_id, "bape", "file.upload")
        content, book = _workbook(file)
        try:
            sheets = []
            if len(book.worksheets) > 64:
                raise HTTPException(422, "BAPE_TOO_MANY_SHEETS")
            for sheet in book.worksheets:
                rows = []
                for n, cells in enumerate(sheet.iter_rows(max_row=8, max_col=40, values_only=True), 1):
                    values = [str(v)[:120] if v is not None else "" for v in cells]
                    while values and not values[-1]:
                        values.pop()
                    if values:
                        rows.append({"number": n, "values": values})
                sheets.append({"name": sheet.title, "rows": rows})
            return {"sha256": hashlib.sha256(content).hexdigest(), "sheets": sheets,
                    "mapping_confirmation_required": True}
        except (ValueError, KeyError, OSError, ParseError, BadZipFile):
            raise HTTPException(422, "BAPE_INVALID_WORKBOOK") from None
        finally:
            book.close()

    @app.post(PREFIX, status_code=202)
    def create(request: Request, file: UploadFile, brand_id: str = Form(), application_id: str = Form(),
               shop_id: str = Form(), mapping: str = Form(),
               export_confirmed: str | None = Form(default=None),
               key: str = Header(alias="Idempotency-Key", min_length=1, max_length=128)):
        workspace.employee(request, brand_id, application_id, shop_id, "bape", "execute")
        workspace.employee(request, brand_id, application_id, shop_id, "bape", "file.upload")
        chrome = chrome_bape.browser_creation(workspace, dict(
            brand_id=brand_id, application_id=application_id, shop_id=shop_id))
        if (chrome and export_confirmed != "true") or (not chrome and export_confirmed is not None):
            raise HTTPException(422, "BAPE_EXPORT_CONFIRMATION_REQUIRED")
        try:
            params = validate_parameters({"mapping": json.loads(mapping)})
        except ValueError:
            raise HTTPException(422, "BAPE_MAPPING_REJECTED_BEFORE_CREATE" if chrome else "BAPE_INVALID_FIELD_MAPPING") from None
        content, book = _workbook(file)
        try:
            if chrome:
                validate_workbook_mapping(book, params["mapping"], require_target=True)
            elif params["mapping"]["sheet"] not in book.sheetnames:
                raise HTTPException(422, "BAPE_UNKNOWN_SHEET")
        except HTTPException as exc:
            if not chrome or exc.detail not in ("BAPE_UNKNOWN_SHEET", "BAPE_INVALID_FIELD_MAPPING"):
                raise
            raise HTTPException(422, "BAPE_MAPPING_REJECTED_BEFORE_CREATE") from None
        finally:
            book.close()
        task = workspace.create(request, {"tool": "bape", "operation": "price_review", "brand_id": brand_id,
            "application_id": application_id, "shop_id": shop_id, "parameters": params,
            "standard_sha256": hashlib.sha256(content).hexdigest()}, key, **({"export_confirmed": True} if chrome else {}))
        if not task.get("execution_id"):
            workspace.original(request, task["task_id"], content, file.filename)
        return workspace.detail(request, task["task_id"])

    @app.get(PREFIX + "/submission")
    def submission(request: Request, response: Response, brand_id: str, application_id: str, shop_id: str,
                   idempotency_key: str = Query(min_length=1, max_length=128)):
        if (brand_id, application_id, shop_id) != (chrome_bape.BRAND, chrome_bape.APP, chrome_bape.SHOP):
            raise HTTPException(404, "PILOT_SCOPE_NOT_FOUND")
        owner = workspace.employee(request, brand_id, application_id, shop_id, "bape", "view")
        # Match PilotWorkspace.create exactly, including the employee partition. Never infer
        # an outcome from a list of recent tasks or compare workbook names.
        key = digest([brand_id, application_id, shop_id, idempotency_key])
        task = workspace.state.find(owner, key, (brand_id, application_id))
        scope = dict(employee_id=owner, brand_id=brand_id, application_id=application_id, shop_id=shop_id)
        response.headers["Cache-Control"] = "no-store"
        if task is None:
            return {**scope, "idempotency_key": idempotency_key, "state": "NOT_FOUND", "task_id": None}
        if (any(task.get(k) != v for k, v in scope.items()) or task.get("tool") != "bape"
                or task.get("operation") != "price_review" or not task.get("task_id")):
            raise HTTPException(503, "TASK_WORKSPACE_RESPONSE_INVALID")
        workspace.require_profile_task(task)
        return {**scope, "idempotency_key": idempotency_key, "state": "FOUND", "task_id": task["task_id"]}

    @app.get(PREFIX + "/{task_id}")
    def detail(request: Request, task_id: str):
        workspace.require_tool(task_id, "bape")
        return workspace.detail(request, task_id)
