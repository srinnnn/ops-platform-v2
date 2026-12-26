"""TB 单周报表。明细、透视缓存和试算共用一套字段与分组计算。"""

from datetime import date, datetime
from decimal import Decimal, Inexact, InvalidOperation, Overflow, localcontext
import re

from .pivot import make_xlsx


_TRAFFIC = ["PV", "UV", "加车次数", "加车人数", "下单人数", "下单订单数", "下单金额", "下单商品数"]
_SALES = ["成交订单数", "成交金额", "客单价", "笔单价"]
_REFUNDS = ["UV支付转化率", "支付商品数", "退款人数", "退款订单数", "退款金额", "退款商品数"]
HEADERS = {
    "uv": ["日期", "一级渠道", "小程序场景值", "一级渠道编码", "场景值ID",
           *_TRAFFIC, "成交人数", *_SALES, *_REFUNDS],
    "paid": ["日期", "一级引流渠道", "渠道描述", "一级引流渠道编码", "渠道编码",
             *_TRAFFIC, "成交用户数", *_SALES, "UV价值", *_REFUNDS],
}
DEFAULT_RULES = [
    {"prefix": "朋友圈", "channel": "朋友圈广告"},
    {"prefix": "订阅号", "channel": "订阅号广告"},
    {"prefix": "品专", "channel": "搜索品专"},
]
_METRICS = ("成交金额", "UV", "成交订单数")
_FRACTIONAL = {"下单金额", "成交金额", "客单价", "笔单价", "UV价值", "UV支付转化率", "退款金额"}
_BAD_XML = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]")
_NUMBER = re.compile(r"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[Ee][+-]?[0-9]+)?")


def _text(value):
    if not isinstance(value, str) or len(value) > 32767 or _BAD_XML.search(value):
        raise ValueError("文字含有不支持的字符或过长")
    return value


def _mapping(rules):
    if not isinstance(rules, list):
        raise ValueError("请提供周报渠道规则")
    mapping = {}
    for rule in rules:
        if not isinstance(rule, dict):
            raise ValueError("请核对周报渠道规则")
        prefix = _text(rule.get("prefix"))
        channel = _text(rule.get("channel"))
        if not prefix.strip() or not channel.strip() or prefix in mapping:
            raise ValueError("请填写渠道前缀和周报渠道，前缀不能重复")
        mapping[prefix] = channel
    return mapping


def _day(value):
    if isinstance(value, datetime):
        value = value.date()
    if isinstance(value, date):
        return value
    text = str(value)
    if re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{8}", text):
        try:
            return datetime.strptime(text.replace("-", ""), "%Y%m%d").date()
        except ValueError:
            pass
    raise ValueError("请核对年月日")


def _number(value, field):
    raw = str(value).strip()
    if len(raw) > 128 or not _NUMBER.fullmatch(raw):
        raise ValueError("请填写有效的数字")
    try:
        n = Decimal(raw)
    except InvalidOperation:
        raise ValueError("请填写有效的数字") from None
    if not n.is_finite() or not -307 <= n.adjusted() <= 307:
        raise ValueError("数值超出工作簿可用范围")
    if field not in _FRACTIONAL and n != n.to_integral_value():
        raise ValueError("请填写整数")
    return n


def _cell(value, field, index):
    if index == 0:
        return _day(value)
    if value is None or value == "":
        return None
    if index == 1 or field == "渠道描述":
        return _text(value)
    if index < 5 and isinstance(value, str):
        # 导出的场景名和编码可能本身为文本（如带前导零的编码）。
        return _text(value)
    return _number(value, field)


def _prepare(kind, rows, rules):
    if kind not in ("uv", "paid") or not isinstance(rows, list) or not rows:
        raise ValueError("请选择有明细的周报")
    if len(rows) > 1_048_574:
        raise ValueError("明细超过工作簿行数限制")
    headers = HEADERS[kind].copy()
    mapping = _mapping(rules) if kind == "paid" else {}
    details = []
    for number, row in enumerate(rows, 2):
        if not isinstance(row, (list, tuple)) or len(row) != len(headers):
            raise ValueError(f"明细第 {number} 行应有 {len(headers)} 列，请核对来源")
        values = []
        for i, (field, value) in enumerate(zip(headers, row)):
            try:
                values.append(_cell(value, field, i))
            except ValueError as error:
                raise ValueError(f"明细第 {number} 行的“{field}”有误，{error}") from None
        if kind == "paid":
            description = values[2] or ""
            values.insert(3, next((name for key, name in mapping.items()
                                   if description.startswith(key)), None))
        details.append(values)
    if kind == "paid":
        headers.insert(3, "周报渠道")
    return headers, details, 3 if kind == "paid" else 1


def _aggregate(headers, details, group):
    indexes = [headers.index(field) for field in _METRICS]
    # 原透视表覆盖明细下方的空行。空白组没有有效数字时各指标留空。
    sums = {None: [None] * len(indexes)}
    total = [None] * len(indexes)
    # Excel 以 15 位有效数字保存数值，拒绝会被静默舍入的指标和合计。
    with localcontext() as ctx:
        ctx.prec = 15
        ctx.Emax = 307
        ctx.traps[Inexact] = ctx.traps[Overflow] = True
        for row in details:
            bucket = sums.setdefault(row[group], [None] * len(indexes))
            for i, column in enumerate(indexes):
                value = row[column]
                if value is not None:
                    try:
                        bucket[i] = (bucket[i] or 0) + value
                        total[i] = (total[i] or 0) + value
                    except (Inexact, Overflow):
                        raise ValueError(f"“{headers[column]}”或其合计超出工作簿可保留的精度") from None
    # 常用汉字的 GB 排序与样表拼音顺序一致，英文在前、空白在后。
    labels = sorted((key for key in sums if key is not None), key=lambda s: s.encode("gb18030"))
    result = [[label, *sums[label]] for label in [*labels, None]]
    result.append(["总计", *total])
    return result


def summarize(kind: str, rows: list[list], rules: list[dict]) -> list[dict]:
    result = _aggregate(*_prepare(kind, rows, rules))
    return [
        {"channel": channel, "amount": format(amount, "f") if amount is not None else None,
         "uv": int(uv) if uv is not None else None,
         "orders": int(orders) if orders is not None else None}
        for channel, amount, uv, orders in result
    ]


def build_workbook(kind: str, rows: list[list], rules: list[dict], stamp: datetime) -> bytes:
    if not isinstance(stamp, datetime):
        raise ValueError("请提供报表的生成时间")
    headers, details, group = _prepare(kind, rows, rules)
    summary = _aggregate(headers, details, group)
    title = "二级渠道明细表" if kind == "uv" else "引流渠道明细表"
    return make_xlsx(f"{title}-{stamp:%Y-%m-%d %H-%M-%S}", headers, details,
                     group, _METRICS, summary)
