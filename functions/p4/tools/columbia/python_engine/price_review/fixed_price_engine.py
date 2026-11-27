"""Fixed activity price vs D11 application price; exact, per exported size."""
from __future__ import annotations

import collections
import re

from . import VERSION
from .engine import (Cell, Issue, Record, Review, Table, amount, cents,
                     money_from_cents, raw, read_table, text)

RULE = 'fixed-price-d11-style-color-20261021-v1'
PLATFORM_SHEET, BRAND_SHEET = 'Sheet0', '商品清单'
PLATFORM_PRICE, BRAND_PRICE = '一口价', 'D11申请价'
REQUIRED = ('商品ID', '商品编码', '商品名称', 'SKUID', '规格值', PLATFORM_PRICE, '错误信息')
BRAND_COLUMNS = ('SKU', 'JDE Style', 'JDE SKU', BRAND_PRICE)
NAME_STYLE = re.compile(r'(?<![A-Za-z0-9])([A-Z]{2,3}[0-9]{4})(?![A-Za-z0-9])', re.ASCII)


def read_brand(path):
    """Only whitespace/newlines within exact known headers are normalized."""
    import openpyxl
    aliases = {re.sub(r'\s+', '', h): h for h in BRAND_COLUMNS}
    w = None
    try:
        w = openpyxl.load_workbook(path, read_only=True, data_only=False, keep_links=False)
        s = w[BRAND_SHEET]
        s.reset_dimensions()
        mapping = {}
        for c in next(s.iter_rows(), ()):
            if not isinstance(c.value, str):
                continue
            key = re.sub(r'\s+', '', c.value)
            if key in aliases:
                canonical = aliases[key]
                if canonical in mapping:
                    raise ValueError('必要表头重复：' + canonical)
                mapping[canonical] = c.value.strip()
        missing = set(BRAND_COLUMNS) - set(mapping)
        if missing:
            raise ValueError('原表第1行缺少字段：' + '、'.join(sorted(missing)))
    except Exception as exc:
        return Table(str(path), BRAND_SHEET, errors=[str(exc)])
    finally:
        if w:
            w.close()
    t = read_table(path, BRAND_SHEET, tuple(mapping.values()), required_only=True)
    t.columns = {h:t.columns.get(actual, '') for h,actual in mapping.items()}
    for row in t.rows:
        row.cells = {h:row.cell(actual) for h,actual in mapping.items()}
    return t


def platform_identity(row):
    code = text(row.cell('商品编码'), '商品编码')
    if not re.fullmatch(r'(?:[0-9]{7}|[0-9]{10})', code):
        raise ValueError('商品编码须为7位或10位数字文本，不猜测其他编码规则')
    spec = text(row.cell('规格值'), '规格值')
    parts = [v.strip() for v in re.split('[,，]', spec)]
    if len(parts) != 2 or any(not p for p in parts):
        raise ValueError('规格值须包含颜色和尺码两个明确部分，以逗号分隔')
    colors = [(i,m.group(1)) for i,p in enumerate(parts)
              if (m := re.fullmatch(r'([0-9]{3})\s+.+', p))]
    if len(colors) != 1:
        raise ValueError('规格中没有唯一明确的三位色号，不能猜测款色')
    i,color = colors[0]
    size = parts[1-i]
    if re.match(r'^[0-9]{3}(?:\s|$)', size):
        raise ValueError('尺码部分形似另一色号，规格有歧义')
    name = text(row.cell('商品名称'), '商品名称')
    styles = list(dict.fromkeys(NAME_STYLE.findall(name)))
    if len(styles) != 1:
        raise ValueError('商品名称中没有唯一完整的JDE款号，无法交叉核实身份')
    for field in ('商品ID', 'SKUID'):
        if not re.fullmatch(r'[0-9]+', text(row.cell(field), field)):
            raise ValueError(field + '须为数字文本')
    # 商品编码 is product-level; its trailing color is not the size row's color.
    # Both 7- and 10-digit product codes use prefix + actual specification color.
    return code[:7] + color, code[:7], color, size, styles[0]


def brand_key(row):
    key = text(row.cell('SKU'), '原表SKU')
    if not re.fullmatch(r'[0-9]{10}', key):
        raise ValueError('原表对应SKU须为10位数字文本款色编码')
    return key


def brand_identity(row, key, expected_style):
    style = text(row.cell('JDE Style'), 'JDE Style')
    jde = text(row.cell('JDE SKU'), 'JDE SKU')
    if not re.fullmatch(r'[A-Z]{2,3}[0-9]{4}', style) or jde != style + key[-3:]:
        raise ValueError('原表SKU的色号与JDE SKU/JDE Style不一致')
    if style != expected_style:
        raise ValueError(f'网页商品款号{expected_style}与原表JDE Style {style}冲突')


def compare(platform, brand, confirmed=False):
    summary = {'status':'表格不适用 / 未执行', 'platform_rows':len(platform.rows),
               'brand_rows':len(brand.rows), 'processed':0, 'not_processed':len(platform.rows), 'counts':{},
               'all_sizes_confirmed':bool(confirmed), 'rule_version':RULE, 'software_version':VERSION,
               'platform_price':PLATFORM_PRICE, 'brand_price':BRAND_PRICE,
               'platform_columns':platform.columns, 'brand_columns':brand.columns,
               'review_scope':'仅平台导出记录，每个规格/尺码单独核对',
               'comparison':'一口价 == D11申请价；整数分精确比较，不使用销售价或其他价格列',
               'matching':'商品编码前7位 + 规格三位色号 = 原表SKU；名称款号与JDE Style/JDE SKU交叉核对'}
    issues, records = [], []
    for t in (platform,brand):
        for err in t.errors:
            issues.append(Issue('错误','表格不适用',t.sheet,None,'',err))
    if not confirmed:
        issues.append(Issue('错误','规则未确认','规则',None,'','请确认D11申请价适用于该款色的全部尺码'))
    if not platform.rows or not brand.rows:
        issues.append(Issue('错误','表格不适用','表格',None,'','没有可复核的有效数据行'))
    if issues:
        return Review(summary, [], issues, [])
    index = collections.defaultdict(list)
    platform_styles = set()
    for row in platform.rows:
        if row.cell('商品名称').kind not in ('f','e'):
            platform_styles.update(NAME_STYLE.findall(raw(row.cell('商品名称'))))
    unknown = []
    for row in brand.rows:
        keycell = row.cell('SKU')
        literal = raw(keycell).strip() if keycell.kind not in ('f','e') else ''
        if literal:
            index[literal].append(row)
        if not re.fullmatch(r'[0-9]{10}',literal):
            stcell = row.cell('JDE Style')
            style = raw(stcell).strip() if stcell.kind not in ('f','e') else ''
            if style in platform_styles or not re.fullmatch(r'[A-Z][A-Z0-9-]{3,20}', style):
                unknown.append(row.number)
    sku_counts = collections.Counter(raw(r.cell('SKUID')).strip() for r in platform.rows)
    # Multiple product links are allowed. Duplicate same product+color+size is not.
    spec_counts = collections.Counter()
    identities = {}
    for row in platform.rows:
        try:
            identities[row.number] = platform_identity(row)
            key,_,_,size,_ = identities[row.number]
            spec_counts[(raw(row.cell('商品ID')).strip(),key,size)] += 1
        except ValueError:
            pass
    used = set()
    for row in platform.rows:
        rec = Record(row.number,raw(row.cell('SKUID')).strip(),raw(row.cell('商品名称')),'',
                     raw(row.cell('规格值')),'','',raw(row.cell(PLATFORM_PRICE)),None,None,'',None,None,'待确认','')
        reasons, identity_errors = [], []
        key, pprice, baseline, name_style = None, None, None, None
        try:
            key,rec.style,rec.color,size,name_style = platform_identity(row)
            rec.sap = key
            if spec_counts[(raw(row.cell('商品ID')).strip(),key,size)] > 1:
                reasons.append('同一商品、款色及尺码出现重复导出，不能自动通过')
        except ValueError as exc:
            reasons.append(str(exc))
        if rec.sku_id and sku_counts[rec.sku_id] > 1:
            reasons.append('平台SKUID重复，不能合并或取首条')
        errorcell = row.cell('错误信息')
        if errorcell.kind in ('f','e') or raw(errorcell).strip():
            reasons.append('后台导出包含错误信息：' + raw(errorcell))
        try:
            pprice = cents(amount(row.cell(PLATFORM_PRICE)))
            rec.platform_price = money_from_cents(pprice)
        except ValueError as exc:
            reasons.append('平台一口价无效：' + str(exc))
        if unknown:
            reasons.append('原表有不能排除匹配歧义的SKU，原始行：' + '、'.join(map(str,unknown)))
        if key:
            hits = index.get(key,[])
            if not hits:
                rec.status = '未匹配'
                reasons.append('原表SKU没有找到对应款色：' + key)
            elif len(hits) > 1:
                used.update(r.number for r in hits)
                reasons.append('原表SKU重复，禁止取首条；原始行：' + '、'.join(str(r.number) for r in hits))
            else:
                br = hits[0]; used.add(br.number)
                rec.brand_row, rec.brand_price_raw = br.number, raw(br.cell(BRAND_PRICE))
                try:
                    brand_key(br)
                    brand_identity(br,key,name_style)
                except ValueError as exc:
                    identity_errors.append(str(exc))
                try:
                    baseline = cents(amount(br.cell(BRAND_PRICE)))
                    rec.brand_price = money_from_cents(baseline)
                except ValueError as exc:
                    reasons.append('原表D11申请价无效：' + str(exc))
                if identity_errors:
                    reasons.extend(identity_errors)
                if not reasons:
                    rec.difference = money_from_cents(pprice - baseline)
                    rec.status = '一致' if pprice == baseline else '价格不一致'
                    if pprice != baseline:
                        rec.reason = '后台一口价与原表D11申请价不同（差额=后台-原表）'
        if reasons:
            rec.reason = '；'.join(reasons)
        records.append(rec)
        if rec.status != '一致':
            issues.append(Issue('警示' if rec.status=='价格不一致' else '错误',
                                '商品身份冲突' if identity_errors else rec.status,platform.sheet,
                                row.number,key or '',rec.reason,row.number))
    counts = dict(collections.Counter(r.status for r in records))
    unresolved = sum(n for s,n in counts.items() if s not in ('一致','价格不一致'))
    summary.update(status='存在待确认' if unresolved else '发现价格差异' if counts.get('价格不一致') else '导出范围内全部一致',
                   processed=len(records),not_processed=0,counts=counts,
                   matched_color_codes=len({r.sap for r in records if r.brand_row is not None}),
                   brand_covered_rows=len(used),brand_out_of_scope_rows=len(brand.rows)-len(used),
                   identity_conflicts=sum(i.category=='商品身份冲突' for i in issues))
    assert len(records) == len(platform.rows) == sum(counts.values())
    return Review(summary, records, issues, [])


def review_files(platform_path, brand_path, confirmed=False):
    return compare(read_table(platform_path,PLATFORM_SHEET,REQUIRED),read_brand(brand_path),confirmed)
