"""Strict normalization of observed Pioneer exports; no report calculations."""
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from decimal import Decimal, InvalidOperation
from hashlib import file_digest, sha256
import json
from pathlib import Path

from .domain import ReviewError, SHANGHAI, normalize_product_code, store_for_brand
from .workbooks import open_read_only


ORDER_HEADERS = ('平台订单号', '订单行ID', '商品编码', '平台商品ID', '商品名称', '渠道用户id',
                 '数量', '买家实付金额', '积分抵扣金额', '成交金额', '运费（整单）', '应收款（整单）',
                 '支付时间', '自定义标签', '交易状态')
REFUND_HEADERS = ('创建时间', '退款单号', '订单编号', '售后单号', '退款分类', '平台对接码',
                  '商品名称', '退款时间', '退款支付方式', '退款金额', '退款数量', '店铺编码')
REFUND_CLASSIFICATIONS = frozenset({'未发货仅退款', '退货退款', '补差价', '补运费'})
NON_ITEM_REFUND_CLASSIFICATIONS = frozenset({'补差价', '补运费'})
REFUND_STORE_CODES = {'ANF': 'ANF0S01', 'HCO': 'HCO0S01'}


@dataclass(frozen=True)
class OrderLine:
    order_id: str
    order_line_id: str
    sku: str
    spu_code: str | None
    product_name: str
    buyer_key: str | None
    quantity: int
    cash_amount: Decimal
    points_amount: Decimal
    deal_amount: Decimal
    order_freight: Decimal
    order_due: Decimal
    paid_at: datetime
    tags: tuple[str, ...]
    trade_status: str
    report_eligible: bool


@dataclass(frozen=True)
class OrderDataset:
    brand: str
    payment_date: date
    file_sha256: str
    source_brand_proof: str
    lines: tuple[OrderLine, ...]


@dataclass(frozen=True)
class RefundLine:
    created_at: datetime
    refund_id: str
    order_id: str
    after_sale_id: str | None
    refund_classification: str
    sku: str | None
    product_name: str
    refunded_at: datetime
    payment_method: str
    amount: Decimal
    quantity: int | None
    store_code: str
    is_freight: bool


@dataclass(frozen=True)
class RefundDataset:
    brand: str
    file_sha256: str
    lines: tuple[RefundLine, ...]


def validate_refund_as_of(dataset: RefundDataset, as_of: datetime) -> RefundDataset:
    """Require completed refund timestamps to belong to the frozen collection window.

    This checks temporal consistency only, not an unobserved refund-status field.
    The caller provides an explicit aware snapshot time; no system clock is read.
    """
    if not isinstance(dataset, RefundDataset):
        raise ReviewError('退款截止校验需要明确的退款数据')
    if not isinstance(as_of, datetime) or as_of.tzinfo is None:
        raise ReviewError('退款取数截止时刻必须包含时区')
    for row in dataset.lines:
        if (not isinstance(row.created_at, datetime) or row.created_at.tzinfo is None
                or not isinstance(row.refunded_at, datetime) or row.refunded_at.tzinfo is None):
            raise ReviewError('退款创建和完成时间必须包含时区')
        if row.created_at > as_of or row.refunded_at > as_of:
            raise ReviewError('退款记录晚于本次取数截止时刻，不能计入已完成取消')
        if row.refunded_at < row.created_at:
            raise ReviewError('退款完成时间早于创建时间，不能确认取消记录')
    return dataset


def _text(value: object, field: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ReviewError(f'{field}必须是非空文本')
    return value.strip()


def _number(value: object, field: str) -> Decimal:
    if isinstance(value, bool) or not isinstance(value, (str, int, float, Decimal)):
        raise ReviewError(f'{field}必须为非负有限金额或数量')
    try:
        number = Decimal(str(value).strip())
    except InvalidOperation as exc:
        raise ReviewError(f'{field}数值无效') from exc
    if not number.is_finite() or number < 0:
        raise ReviewError(f'{field}必须为非负有限金额或数量')
    return number


def _quantity(value: object, field: str) -> int:
    number = _number(value, field)
    if number <= 0 or number != number.to_integral_value():
        raise ReviewError(f'{field}必须为正整数')
    return int(number)


def _timestamp(value: object, field: str) -> datetime:
    if isinstance(value, str) and ('T' in value or ' ' in value.strip()):
        try:
            value = datetime.fromisoformat(value.strip())
        except ValueError as exc:
            raise ReviewError(f'{field}时间格式无效') from exc
    if not isinstance(value, datetime):
        raise ReviewError(f'{field}必须为完整时间')
    return value.replace(tzinfo=SHANGHAI) if value.tzinfo is None else value.astimezone(SHANGHAI)


def _headers(values: tuple, required: tuple[str, ...]) -> dict[str, int]:
    names = tuple(v.strip() if isinstance(v, str) else '' for v in values)
    if any(names.count(name) != 1 for name in required):
        raise ReviewError('导出表头缺失或重复，必须使用已确认的商品明细导出格式')
    return {name: names.index(name) for name in required}


def _file_hash(path: Path) -> str:
    if not isinstance(path, Path):
        raise ReviewError('导出文件需要有效路径')
    try:
        with path.open('rb') as stream:
            return file_digest(stream, 'sha256').hexdigest()
    except OSError as exc:
        raise ReviewError('导出文件无法读取') from exc


def _order_tags(value: object) -> tuple[tuple[str, ...], bool]:
    try:
        parsed = json.loads(_text(value, '自定义标签'))
    except json.JSONDecodeError as exc:
        raise ReviewError('自定义标签必须为JSON文本列表') from exc
    if not isinstance(parsed, list) or any(not isinstance(tag, str) or not tag.strip() for tag in parsed):
        raise ReviewError('自定义标签必须为JSON文本列表')
    tags = tuple(tag.strip() for tag in parsed)
    excluded = any('门店' in tag or 'SCRM' in tag.upper() or '65积分加钱' in tag for tag in tags)
    eligible = '小程序订单' in tags and not excluded
    if eligible and any(tag not in {'小程序订单', '线下扫码引流'} for tag in tags):
        raise ReviewError('小程序订单出现未确认的自定义标签，范围未知')
    return tags, eligible


def read_daily_orders(path: Path, brand: str, payment_date: date) -> OrderDataset:
    """Preserve excluded lines for refund linkage; never add repeated order freight.

    The export has no trusted brand field. Caller must separately verify the UI
    shop; source_brand_proof explicitly remains OPERATOR_SELECTED here.
    """
    store_for_brand(brand)
    if type(payment_date) is not date:
        raise ReviewError('报数支付日期必须为date')
    digest = _file_hash(path)
    start = datetime.combine(payment_date, datetime.min.time(), tzinfo=SHANGHAI)
    end = start + timedelta(days=1)
    book = open_read_only(path)
    iterator = None
    try:
        if '订单' not in book.sheetnames:
            raise ReviewError('缺少订单工作表')
        iterator = book['订单'].iter_rows(values_only=True)
        fields = _headers(next(iterator, ()), ORDER_HEADERS)
        lines = []
        line_ids = set()
        order_amounts = {}
        for row_number, row in enumerate(iterator, start=2):
            if all(v is None for v in row):
                continue
            values = {name: row[index] if index < len(row) else None for name, index in fields.items()}
            order_id = _text(values['平台订单号'], '平台订单号')
            line_id = _text(values['订单行ID'], '订单行ID')
            if line_id in line_ids:
                raise ReviewError(f'第{row_number}行订单行ID重复')
            line_ids.add(line_id)
            paid_at = _timestamp(values['支付时间'], '支付时间')
            if not start <= paid_at < end:
                raise ReviewError(f'第{row_number}行支付时间超出报数日')
            tags, eligible = _order_tags(values['自定义标签'])
            cash = _number(values['买家实付金额'], '买家实付金额')
            points = _number(values['积分抵扣金额'], '积分抵扣金额')
            deal = _number(values['成交金额'], '成交金额')
            if cash + points != deal:
                raise ReviewError(f'第{row_number}行实付与积分之和不等于成交金额')
            freight = _number(values['运费（整单）'], '运费（整单）')
            due = _number(values['应收款（整单）'], '应收款（整单）')
            if order_id in order_amounts and order_amounts[order_id] != (freight, due):
                raise ReviewError(f'第{row_number}行重复整单运费或应收款不一致')
            order_amounts[order_id] = (freight, due)
            raw_spu = values['平台商品ID']
            spu = normalize_product_code(raw_spu) if raw_spu is not None and raw_spu != '' else None
            raw_buyer = values['渠道用户id']
            buyer = _text(raw_buyer, '渠道用户id') if raw_buyer is not None and raw_buyer != '' else None
            if eligible and (spu is None or buyer is None):
                raise ReviewError(f'第{row_number}行有效订单缺少商品编码或用户标识')
            buyer_key = sha256(json.dumps([brand, payment_date.isoformat(), buyer], ensure_ascii=False).encode('utf-8')).hexdigest() if buyer else None
            lines.append(OrderLine(order_id, line_id, normalize_product_code(values['商品编码']), spu,
                                   _text(values['商品名称'], '商品名称'), buyer_key,
                                   _quantity(values['数量'], '数量'), cash, points, deal, freight, due,
                                   paid_at, tags, _text(values['交易状态'], '交易状态'), eligible))
        return OrderDataset(brand, payment_date, digest, 'OPERATOR_SELECTED', tuple(lines))
    finally:
        if iterator is not None: iterator.close()
        book.close()


def read_daily_refunds(path: Path, brand: str) -> RefundDataset:
    """Keep payment splits as individual records; quantity is not aggregated."""
    store_for_brand(brand)
    digest = _file_hash(path)
    book = open_read_only(path)
    iterator = None
    try:
        if '退款单' not in book.sheetnames:
            raise ReviewError('缺少退款单工作表')
        iterator = book['退款单'].iter_rows(values_only=True)
        fields = _headers(next(iterator, ()), REFUND_HEADERS)
        lines = []
        for row_number, row in enumerate(iterator, start=2):
            if all(v is None for v in row):
                continue
            values = {name: row[index] if index < len(row) else None for name, index in fields.items()}
            store_code = _text(values['店铺编码'], '店铺编码')
            if store_code != REFUND_STORE_CODES[brand]:
                raise ReviewError(f'第{row_number}行退款店铺编码与品牌不一致')
            classification = _text(values['退款分类'], '退款分类')
            if classification not in REFUND_CLASSIFICATIONS:
                raise ReviewError(f'第{row_number}行退款分类未确认')
            name = _text(values['商品名称'], '商品名称')
            is_freight = name == '运费'
            raw_sku, raw_quantity = values['平台对接码'], values['退款数量']
            if is_freight:
                if raw_sku not in (None, '') or raw_quantity not in (None, ''):
                    raise ReviewError(f'第{row_number}行运费退款不能带商品编码或件数')
                sku, quantity = None, None
            else:
                sku = normalize_product_code(raw_sku)
                quantity = (None if classification in NON_ITEM_REFUND_CLASSIFICATIONS and raw_quantity in (None, '')
                            else _quantity(raw_quantity, '退款数量'))
            lines.append(RefundLine(_timestamp(values['创建时间'], '创建时间'),
                                    _text(values['退款单号'], '退款单号'), _text(values['订单编号'], '订单编号'),
                                    (None if classification in NON_ITEM_REFUND_CLASSIFICATIONS and values['售后单号'] in (None, '')
                                     else _text(values['售后单号'], '售后单号')), classification, sku, name,
                                    _timestamp(values['退款时间'], '退款时间'),
                                    _text(values['退款支付方式'], '退款支付方式'),
                                    _number(values['退款金额'], '退款金额'), quantity, store_code, is_freight))
        return RefundDataset(brand, digest, tuple(lines))
    finally:
        if iterator is not None: iterator.close()
        book.close()
