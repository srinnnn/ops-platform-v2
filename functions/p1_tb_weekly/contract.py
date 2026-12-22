"""Only allow the two observed report widgets and one closed Shanghai week."""
from datetime import date, datetime, timedelta, timezone
from hashlib import sha256
import json

from fastapi import HTTPException, Request

from .engine import HEADERS, summarize

APP = "p1-tb-channel-weekly"
PROJECT = "ToryBurch线上精品店"
WIDGET = {"uv": 35605880, "paid": 35605737}
SHANGHAI = timezone(timedelta(hours=8))
LIMIT = 8 << 20


def now():
    return datetime.now(SHANGHAI).isoformat(timespec="microseconds")


def latest():
    today = datetime.now(SHANGHAI).date()
    return today - timedelta(days=(today.weekday() + 1) % 7 + 7)


def encode(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def digest(value):
    return sha256(encode(value)).hexdigest()


def require(ok, reason="请核对所选周和有数报表。", status=422):
    if not ok:
        raise HTTPException(status, reason)


def unique_pairs(items):
    result = dict(items)
    if len(items) != len(result):
        raise ValueError
    return result


async def body(request: Request, keys, limit=16384):
    require(request.headers.get("content-type", "").split(";")[0] == "application/json")
    buf = bytearray()
    async for chunk in request.stream():
        require(len(buf) + len(chunk) <= limit, "本次数据超过容量，请联系管理员核对。", 413)
        buf.extend(chunk)
    try:
        data = json.loads(buf, object_pairs_hook=unique_pairs)
        encode(data)
    except (ValueError, RecursionError, UnicodeError):
        raise HTTPException(422, "提交的数据格式不正确。") from None
    require(isinstance(data, dict) and set(data) == set(keys))
    return data


def week(start):
    try:
        first = date.fromisoformat(start)
    except (ValueError, TypeError):
        raise HTTPException(422, "请选择完整周。") from None
    require(first.isoformat() == start and first.weekday() == 6 and date(1900, 1, 1) <= first <= latest(),
            "只可生成已经结束的周日到周六。")
    return (first + timedelta(days=6)).isoformat()


def check_rules(rules):
    require(isinstance(rules, list) and 1 <= len(rules) <= 30, "请保留 1 至 30 条规则。")
    seen = set()
    names = {}
    for rule in rules:
        require(isinstance(rule, dict) and set(rule) == {"prefix", "channel"})
        for value in rule.values():
            require(isinstance(value, str) and 1 <= len(value) <= 40 and value == value.strip()
                    and value.isprintable(), "请填写 1 至 40 字，不要在开头或结尾留空。")
        label = rule["channel"]
        require(label not in ("总计", "(空白)", "（空白）") and
                names.setdefault(label.casefold(), label) == label, "请使用可区分的渠道名称。")
        require(rule["prefix"] not in seen, "渠道描述开头不能重复。")
        seen.add(rule["prefix"])
    return rules


CAPTURE = {"project", "start", "end", "widget", "headers", "total", "pages", "task_id", "page_size", "terminal_page"}


def validate_capture(kind, data, run):
    require(kind in WIDGET and set(data) == CAPTURE and data["task_id"] == run["job_id"]
            and data["project"] == PROJECT and data["widget"] == WIDGET[kind]
            and data["start"] == run["report_date"] and data["end"] == run["end"],
            "店铺、报表或日期与本次周报不一致。")
    require(data["headers"] == HEADERS[kind], "有数字段发生变化，请核对数据字典。")
    require(type(data["total"]) is int and data["total"] > 0, "本周没有明细，未生成文件。")
    require(isinstance(data["pages"], list) and 1 <= len(data["pages"]) <= 31
            and type(data["page_size"]) is int and data["page_size"] == 2000
            and type(data["terminal_page"]) is int and data["terminal_page"] == len(data["pages"]) + 1,
            "尚未核实有数最后一页，请重新读取。")
    rows = []
    keys = set()
    days = set()
    for index, page in enumerate(data["pages"], 1):
        require(isinstance(page, dict) and set(page) == {"page", "rows"} and type(page["page"]) is int
                and page["page"] == index and isinstance(page["rows"], list)
                and 0 < len(page["rows"]) <= data["page_size"]
                and (index == len(data["pages"]) or len(page["rows"]) == data["page_size"]),
                "有数明细缺页或顺序异常。")
        for row in page["rows"]:
            require(isinstance(row, list) and len(row) == len(HEADERS[kind])
                    and all(val is None or type(val) in (str, float, int) for val in row))
            try:
                day = date.fromisoformat(str(row[0])).isoformat()
            except ValueError:
                raise HTTPException(422, "请核对有数明细的日期。") from None
            require(day == row[0] and run["report_date"] <= day <= run["end"], "明细包含其他周。")
            key = (day, *row[1:5])
            require(key not in keys, "有数重复返回同日同渠道明细。")
            keys.add(key)
            rows.append(row)
            days.add(day)
    require(len(rows) == data["total"] and len(days) == 7, "有数返回的行数或日期不完整。")
    try:
        summarize(kind, rows, run["rules"])
    except (ValueError, ArithmeticError):
        raise HTTPException(422, "明细格式异常，请核对有数字段。") from None
    return rows
