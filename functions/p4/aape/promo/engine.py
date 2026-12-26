"""In-memory AAPE activity workbook checks and read-only comparisons."""

from datetime import datetime
from decimal import Decimal
from hashlib import sha256
import re
from urllib.parse import parse_qs, quote

from ..domain import AapeReviewError
from ..workbooks import workbook

LIMIT = 10_000
GROUP = ("折扣分层", "性别", "分类")
MENU = ("折扣分层", "标签名称", "导航标题", "微信图片", "是否显示")
EMPTY = "【已核实无标签】"
PRICES = ("商品编码", "原售价", "目标售价")
COUPON = ("普通券", "阶梯券")
COMMON_FIELDS = {"品牌", "中台范围", "店铺编号", "店铺名称", "活动类型", "活动名称", "资料核对时间", "模板上限"}
COUPON_FIELDS = {"发放方式", "商品范围", "领取开始", "领取截止", "付款开始", "付款截止", "发行量", "每人限领",
                 "使用渠道", "门槛单位", "优惠方式", "活动操作", "原活动编号", "原清单版本", "原商品总数"}
ZONE_FIELDS = {"活动标签", "专区标签", "标签属性编号", "原导航数量", "分区核对", "导航核对"}


class InvalidSheet(AapeReviewError):
    def __init__(self, *issues):
        super().__init__("AAPE_PROMO_INVALID")
        self.issues = list(issues)


def require(condition, message):
    if not condition:
        raise InvalidSheet(message)


def _read(raw):
    tables = {}
    issues = []
    with workbook(raw) as (book, _):
        for sheet in book.worksheets:
            name = sheet.title
            require(sheet.sheet_state == "visible" and len(tables) < 6, "请只保留活动模板的可见工作表。")
            rows = []
            tables[name] = rows
            headers = ()
            for n, cells in enumerate(sheet.iter_rows(), 1):
                where = f"「{name}」第 {n} 行"
                require(n <= LIMIT + 1, f"{name}超出模板上限 10000 行，请核实完整清单，勿拆分覆盖。")
                require(len(cells) <= 32, f"{where}超出模板列数，请检查多余的列。")
                values = []
                for cell in cells:
                    v = cell.value
                    if cell.data_type in ("f", "e") or str(v).lstrip().startswith("="):
                        issues.append(f"{where} {cell.coordinate} 含公式或错误值，请粘贴原始值。")
                        v = None
                    require(len(str(v)) <= 2048, f"{where}内容过长，请核对单元格。")
                    values.append("" if v is None else v)
                while values and values[-1] == "":
                    values.pop()
                if n == 1:
                    require(values and all(isinstance(v, str) and v for v in values)
                            and len(set(values)) == len(values), f"{where}请填写完整且不重复的表头。")
                    headers = tuple(values)
                elif values:
                    require(len(values) <= len(headers), f"{where}有未标明表头的数据。")
                    rows.append((n, dict(zip(headers, values + [""] * (len(headers) - len(values))))))
            tables[name] = headers, rows
    if issues:
        raise InvalidSheet(*issues)
    return tables


def _rows(tables, name, fields, optional=()):
    headers, data = tables.get(name, ((), []))
    require(set(fields) <= set(headers) <= set(fields + optional),
            f"请核对「{name}」工作表及表头，应包含{'、'.join(fields)}。")
    return data


def _text(value, field):
    require(isinstance(value, str) and 0 < len(value) <= 160 and value == value.strip()
            and value.isprintable() and not value.startswith(("=", "@", "-", "+"))
            and value.casefold() != "delete", f"{field}请填写有效文本，勿使用清除标记。")
    return value


def _integer(value, field, minimum=1, maximum=10_000_000):
    require(re.fullmatch(r"[0-9]{1,8}", str(value)) and minimum <= int(value) <= maximum,
            f"{field}请填 {minimum} 至 {maximum} 的整数。")
    return int(value)


def _amount(value, field):
    require(re.fullmatch(r"[0-9]{1,12}(?:\.[0-9]{1,2})?", str(value))
            and 0 < Decimal(str(value)) <= Decimal("999999999.99"),
            f"{field}请填有效正金额，最多两位小数。")
    return Decimal(str(value))


def _time(values, key):
    value = values.get(key)
    try:
        if isinstance(value, str) and re.fullmatch(r"\d{4}-\d\d-\d\d[ T]\d\d:\d\d(:\d\d)?", value):
            return datetime.fromisoformat(value)
    except ValueError:
        pass
    raise InvalidSheet(f"{key}请按 2026-05-01 09:00:00 格式填写北京时间。")


def _products(rows, sheet="参活商品"):
    seen = set()
    issues = []
    for n, row in rows:
        where = f"「{sheet}」第 {n} 行"
        try:
            code = _text(row["商品编码"], where + "商品编码")
            require(len(code) <= 64 and not re.search(r"[\s,，]", code) and not code.startswith("{."),
                    f"{where}请填完整商品编码并保留前导零。")
            require(code not in seen, f"{where}商品编码重复，请只保留一行。")
            require(row.get("SKU编码", "") == "", f"{where}仅支持整款参活，请清空 SKU 编码。")
            seen.add(code)
            yield n, row, code
        except InvalidSheet as exc:
            issues.extend(exc.issues)
    if issues:
        raise InvalidSheet(*issues)


def _coupon(tables, values, ordinary):
    require(set(tables) == {"活动设置", "参活商品", "档位", "原清单"}, "请按券模板填写，不能混用参活与排除清单。")
    require(values.get("发放方式") == "非公开太阳码" and values.get("商品范围") == "整款全部规格",
            "请核对发放方式和商品范围，仅支持非公开太阳码和整款全部规格。")
    quantity = _integer(values.get("发行量"), "发行量")
    _integer(values.get("每人限领"), "每人限领", maximum=quantity)
    start, end, pay, expiry = [_time(values, key) for key in ("领取开始", "领取截止", "付款开始", "付款截止")]
    require(start < end <= expiry and pay < expiry, "请核对领取和付款起止时间，领取截止不能晚于付款截止。")
    unit, benefit = values.get("门槛单位"), values.get("优惠方式")
    require(unit in ("金额", "件数") and benefit in ("减元", "打折"), "请核对门槛单位和优惠方式。")
    if ordinary:
        require(unit == "金额" and values.get("使用渠道") in ("小程序", "线下门店"), "普通券请使用金额门槛并核对使用渠道。")
    tiers = _rows(tables, "档位", ("门槛", "优惠值"))
    require(tiers and (not ordinary or len(tiers) == 1), "普通券限一档，阶梯券至少一档。")
    previous = 0
    for n, tier in tiers:
        where = f"档位第 {n} 行"
        threshold = (_integer if unit == "件数" else _amount)(tier["门槛"], where + "门槛")
        discount = _amount(tier["优惠值"], where + "优惠值")
        require(threshold > previous, where + "门槛应严格递增。")
        require(benefit != "打折" or discount < 10, where + "折数须小于 10。")
        require(benefit != "减元" or unit != "金额" or discount <= threshold, where + "优惠不能超过门槛。")
        previous = threshold

    fields = ("商品编码", "SKU编码")
    old = {code: n for n, _, code in _products(_rows(tables, "原清单", fields), "原清单")}
    if values.get("活动操作") == "新建":
        require(not old and not any(values.get(k, "") != "" for k in ("原活动编号", "原清单版本", "原商品总数")),
                "新建活动请清空原活动信息及原清单。")
    else:
        require(values.get("活动操作") == "替换商品清单", "活动操作请选择新建或替换商品清单。")
        for key in ("原活动编号", "原清单版本"):
            _text(values.get(key), key)
        require(len(old) == _integer(values.get("原商品总数"), "原商品总数", maximum=LIMIT),
                "原清单与原商品总数不符，请补齐原清单。")
    rows = []
    for n, _, code in _products(_rows(tables, "参活商品", fields)):
        rows.append(dict(source_row=n, plu=code, state="UNCHANGED" if old.pop(code, None) else "ADDED"))
    return dict(rows=rows, removed=[dict(source_row=n, plu=code, state="REMOVED") for code, n in old.items()],
                tiers=[tier for _, tier in tiers])


def _label(value, where):
    tag = _text(value, where)
    require(tag != EMPTY and not re.search("[,，]", tag), where + "请核对标签名称。")
    return tag


def _id(value, field):
    require(isinstance(value, str) and re.fullmatch(r"[1-9][0-9]{0,63}", value), field + "请用文本填写有效编号。")
    return value


def _group(row, where):
    return tuple(_label(row[k], where + k) for k in GROUP)


def _navigation(tables, values, ids, expected, parents):
    attr = _id(values.get("标签属性编号"), "标签属性编号")
    old = _rows(tables, "原导航", MENU + ("原链接",))
    require(len(old) == _integer(values.get("原导航数量"), "原导航数量", 0, LIMIT), "请补齐原导航并核对数量。")
    menus = {}
    for name, data in (("原导航", old), ("新导航", _rows(tables, "新导航", MENU))):
        menus[name] = {}
        for n, row in data:
            where = f"「{name}」第 {n} 行"
            zone, label = (_label(row[k], where + k) for k in MENU[:2])
            key = zone, label
            require(label in ids and zone in ids, where + "标签未知，请核对标签对照。")
            require(key not in menus[name] and parents.setdefault(label, zone) == zone,
                    where + "导航重复或跨区，请核对所属分区。")
            title = _text(row["导航标题"], where + "导航标题")
            image = _text(row["微信图片"], where + "微信图片")
            require(row["是否显示"] in ("是", "否"), where + "是否显示请填是或否。")
            pair = f"{attr}-{ids[label]}"
            if name == "原导航":
                link = row["原链接"]
                path, _, query = str(link).partition("?")
                require(path == "/pages/plp/plp" and "#" not in query
                        and parse_qs(query, keep_blank_values=True).get("propIds") == [pair],
                        where + "原链接与标签不符，请核对跨区错链或未知编号。")
            else:
                link = f"/pages/plp/plp?title={quote(title, safe='')}&propIds={pair}"
            menus[name][key] = dict(title=title, image=image, visible=row["是否显示"], link=link)
    require(menus["新导航"].keys() == expected, "新导航请为每个参活分区及小类各填一行，勿混入其他分区。")
    return [dict(zone=k[0], banner=k[1], before=menus["原导航"].get(k), after=v)
            for k, v in menus["新导航"].items()]


def _prices(tables, values, sale):
    groups, parents, ids, expected = {}, {}, {}, set()
    if sale:
        activity, common = (_label(values.get(k), k) for k in ("活动标签", "专区标签"))
        used = set()
        for n, row in _rows(tables, "标签对照", ("标签名称", "属性值编号")):
            where = f"标签对照第 {n} 行"
            label, number = _label(row["标签名称"], where), _id(row["属性值编号"], where)
            require(label not in ids and number not in used, where + "名称或编号重复，请核对。")
            used.add(number)
            ids[label] = number
        for n, row in _rows(tables, "分区小类", GROUP + ("小类标签",)):
            where = f"分区小类第 {n} 行"
            key, child = _group(row, where), _label(row["小类标签"], where)
            zone = key[0]
            require(key not in groups and zone != child and parents.setdefault(child, zone) == zone
                    and parents.setdefault(zone, zone) == zone, where + "分区与小类重复或跨区。")
            require(child in ids and zone in ids, where + "标签未知，请补齐标签对照。")
            groups[key] = child
        require(activity not in parents and common not in parents, "活动和专区标签不能用作分区或小类。")
    else:
        require(set(tables) == {"活动设置", "参活商品"}, "调价直降只需活动设置和参活商品。")

    fields = PRICES + GROUP + ("商品状态", "原标签") if sale else PRICES
    rows, issues = [], []
    for n, row, code in _products(_rows(tables, "参活商品", fields)):
        where = f"参活商品第 {n} 行"
        try:
            current, target = (_amount(row[k], where + k) for k in PRICES[1:])
            item = dict(source_row=n, plu=code, current_price=f"{current:.2f}", target_price=f"{target:.2f}",
                        difference=f"{target-current:.2f}", state="UNCHANGED" if current == target else "CHANGED")
            if sale:
                require(row["商品状态"] == "销售中", where + "请核对商品状态，仅销售中商品可参活。")
                key = _group(row, where)
                require(key in groups, where + "未匹配分区小类，请检查折扣分层、性别和分类。")
                zone, child = key[0], groups[key]
                require(isinstance(row["原标签"], str) and row["原标签"], where + "请核对原标签，确认无标签请填" + EMPTY)
                old = row["原标签"] if row["原标签"] != EMPTY else ""
                before = [_label(tag, where) for tag in re.split("[,，]", old)] if old else []
                after = list(dict.fromkeys([*before, activity, zone, child, common]))
                require(all(tag in ids for tag in after), where + "存在未知标签，请补齐标签对照。")
                expected.update(((zone, zone), (zone, child)))
                item.update(zone=zone, subcategory=child, before_banners=before, after_banners=after)
                if before != after:
                    item["state"] = "CHANGED"
            rows.append(item)
        except InvalidSheet as exc:
            issues.extend(exc.issues)
    if issues:
        raise InvalidSheet(*issues)
    if not sale:
        return dict(rows=rows)
    navigation = _navigation(tables, values, ids, expected, parents)
    for row in rows:
        require(not any(tag in parents and tag not in (row["zone"], row["subcategory"])
                        for tag in row["after_banners"]), f"参活商品第 {row['source_row']} 行含跨区标签，请核对原标签。")
    return dict(rows=rows, navigation=navigation)


def preview(raw, settings):
    tables = _read(raw)
    values = {}
    for n, row in _rows(tables, "活动设置", ("项目", "填写内容"), ("填写说明",)):
        key = _text(row["项目"], f"活动设置第 {n} 行项目")
        require(key not in values, f"活动设置第 {n} 行项目重复，请核对。")
        require(type(row["填写内容"]) in (str, int, float), f"活动设置第 {n} 行请用文本或数字填写。")
        values[key] = row["填写内容"]
    require(values.get("品牌") == "AAPE" and values.get("中台范围") == settings.brand_id
            and values.get("店铺编号", settings.shop_id) == settings.shop_id
            and values.get("店铺名称", settings.store_name) == settings.store_name,
            "原表与当前品牌或店铺不符，请核对中台范围和店铺信息。")
    require(str(values.get("模板上限", LIMIT)) == str(LIMIT), "模板限量冲突，请核对 10000 行上限。")
    kind = values.get("活动类型")
    require(kind in (*COUPON, "折扣专区", "调价直降"), "活动类型请填普通券、阶梯券、折扣专区或调价直降。")
    extra = COUPON_FIELDS if kind in COUPON else ZONE_FIELDS if kind == "折扣专区" else set()
    require(values.keys() <= COMMON_FIELDS | extra, "活动设置含未识别的项目，请按本次活动类型核对模板。")
    if kind == "折扣专区":
        require(values.get("分区核对", "按小类匹配") == "按小类匹配"
                and values.get("导航核对", "分区和小类") == "分区和小类", "请按小类匹配分区并核对分区和小类导航。")
    name = _text(values.get("活动名称"), "活动名称")
    _time(values, "资料核对时间")
    require(tables.get("参活商品", ((), []))[1], "请填写参活商品，不能使用空清单。")
    data = _coupon(tables, values, kind == "普通券") if kind in COUPON else _prices(tables, values, kind == "折扣专区")
    return dict(kind=kind, name=name, rules=values, source_sha256=sha256(raw).hexdigest(), **data)
