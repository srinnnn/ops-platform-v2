"""Confirmed daily report calculations; source collection remains separately gated."""
from collections import defaultdict
from dataclasses import asdict, dataclass, replace
from datetime import date, timedelta
from decimal import Decimal, ROUND_HALF_UP
from itertools import islice
import re

from .daily_inputs import DailyTraffic
from .daily_prices import PRICE_FIELD_HEADERS, PRICE_HEADER_SCAN_ROWS, PRICE_REQUIRED_FIELDS, _price_header_candidates
from .daily_trade import OrderDataset, RefundDataset
from ..domain import ReviewError, normalize_product_code
from .domain import store_for_brand
from .workbooks import Workbook

ZERO = Decimal(0)


@dataclass(frozen=True)
class PriceSheetSelection:
    source: Workbook
    sheet_name: str
    period_year: int
    column_mapping: dict[str, int] | None = None

    def __post_init__(self):
        if (not isinstance(self.sheet_name, str) or not self.sheet_name.strip()
                or type(self.period_year) is not int or not 1 <= self.period_year <= 9999):
            raise ReviewError('价格选择需要有效文件、工作表和明确年份')
        if self.column_mapping is not None:
            if (not isinstance(self.column_mapping, dict)
                    or any(key not in set(PRICE_FIELD_HEADERS) | {'price_flag'} or type(index) is not int or index < 0
                           for key, index in self.column_mapping.items())
                    or len(set(self.column_mapping.values())) != len(self.column_mapping)):
                raise ReviewError('价格字段映射需要不重复的非负整数列号')


@dataclass(frozen=True)
class PriceTag:
    code: str
    flag: str
    gender: str | None
    file_sha256: str
    sheet_name: str
    row_number: int
    period_start: date
    period_end: date


@dataclass(frozen=True)
class PriceTagResult:
    tags: dict[str, PriceTag]
    issues: tuple[dict, ...]
    duplicate_rows: int


@dataclass(frozen=True)
class DailyMetrics:
    brand: str
    payment_date: date
    paid_merchandise: Decimal
    cancelled_merchandise: Decimal
    net_merchandise: Decimal
    paid_freight: Decimal
    cancelled_freight: Decimal
    net_freight: Decimal
    sales: Decimal
    buyers: int
    orders: int
    units: int
    uv: int
    aov: Decimal | None
    unit_price: Decimal | None
    conversion_rate: Decimal | None
    gender_sales: dict[str, Decimal]
    flag_sales: dict[str, Decimal]
    audit: dict[str, int]
    gross_metrics: dict
    cancellation_data_available: bool = True
    include_rprl: bool = True

    def to_dict(self) -> dict:
        result = asdict(self)
        result['payment_date'] = self.payment_date.isoformat()
        for name in ('paid_merchandise', 'cancelled_merchandise', 'net_merchandise',
                     'paid_freight', 'cancelled_freight', 'net_freight', 'sales',
                     'aov', 'unit_price', 'conversion_rate'):
            result[name] = str(result[name]) if result[name] is not None else None
        for name in ('gender_sales', 'flag_sales'):
            result[name] = {key: str(value) for key, value in result[name].items()}
        for key, value in self.gross_metrics.items():
            if isinstance(value, Decimal):
                result['gross_metrics'][key] = str(value)
            elif isinstance(value, dict):
                result['gross_metrics'][key] = {name: str(amount) for name, amount in value.items()}
        return result


def default_comparison_date(report_date: date) -> date:
    if type(report_date) is not date:
        raise ReviewError('报数日期需要date')
    try:
        comparison = report_date.replace(year=report_date.year - 1)
    except ValueError as exc:
        raise ReviewError('去年不存在同月同日，请手动选择同比日期') from exc
    return comparison + timedelta(days=1) if report_date.year == 2026 and report_date <= date(2026, 11, 12) else comparison


def _price_period(value: object, year: int) -> tuple[date, date]:
    if type(year) is not int or not 1 <= year <= 9999 or not isinstance(value, str):
        raise ReviewError('价格有效期需要明确年份和文本区间')
    text = value.strip()
    short = re.fullmatch(r'(\d{1,2})\.(\d{1,2})\s*[-~～至]\s*(\d{1,2})\.(\d{1,2})', text)
    full = re.fullmatch(r'(\d{4})-(\d{1,2})-(\d{1,2})\s*[~～至]\s*(\d{4})-(\d{1,2})-(\d{1,2})', text)
    try:
        if short:
            a, b, c, d = map(int, short.groups())
            start, end = date(year, a, b), date(year, c, d)
        elif full:
            a, b, c, d, e, f = map(int, full.groups())
            start, end = date(a, b, c), date(d, e, f)
        else:
            raise ReviewError('价格有效期格式未确认')
    except ValueError as exc:
        raise ReviewError('价格有效期日期无效') from exc
    if start > end:
        raise ReviewError('价格有效期结束早于开始，需明确跨年日期')
    return start, end


def _price_gender(explicit: object, note: object, brand: str) -> str | None:
    gender = explicit.strip() if isinstance(explicit, str) else None
    if gender in ('', None):
        gender = None
    elif gender not in {'男', '女'}:
        raise ReviewError('价格性别值未确认')
    note_gender = note.strip()[len(brand):] if isinstance(note, str) and note.strip() in {brand+'男', brand+'女'} else None
    if gender and note_gender and gender != note_gender:
        raise ReviewError('价格性别与时间备注冲突')
    return gender or note_gender


def read_daily_price_tags(selections: tuple[PriceSheetSelection, ...], brand: str,
                          report_date: date, required_codes: tuple[str, ...]) -> PriceTagResult:
    store_for_brand(brand)
    if type(report_date) is not date:
        raise ReviewError('价格匹配需要有效报数日期')
    required = {normalize_product_code(code) for code in required_codes}
    active: dict[str, list[PriceTag]] = defaultdict(list)
    issues = []
    seen = set()
    duplicates = 0
    for selection in selections:
        with selection.source.rows(selection.sheet_name) as iterator:
            fields = None
            header_number = 0
            for number, header in enumerate(iterator, 1):
                if number > PRICE_HEADER_SCAN_ROWS:
                    break
                candidates = _price_header_candidates(header)
                if not all(candidates[field] for field in ('brand', 'code', 'price_flag')):
                    continue
                fields = {field: values[0] for field, values in candidates.items() if len(values) == 1}
                if selection.column_mapping:
                    for field, index in selection.column_mapping.items():
                        if field not in candidates or type(index) is not int or index < 0 or index >= len(header):
                            raise ReviewError('价格字段映射无效')
                        fields[field] = index
                if any(field not in fields for field in PRICE_REQUIRED_FIELDS) or len(set(fields.values())) != len(fields):
                    raise ReviewError('价格表头缺失或重复，请确认字段映射')
                header_number = number
                break
            if fields is None or not header_number:
                raise ReviewError('价格表头无法识别')
            for number, row in enumerate(iterator, header_number + 1):
                values = {field: row[index] if index < len(row) else None for field, index in fields.items()}
                source_brand = values['brand'].strip() if isinstance(values['brand'], str) else None
                if source_brand != brand:
                    continue
                raw = values['code']
                if not isinstance(raw, str) or raw.strip() not in required:
                    continue
                code = normalize_product_code(raw)
                try:
                    start, end = _price_period(values['effective_period'], selection.period_year)
                    if not start <= report_date <= end:
                        continue
                    flag = values['price_flag'].strip() if isinstance(values['price_flag'], str) else ''
                    if flag not in {'RP', 'RL'}:
                        raise ReviewError('价格标签不是明确RP或RL')
                    gender = _price_gender(values.get('gender'), values.get('time_note'), brand)
                    identity = (code, flag, gender, start, end, values.get('gender'), values.get('time_note'))
                    if identity in seen:
                        duplicates += 1
                        continue
                    seen.add(identity)
                    active[code].append(PriceTag(code, flag, gender, selection.source.sha256, selection.sheet_name, number, start, end))
                except ReviewError as exc:
                    issues.append({'code': code, 'sheet_name': selection.sheet_name, 'row_number': number, 'reason': str(exc)})
    tags = {}
    invalid = {issue['code'] for issue in issues}
    for code in sorted(required):
        matches = active.get(code, [])
        if len(matches) != 1:
            issues.append({'code': code, 'reason': '报数日价格标签缺失' if not matches else '报数日存在重叠价格记录'})
        elif code not in invalid:
            tags[code] = matches[0]
    return PriceTagResult(tags, tuple(issues), duplicates)


def read_daily_gender_tags(selections, brand, required_codes):
    required = set(required_codes)
    found = {}
    issues = []
    for selection in selections:
        with selection.source.rows(selection.sheet_name) as rows:
            for header_number, row in enumerate(islice(rows, PRICE_HEADER_SCAN_ROWS), 1):
                candidates = _price_header_candidates(row)
                if len(candidates['brand']) == len(candidates['code']) == 1:
                    fields = {key: indexes[0] for key, indexes in candidates.items() if len(indexes) == 1}
                    break
            else:
                raise ReviewError('价格表缺少 Brand 或商品编号，请检查表头')
            for number, row in enumerate(rows, header_number + 1):
                values = {key: row[index] if index < len(row) else None for key, index in fields.items()}
                if str(values['brand']).strip() != brand or values['code'] is None:
                    continue
                code = str(values['code']).strip()
                if code not in required:
                    continue
                try:
                    gender = _price_gender(values.get('gender'), values.get('time_note'), brand)
                except ReviewError as exc:
                    issues.append({'code': code, 'reason': str(exc)})
                    continue
                if gender:
                    if code in found and found[code].gender != gender:
                        issues.append({'code': code, 'reason': '参考表性别冲突'})
                    found[code] = PriceTag(code, '', gender, '', selection.sheet_name, number, date.min, date.max)
    return PriceTagResult(found, tuple(issues), 0)


def _gender(title: str, price_gender: str | None) -> str:
    genders = [gender for gender in ('男', '女') if gender+'装' in title or re.search(r'(?:^|\s)'+gender+r'(?=\s|$)', title)]
    if len(genders) > 1 or (genders and price_gender and genders[0] != price_gender):
        raise ReviewError('订单标题性别与价格标签冲突')
    gender = genders[0] if genders else price_gender
    if gender not in {'男', '女'}:
        raise ReviewError('商品性别无法确认')
    return gender


def calculate_daily_metrics(orders: OrderDataset, refunds: tuple[RefundDataset, ...],
                             traffic: DailyTraffic, price_tags: PriceTagResult, *, include_rprl: bool = True,
                             confirmed_genders: dict[str,str] | None = None, cancellation_data_available: bool = True) -> DailyMetrics:
    confirmed_genders = confirmed_genders or {}
    if any(not isinstance(code,str) or not code.strip() or gender not in ('男','女') for code,gender in confirmed_genders.items()):
        raise ReviewError('人工性别确认无效')
    if not cancellation_data_available and refunds:
        raise ReviewError('未提供取消数据的期间不能同时输入退款')
    if traffic.brand != orders.brand or any(r.brand != orders.brand for r in refunds):
        raise ReviewError('订单、退款或流量品牌不一致')
    traffic_rows = [r for r in traffic.rows if r.report_date == orders.payment_date]
    if len(traffic_rows) != 1:
        raise ReviewError('报数日流量缺失或重复')
    if price_tags.issues:
        raise ReviewError(f"请检查价格表，{price_tags.issues[0]['reason']}")
    eligible = [line for line in orders.lines if line.report_eligible]
    line_map = {line.order_line_id: line for line in eligible}
    if len(line_map) != len(eligible):
        raise ReviewError('订单行ID重复')
    order_ids = {line.order_id for line in eligible}
    if any(not line.report_eligible and line.order_id in order_ids for line in orders.lines):
        raise ReviewError('同订单混合有效和排除商品，整单运费范围无法确认')
    sku_lines = defaultdict(list)
    freight_by_order = {}
    cancelled = defaultdict(lambda: ZERO)
    quantities = defaultdict(int)
    by_order = defaultdict(list)
    for line in eligible:
        by_order[line.order_id].append(line)
        sku_lines[(line.order_id, line.sku)].append(line)
        if line.order_id in freight_by_order and freight_by_order[line.order_id] != line.order_freight:
            raise ReviewError('同订单整单运费不一致')
        freight_by_order[line.order_id] = line.order_freight
    audit = {'ignored_refund_rows': 0, 'duplicate_refund_rows': 0, 'excluded_order_rows': len(orders.lines)-len(eligible),
             'cancel_refund_groups': 0, 'cancelled_units': 0}
    groups = {}
    seen_refunds = {}
    refund_classes = {}
    cancelled_freight_by_order = defaultdict(lambda: ZERO)
    for dataset in refunds:
        local_seen = set()
        for refund in dataset.lines:
            if refund in local_seen:
                raise ReviewError('同来源退款记录重复，无法确认是否重复扣减')
            local_seen.add(refund)
            if refund in seen_refunds:
                if seen_refunds[refund] == dataset.file_sha256:
                    raise ReviewError('同来源退款文件重复')
                audit['duplicate_refund_rows'] += 1
                continue
            seen_refunds[refund] = dataset.file_sha256
            identity = (refund.refund_id, refund.order_id, refund.sku)
            if refund.order_id in order_ids:
                if identity in refund_classes and refund_classes[identity] != refund.refund_classification:
                    raise ReviewError('同退款记录分类冲突，无法确认取消范围')
                refund_classes[identity] = refund.refund_classification
            if refund.refund_classification != '未发货仅退款' or refund.order_id not in order_ids:
                audit['ignored_refund_rows'] += 1
                continue
            if refund.is_freight and (refund.sku is not None or refund.quantity is not None):
                raise ReviewError('运费退款不应含商品或件数')
            key = (refund.refund_id, refund.order_id, refund.sku)
            group = groups.setdefault(key, {'quantity': refund.quantity, 'cash': ZERO, 'methods': set(), 'freight': refund.is_freight})
            if group['quantity'] != refund.quantity or group['freight'] != refund.is_freight:
                raise ReviewError('同退款不同支付方式的件数或类型冲突')
            if refund.payment_method in group['methods']:
                raise ReviewError('退款相同支付方式重复，无法确认扣减')
            group['methods'].add(refund.payment_method)
            if refund.payment_method != '积分支付':
                group['cash'] += refund.amount
    for (_, order_id, sku), group in groups.items():
        audit['cancel_refund_groups'] += 1
        if group['freight']:
            cancelled_freight_by_order[order_id] += group['cash']
            continue
        matches = sku_lines.get((order_id, sku), [])
        if len(matches) != 1:
            raise ReviewError('取消明细无法唯一关联订单商品行')
        line = matches[0]
        if type(group['quantity']) is not int or group['quantity'] <= 0:
            raise ReviewError('取消商品缺少有效件数')
        cancelled[line.order_line_id] += group['cash']
        quantities[line.order_line_id] += group['quantity']
    paid_merchandise = sum((line.cash_amount for line in eligible), ZERO)
    cancelled_merchandise = sum(cancelled.values(), ZERO)
    genders = {'男': ZERO, '女': ZERO}
    flags = {'RP': ZERO, 'RL': ZERO}
    buyers = set()
    valid_orders = set()
    units = 0
    balanced_full_orders = set()
    for order_id, rows in by_order.items():
        if (all(quantities[line.order_line_id] == line.quantity for line in rows)
                and sum((cancelled[line.order_line_id] for line in rows), ZERO) == sum((line.cash_amount for line in rows), ZERO)):
            balanced_full_orders.add(order_id)
    gross_genders = {'男': ZERO, '女': ZERO}
    gross_flags = {'RP': ZERO, 'RL': ZERO}
    gross_buyers = set()
    gross_units = 0
    for line in eligible:
        net_cash = line.cash_amount - cancelled[line.order_line_id]
        net_units = line.quantity - quantities[line.order_line_id]
        if line.order_id in balanced_full_orders and net_cash != ZERO:
            audit['allocation_adjusted_lines'] = audit.get('allocation_adjusted_lines',0)+1
            net_cash = ZERO
        if net_cash < ZERO or net_units < 0:
            raise ReviewError('取消超过原支付金额或原商品件数')
        tag = price_tags.tags.get(line.spu_code)
        if include_rprl and (tag is None or tag.code != line.spu_code or tag.flag not in {'RP', 'RL'} or not tag.period_start <= orders.payment_date <= tag.period_end):
            raise ReviewError('有效商品缺少报数日RP/RL价格标签')
        fallback = tag.gender if tag else None
        confirmed = confirmed_genders.get(line.spu_code)
        if confirmed and fallback and confirmed != fallback:
            raise ReviewError('人工性别与参考表冲突')
        gender = _gender(line.product_name, confirmed or fallback)
        genders[gender] += net_cash
        gross_genders[gender] += line.cash_amount
        if include_rprl:
            flags[tag.flag] += net_cash
            gross_flags[tag.flag] += line.cash_amount
        if not line.buyer_key:
            raise ReviewError('商品缺少买家标识')
        gross_buyers.add(line.buyer_key)
        gross_units += line.quantity
        if net_units:
            if not line.buyer_key:
                raise ReviewError('有效商品缺少买家标识')
            buyers.add(line.buyer_key)
            valid_orders.add(line.order_id)
            units += net_units
    paid_freight = sum(freight_by_order.values(), ZERO)
    for order_id, amount in cancelled_freight_by_order.items():
        if amount > freight_by_order[order_id]:
            raise ReviewError('取消运费超过原订单运费')
    cancelled_freight = sum(cancelled_freight_by_order.values(), ZERO)
    net_merchandise = paid_merchandise - cancelled_merchandise
    net_freight = paid_freight - cancelled_freight
    if sum(genders.values(), ZERO) != net_merchandise or (include_rprl and sum(flags.values(), ZERO) != net_merchandise):
        raise ReviewError('商品拆分与商品销售额不一致')
    sales = net_merchandise + net_freight
    uv = traffic_rows[0].uv
    audit['cancelled_units'] = sum(quantities.values())
    return DailyMetrics(orders.brand, orders.payment_date, paid_merchandise, cancelled_merchandise,
                        net_merchandise, paid_freight, cancelled_freight, net_freight, sales,
                        len(buyers), len(valid_orders), units, uv, sales/len(buyers) if buyers else None,
                        sales/units if units else None, Decimal(len(buyers))/uv if uv else None,
                        genders, flags, audit,
                        {'sales':paid_merchandise+paid_freight,'buyers':len(gross_buyers),'units':gross_units,
                         'orders':len(order_ids),'aov':(paid_merchandise+paid_freight)/len(gross_buyers) if gross_buyers else None,
                         'unit_price':(paid_merchandise+paid_freight)/gross_units if gross_units else None,
                         'conversion_rate':Decimal(len(gross_buyers))/uv if uv else None,
                         'gender_sales':gross_genders,'flag_sales':gross_flags}, cancellation_data_available, include_rprl)


def _formatted(value: Decimal | None, divisor: Decimal = Decimal(1), places: int = 0) -> str:
    if value is None:
        return '暂无'
    return str((value/divisor).quantize(Decimal(1).scaleb(-places), rounding=ROUND_HALF_UP))


def _yoy(current: Decimal | int | None, prior: Decimal | int | None) -> str:
    if current is None or prior is None or prior == 0:
        return '暂无'
    value = (Decimal(current)/Decimal(prior)-1)*100
    return ('+' if value > 0 else '') + _formatted(value) + '%'


def _share(value: Decimal, total: Decimal) -> str:
    return _formatted(value/total*100)+'%' if total else '暂无'


def _percent(value: Decimal | None) -> str:
    return _formatted(value*100, places=1)+'%' if value is not None else '暂无'


def _gross(metrics: DailyMetrics) -> DailyMetrics:
    # Freight belongs to the whole store. Shares use only merchandise as denominator.
    return replace(metrics, **metrics.gross_metrics, net_merchandise=metrics.paid_merchandise)


def render_daily_report(report_date: date, comparison_date: date, current: DailyMetrics,
                        prior: DailyMetrics | None) -> str:
    brand = current.brand
    if current.payment_date != report_date or (prior and (prior.brand != brand or prior.payment_date != comparison_date)):
        raise ReviewError('日报品牌或同比日期与指标不一致')
    output = [f'小程序日报 {report_date:%Y/%m/%d} VS {comparison_date:%Y/%m/%d}', '', f'【{brand}】']
    gross = _gross(current)
    previous = _gross(prior) if prior else None
    sales_yoy = _yoy(gross.sales, previous.sales if previous else None)
    if previous:
        changes = {name: gross.gender_sales[name] - previous.gender_sales[name] for name in ('男', '女')}
        main = max(changes, key=changes.get)
        summary = f'全店销售同比 {sales_yoy}。'
        if changes[main] > 0:
            summary += f'{main}装是男女装中的主要销售增量来源。'
        output.append(summary)
    else:
        output.append('去年数据暂无，同比暂无法计算。')

    def sales(value):
        return _formatted(value, Decimal(10000), 1)

    def price(value, old):
        return f'￥{_formatted(value)}（去年￥{_formatted(old)}，YOY {_yoy(value, old)}）'

    output.append(f'1）销售额（取消前，含运费）{sales(gross.sales)} 万，YOY {sales_yoy}；'
                  f'客单价 {price(gross.aov, previous.aov if previous else None)}；'
                  f'件单价 {price(gross.unit_price, previous.unit_price if previous else None)}')
    output.append(f'2）UV {gross.uv:,}，YOY {_yoy(gross.uv, previous.uv if previous else None)}；'
                  f'转化率 {_percent(gross.conversion_rate)}（去年 {_percent(previous.conversion_rate if previous else None)}）')

    def breakdown(index, names, amounts, old):
        parts = []
        for name in names:
            label = name + '装' if name in {'男', '女'} else name
            amount = amounts[name]
            last = old[name] if old else None
            parts.append(f'{label} {sales(amount)} 万（去年 {sales(last)}，YOY {_yoy(amount, last)}），'
                         f'商品销售占比 {_share(amount, current.paid_merchandise)}')
        output.append(f'{index}）' + '；'.join(parts))

    breakdown(3, ('男', '女'), gross.gender_sales, previous.gender_sales if previous else None)
    if current.include_rprl:
        breakdown(4, ('RP', 'RL'), gross.flag_sales, previous.flag_sales if previous else None)
        output.append('男女装及RP/RL为不含运费的商品销售额，主报为取消前口径。')

    yoy = _yoy(current.sales, prior.sales if prior and prior.cancellation_data_available else None)
    output.append(f'【{brand}取消后补充】销售额（含运费）{sales(current.sales)} 万，YOY {yoy}；'
                  f'有效买家 {current.buyers}，件数 {current.units}；客单价 ￥{_formatted(current.aov)}；'
                  f'件单价 ￥{_formatted(current.unit_price)}；转化率 {_percent(current.conversion_rate)}。')
    output.append('取消后男女装（不含运费）：' + '；'.join(
        name + '装 ' + sales(current.gender_sales[name]) + ' 万' for name in ('男', '女')) + '。')
    return "\n".join(output)
