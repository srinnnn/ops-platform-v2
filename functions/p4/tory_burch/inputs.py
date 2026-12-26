"""Bounded, single-week input for the two report widgets."""
from datetime import date, datetime, timedelta, timezone
from io import BytesIO
import json
from zipfile import ZipFile

from fastapi import HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from openpyxl import load_workbook
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser

from ..core_files import canonical
from .engine import HEADERS, _day

SHANGHAI = timezone(timedelta(hours=8))
PROJECT = "ToryBurch线上精品店"
WIDGET = {"uv": 35605880, "paid": 35605737}
LIMIT = 10 << 20
MAX_ROWS = 31 * 2000


def require(condition):
    if not condition:
        raise ValueError("INVALID_WEEKLY_DETAILS")


def week(data):
    require(isinstance(data, dict) and set(data) == {"week_start", "week_end"})
    start, end = date.fromisoformat(data["week_start"]), date.fromisoformat(data["week_end"])
    require(start.isoformat() == data["week_start"] and end.isoformat() == data["week_end"])
    require(date(1900, 1, 1) <= start and start.weekday() == 6 and end - start == timedelta(days=6)
            and end < datetime.now(SHANGHAI).date())
    return data


def unique(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs))
    return result


def parse_json(raw):
    return json.loads(raw, object_pairs_hook=unique)


async def bounded(request, limit):
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > limit:
            raise HTTPException(413, "WEEKLY_FILE_TOO_LARGE")
        yield chunk


async def json_body(request: Request, limit=4096):
    if request.headers.get("content-type", "").split(";")[0] != "application/json":
        raise HTTPException(415, "JSON_REQUIRED")
    raw = b"".join([chunk async for chunk in bounded(request, limit)])
    try:
        return await run_in_threadpool(parse_json, raw)
    except (ValueError, RecursionError):
        raise HTTPException(422, "INVALID_JSON") from None


async def sources(request):
    if request.headers.get("content-type", "").split(";")[0] == "multipart/form-data":
        parser = MultiPartParser(request.headers, bounded(request, 2 * LIMIT + 65536), max_files=2, max_fields=0)
        try:
            form = await parser.parse()
        except MultiPartException:
            raise ValueError from None
        try:
            require(set(form) == set(HEADERS) and len(form.multi_items()) == 2)
            result = {}
            for kind, file in form.items():
                require(isinstance(file, UploadFile) and file.filename and file.size)
                if file.size > LIMIT:
                    raise HTTPException(413, "WEEKLY_FILE_TOO_LARGE")
                ext = file.filename.lower().split(".")[-1]
                require("." in file.filename and ext in ("xlsx", "json"))
                result[kind] = (ext, await file.read())
            return result
        finally:
            await form.close()
    data = await json_body(request, 2 * LIMIT + 65536)
    if data == {}:
        return None  # Resume from already archived originals only.
    require(isinstance(data, dict) and set(data) == set(HEADERS))
    return {kind: ("json", canonical(value)) for kind, value in data.items()}


def spreadsheet(raw, headers):
    with ZipFile(BytesIO(raw)) as archive:
        parts = archive.infolist()
        require(len(parts) <= 512 and sum(p.file_size for p in parts) <= 64 << 20)
        require(len({p.filename for p in parts}) == len(parts))
        require(all("vbaproject" not in p.filename.lower() for p in parts))
    book = load_workbook(BytesIO(raw), read_only=True, data_only=False, keep_links=False)
    try:
        require(len(book.worksheets) == 1)
        sheet = book.worksheets[0]
        sheet.reset_dimensions()
        rows = []
        for index, cells in enumerate(sheet.iter_rows()):
            require(index <= MAX_ROWS and len(cells) <= len(headers))
            require(all(c.data_type not in ("f", "e", "b") for c in cells))
            values = [c.value for c in cells]
            if index == 0:
                require(values == headers)
            elif any(v is not None for v in values):
                rows.append(values + [None] * (len(headers) - len(values)))
        return rows
    finally:
        book.close()


def json_rows(data, kind, task):
    if isinstance(data, list):
        return data
    require(isinstance(data, dict) and data.get("headers") == HEADERS[kind])
    if set(data) == {"headers", "rows"}:
        return data["rows"]
    require(set(data) == {"headers", "project", "widget", "start", "end", "task_id", "pages",
                          "page_size", "terminal_page", "total"})
    require(data["project"] == PROJECT and data["widget"] == WIDGET[kind]
            and data["task_id"] == task["task_id"] and data["start"] == task["week_start"]
            and data["end"] == task["week_end"])
    pages = data["pages"]
    require(isinstance(pages, list) and 1 <= len(pages) <= 31 and data["page_size"] == 2000
            and data["terminal_page"] == len(pages) + 1)
    rows = []
    for index, page in enumerate(pages, 1):
        require(isinstance(page, dict) and set(page) == {"page", "rows"} and type(page["page"]) is int
                and page["page"] == index and isinstance(page["rows"], list)
                and 0 < len(page["rows"]) <= 2000 and (index == len(pages) or len(page["rows"]) == 2000))
        rows.extend(page["rows"])
    require(type(data["total"]) is int and len(rows) == data["total"])
    return rows


def read_details(task, kind, ext, raw):
    if len(raw) > LIMIT:
        raise HTTPException(413, "WEEKLY_FILE_TOO_LARGE")
    if ext == "xlsx":
        try:
            rows = spreadsheet(raw, HEADERS[kind])
        except Exception as exc:
            raise ValueError("INVALID_WORKBOOK") from exc
    else:
        rows = json_rows(parse_json(raw), kind, task)
    require(isinstance(rows, list) and 0 < len(rows) <= MAX_ROWS)
    days, keys = set(), set()
    for row in rows:
        require(isinstance(row, list) and len(row) == len(HEADERS[kind]))
        day = _day(row[0]).isoformat()
        require(task["week_start"] <= day <= task["week_end"])
        key = (day, *row[1:5])
        require(key not in keys)
        keys.add(key)
        days.add(day)
    require(len(days) == 7)
    return rows
