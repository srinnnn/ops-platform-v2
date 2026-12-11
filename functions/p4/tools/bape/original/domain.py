from collections import defaultdict
from dataclasses import dataclass, field
from datetime import date, time
from decimal import Decimal, InvalidOperation
import re


class GenerationError(ValueError):
    """An input conflict prevents deterministic template generation."""


@dataclass(frozen=True)
class LaunchProduct:
    product_code: str
    description: str
    product_style: str
    gender: str
    launch_date: date
    retail: Decimal
    spot_name: str


@dataclass(frozen=True)
class SkuRecord:
    product_code: str
    sku_code: str
    color: str
    size: str
    birth_season: str
    gender: str
    category_code: str
    product_style: str
    retail: Decimal


@dataclass(frozen=True)
class BatchConfig:
    launch_date: date
    extra_banners: tuple[str, ...] = ()
    product_extra_banners: dict[str, tuple[str, ...]] = field(default_factory=dict)


@dataclass(frozen=True)
class ExcludedProduct:
    product_code: str
    reason: str
    retail: str
    sku_count: int


@dataclass(frozen=True)
class GeneratedRows:
    spu_rows: list[dict[str, str | None]]
    sku_rows: list[dict[str, str | None]]
    excluded_products: list[ExcludedProduct] = field(default_factory=list)


GENDER_LABELS = {'M': '男士', 'W': '女士', 'K': '儿童'}


@dataclass(frozen=True)
class ListingCategoryRule:
    suffix: str
    name: str
    keyword: str
    section: str


# Observed in the five October 2026 references. These are platform taxonomy codes,
# not codes to extrapolate to unobserved genders, seasons or combinations.
LISTING_CATEGORY_RULES = {
    'ST': ListingCategoryRule('cs', '衬衫', '衬衫', 'sz'),
    'JK': ListingCategoryRule('wt', '外套/夹克', '外套', 'sz'),
    'LJ': ListingCategoryRule('wt', '外套/夹克', '外套', 'sz'),
    'DN': ListingCategoryRule('yrf', '羽绒服', '羽绒服', 'sz'),
    'SW': ListingCategoryRule('wy', '卫衣', '卫衣', 'sz'),
    'KN': ListingCategoryRule('my', '毛衣/针织衫', '毛衣/针织衫', 'sz'),
    'LT': ListingCategoryRule('cx', '长袖T恤', '长袖T恤', 'sz'),
    'TE': ListingCategoryRule('dx', '短袖T恤', '短袖T恤', 'sz'),
    'PT': ListingCategoryRule('xxk', '休闲裤', '休闲裤', 'xz'),
    'SP': ListingCategoryRule('dk', '短裤', '短裤', 'xz'),
    'CP': ListingCategoryRule('mz', '帽子', '配饰', 'accessory'),
    'HT': ListingCategoryRule('mz', '帽子', '配饰', 'accessory'),
    'TW': ListingCategoryRule('qt', '其他', '配饰', 'accessory'),
    'WH': ListingCategoryRule('wb', '腕表', '配饰', 'accessory'),
    'BG': ListingCategoryRule('bd', '包袋', '配饰', 'accessory'),
    'SK': ListingCategoryRule('qz', '裙装', '裙装', 'xz'),
    'JN': ListingCategoryRule('nzk', '牛仔裤', '休闲裤', 'xz'),
    'PO': ListingCategoryRule('polo', 'POLO衫', '短袖T恤', 'sz'),
    'SG': ListingCategoryRule('bd', '包袋', '配饰', 'accessory'),
    'HA': ListingCategoryRule('mz', '帽子', '配饰', 'accessory'),
    'UW': ListingCategoryRule('qt', '其他', '配饰', 'accessory'),
    'HO': ListingCategoryRule('qtt', '其他', '配饰', 'home'),
    'BC': ListingCategoryRule('dt', '地毯', '配饰', 'home'),
    'SH': ListingCategoryRule('xx', '休闲鞋/鞋盒', '鞋履', 'accessory'),
    'SD': ListingCategoryRule('xx', '休闲鞋/鞋盒', '鞋履', 'accessory'),
    'SL': ListingCategoryRule('xx', '休闲鞋/鞋盒', '鞋履', 'accessory'),
    'AC': ListingCategoryRule('qt', '其他', '配饰', 'accessory'),
}
OBSERVED_LISTING_COMBINATIONS = {
    ('K', 'JK', 'FW26'), ('K', 'KN', 'FW26'), ('K', 'LJ', 'FW26'),
    ('K', 'LT', 'FW26'), ('K', 'TE', 'FW26'),
    ('M', 'BG', 'FW26'), ('M', 'CP', 'SS26'), ('M', 'DN', 'FW26'),
    ('M', 'JK', 'FW26'), ('M', 'JK', 'SS26'), ('M', 'LT', 'FW26'),
    ('M', 'PT', 'FW26'), ('M', 'PT', 'SS26'), ('M', 'ST', 'FW26'),
    ('M', 'SW', 'FW26'), ('M', 'SW', 'SS26'), ('M', 'TE', 'FW26'),
    ('M', 'TE', 'SS26'), ('M', 'TW', 'SS26'), ('M', 'WH', 'SS26'),
    ('W', 'BG', 'FW26'), ('W', 'DN', 'FW26'), ('W', 'HT', 'FW26'),
    ('W', 'SP', 'FW26'), ('W', 'SW', 'FW26'), ('W', 'TE', 'FW26'),
    ('K', 'BG', 'FW26'), ('K', 'DN', 'FW26'), ('K', 'HT', 'FW26'),
    ('K', 'JN', 'FW26'), ('K', 'PT', 'FW26'), ('K', 'ST', 'FW26'), ('K', 'SW', 'FW26'),
    ('M', 'AC', 'FW26'), ('M', 'BC', 'FW26'), ('M', 'HO', 'FW26'), ('M', 'JN', 'FW26'),
    ('M', 'LJ', 'FW26'), ('M', 'SD', 'FW26'), ('M', 'SG', 'FW26'), ('M', 'SH', 'FW26'),
    ('M', 'SH', 'SS26'), ('M', 'SL', 'FW26'), ('M', 'SP', 'FW26'), ('M', 'UW', 'FW26'),
    ('W', 'AC', 'FW26'), ('W', 'HA', 'FW26'), ('W', 'JK', 'FW26'), ('W', 'KN', 'FW26'),
    ('W', 'LJ', 'FW26'), ('W', 'LT', 'FW26'), ('W', 'PO', 'FW26'), ('W', 'PT', 'FW26'),
    ('W', 'SH', 'FW26'), ('W', 'SH', 'SS26'), ('W', 'SK', 'FW26'),
}
GENDER_ROOT_CATEGORIES = {'M': ('MAN', '男装'), 'W': ('WOMAN', '女装'), 'K': ('CHILD', '童装')}
GENDER_CATEGORY_PREFIXES = {'M': 'Man', 'W': 'Woman', 'K': 'Child'}
LISTING_THEME_PATTERNS = {
    'COLOR CAMO': r'(?<!\w)COLOR CAMO(?!\w)',
    '1ST CAMO': r'(?<!\w)1ST CAMO(?!\w)',
    'ONE POINT': r'(?<!\w)ONE POINT(?!\w)',
    'BAPEX': r'(?<!\w)BAPEX(?!\w)',
    'ABC CAMO': r'(?<!\w)ABC CAMO(?!\w)',
    'SOLID CAMO': r'(?<!\w)SOLID CAMO(?!\w)',
}
LISTING_THEME_CATEGORIES = {
    ('M', 'JK', 'COLOR CAMO'): (('Man-ts', '同色系迷彩'), ('Man-zt', '主题专区')),
    ('M', 'PT', 'COLOR CAMO'): (('Man-ts', '同色系迷彩'), ('Man-zt', '主题专区')),
    ('M', 'SW', '1ST CAMO'): (('Man-rm', '一件入迷'), ('Man-zt', '主题专区')),
    ('M', 'DN', 'ONE POINT'): (('MAN-ONE POINT', 'ONE POINT'), ('Man-zt', '主题专区')),
    ('W', 'SP', 'ONE POINT'): (('Woman-ONE POINT', 'ONE POINT'), ('Woman-zt', '主题专区')),
    ('W', 'HT', 'ONE POINT'): (('Woman-ONE POINT', 'ONE POINT'), ('Woman-zt', '主题专区')),
    ('W', 'BG', 'ONE POINT'): (('Woman-ONE POINT', 'ONE POINT'), ('Woman-zt', '主题专区')),
    ('M', 'WH', 'BAPEX'): (('Man-BAPEX', 'BAPEX'), ('Man-zt', '主题专区')),
    ('K', 'DN', 'COLOR CAMO'): (('Child-ts', '同色系迷彩'), ('Child-zt', '主题专区')),
    ('K', 'SW', 'COLOR CAMO'): (('Child-ts', '同色系迷彩'), ('Child-zt', '主题专区')),
    ('K', 'SW', '1ST CAMO'): (('Child-rm', '一件入迷'), ('Child-zt', '主题专区')),
    ('K', 'JK', 'ABC CAMO'): (('Child-abc', 'ABC迷彩'), ('Child-zt', '主题专区')),
    ('M', 'DN', 'COLOR CAMO'): (('Man-ts', '同色系迷彩'), ('Man-zt', '主题专区')),
    ('M', 'LJ', 'COLOR CAMO'): (('Man-ts', '同色系迷彩'), ('Man-zt', '主题专区')),
    ('M', 'LT', 'COLOR CAMO'): (('Man-ts', '同色系迷彩'), ('Man-zt', '主题专区')),
    ('M', 'SW', 'COLOR CAMO'): (('Man-ts', '同色系迷彩'), ('Man-zt', '主题专区')),
    ('M', 'TE', 'COLOR CAMO'): (('Man-ts', '同色系迷彩'), ('Man-zt', '主题专区')),
    ('M', 'UW', 'COLOR CAMO'): (('Man-ts', '同色系迷彩'), ('Man-zt', '主题专区')),
    ('M', 'LT', 'ONE POINT'): (('MAN-ONE POINT', 'ONE POINT'), ('Man-zt', '主题专区')),
    ('M', 'PT', 'ONE POINT'): (('MAN-ONE POINT', 'ONE POINT'), ('Man-zt', '主题专区')),
    ('M', 'ST', 'ONE POINT'): (('MAN-ONE POINT', 'ONE POINT'), ('Man-zt', '主题专区')),
    ('M', 'SW', 'ONE POINT'): (('MAN-ONE POINT', 'ONE POINT'), ('Man-zt', '主题专区')),
    ('W', 'BG', '1ST CAMO'): (('Woman-rm', '一件入迷'), ('Woman-zt', '主题专区')),
    ('W', 'HA', '1ST CAMO'): (('Woman-rm', '一件入迷'), ('Woman-zt', '主题专区')),
    ('W', 'JK', '1ST CAMO'): (('Woman-rm', '一件入迷'), ('Woman-zt', '主题专区')),
    ('W', 'LJ', '1ST CAMO'): (('Woman-rm', '一件入迷'), ('Woman-zt', '主题专区')),
    ('W', 'SW', '1ST CAMO'): (('Woman-rm', '一件入迷'), ('Woman-zt', '主题专区')),
    ('W', 'TE', '1ST CAMO'): (('Woman-rm', '一件入迷'), ('Woman-zt', '主题专区')),
    ('W', 'HT', 'COLOR CAMO'): (('Woman-ts', '同色系迷彩'), ('Woman-zt', '主题专区')),
    ('W', 'SK', 'COLOR CAMO'): (('Woman-ts', '同色系迷彩'), ('Woman-zt', '主题专区')),
    ('W', 'SW', 'COLOR CAMO'): (('Woman-ts', '同色系迷彩'), ('Woman-zt', '主题专区')),
    ('W', 'LT', 'ONE POINT'): (('Woman-ONE POINT', 'ONE POINT'), ('Woman-zt', '主题专区')),
    ('W', 'PO', 'ONE POINT'): (('Woman-ONE POINT', 'ONE POINT'), ('Woman-zt', '主题专区')),
    ('W', 'LJ', 'ABC CAMO'): (('Woman-abc', 'ABC迷彩'), ('Woman-zt', '主题专区')),
    ('M', 'ST', 'SOLID CAMO'): (),
    ('M', 'DN', 'SOLID CAMO'): (),
    ('W', 'DN', 'SOLID CAMO'): (),
}


def build_listing_fields(product: LaunchProduct, birth_season: str,
                         extra_banners: tuple[str, ...] = ()) -> dict[str, str | None]:
    """Return paired taxonomy fields for a validated product; unknown mappings fail closed."""
    category = product.product_code[3:5]
    key = (product.gender, category, birth_season)
    if key not in OBSERVED_LISTING_COMBINATIONS:
        raise GenerationError(f'UNMAPPED_LISTING_CATEGORY: {"/".join(key)}')
    rule = LISTING_CATEGORY_RULES[category]
    description = ' '.join(product.description.upper().split())
    if category == 'KN' and product.gender == 'W':
        rule = ListingCategoryRule('zzs', '针织衫', '毛衣/针织衫', 'sz')
    if category == 'AC':
        if product.gender == 'M' and re.search(r'\bKEYCHAIN\b', description):
            rule = ListingCategoryRule('gs', '挂饰', '配饰', 'accessory')
        elif not (product.gender == 'W' and re.search(r'\bPOUCH\b', description)):
            raise GenerationError(f'UNMAPPED_ACCESSORY_SUBTYPE: {product.product_code}')
    prefix = GENDER_CATEGORY_PREFIXES[product.gender]
    categories = [GENDER_ROOT_CATEGORIES[product.gender]]
    if rule.section == 'accessory':
        categories.extend([('ACC-CDPS', '配饰'), ('ACC-PSNEW', '新品'),
                           (f'PS-{birth_season}', birth_season), (f'PS-{rule.suffix}', rule.name)])
    elif rule.section == 'home':
        categories.extend([('ACC-HOME', '家居'), ('HOME-NEW', '新品'),
                           (f'HOME-{birth_season}', birth_season), (f'HOME-{rule.suffix}', rule.name)])
    else:
        section_name = GENDER_LABELS[product.gender] + ('上装' if rule.section == 'sz' else '下装')
        categories.extend([(f'{prefix}-{birth_season}', birth_season), (f'{prefix}-NEW', '新品'),
                           (f'{prefix}-{rule.section}', section_name), (f'{prefix}-{rule.suffix}', rule.name)])
    if category in ('SH', 'SD', 'SL'):
        if category == 'SH' and re.search(r'\bCROSS STA\b', description):
            shoe_leaf = (f'{prefix}-cross', 'CROSS STA')
        elif category == 'SH' and re.search(r'\bBAPE STA\b', description):
            shoe_leaf = ('Man-BAPESTA' if product.gender == 'M' else 'Woman-STA', 'BAPE STA')
        elif ((category == 'SD' and re.search(r'\bBAPE X CROCS\b', description))
              or (category == 'SL' and re.search(r'\bSLIPPERS\b', description))):
            shoe_leaf = (f'{prefix}-qt', '其他')
        else:
            raise GenerationError(f'UNMAPPED_FOOTWEAR_SUBTYPE: {product.product_code}')
        categories.extend([(f'{prefix}-BAPE STA', 'BAPE STA'), shoe_leaf,
                           (f'{prefix}-xiezi', '男士鞋履' if product.gender == 'M' else '女款鞋履'),
                           (f'{prefix}-zt', '主题专区')])
    themes = [name for name, pattern in LISTING_THEME_PATTERNS.items() if re.search(pattern, description)]
    taxonomy_themes = themes
    if len(themes) > 1:
        if product.gender == 'M' and category in ('ST', 'PT') and set(themes) == {'ONE POINT', 'COLOR CAMO'}:
            taxonomy_themes = ['ONE POINT'] if category == 'ST' else themes
        elif product.gender == 'M' and category == 'ST' and set(themes) == {'ONE POINT', 'SOLID CAMO'}:
            taxonomy_themes = themes
        else:
            raise GenerationError(f'CONFLICTING_LISTING_THEMES: {product.product_code}')
    for theme in taxonomy_themes:
        theme_key = (product.gender, category, theme)
        if theme_key not in LISTING_THEME_CATEGORIES:
            raise GenerationError(f'UNMAPPED_LISTING_THEME: {"/".join(theme_key)}')
        categories.extend(LISTING_THEME_CATEGORIES[theme_key])
    categories = sorted(set(categories), key=lambda pair: pair[0].casefold())
    banners = (['BAPEX', birth_season] if 'BAPEX' in themes else [birth_season])
    banners.extend(b for b in extra_banners if b not in banners)
    series = [t for t in themes if t in ('COLOR CAMO', '1ST CAMO', 'ABC CAMO', 'SOLID CAMO')]
    return {'商品分类编码': ','.join(code for code, _ in categories),
            '商品分类': ','.join(name for _, name in categories),
            '关键字': f'{product.product_code},{rule.keyword}',
            '系列(多选)': ','.join(series) or None,
            'banner系列(多选)': ','.join(banners)}


def validate_retail(value: Decimal) -> None:
    if not isinstance(value, Decimal) or not value.is_finite() or value <= 0:
        raise GenerationError('INVALID_RETAIL: expected a positive finite Decimal')
    try:
        quantized = value.quantize(Decimal('0.01'))
    except InvalidOperation as exc:
        raise GenerationError('RETAIL_PRECISION_UNSUPPORTED') from exc
    if value != quantized:
        raise GenerationError('SUBCENT_RETAIL: rounding requires a confirmed business rule')


def generate_rows(products: list[LaunchProduct], skus: list[SkuRecord], launch_time: str,
                  batch_config: BatchConfig | None = None) -> GeneratedRows:
    """Create identity-free business rows from exact PLU/SKU joins; never invent variants."""
    if not products:
        raise GenerationError('EMPTY_BATCH: no products for the requested launch date')
    if not isinstance(launch_time, str) or not re.fullmatch(r'\d{2}:\d{2}:\d{2}', launch_time):
        raise GenerationError('INVALID_LAUNCH_TIME: expected HH:MM:SS')
    try:
        parsed_time = time.fromisoformat(launch_time)
    except (TypeError, ValueError) as exc:
        raise GenerationError('INVALID_LAUNCH_TIME: expected HH:MM:SS') from exc
    if parsed_time.tzinfo is not None or parsed_time.microsecond:
        raise GenerationError('INVALID_LAUNCH_TIME: use local wall time without timezone or microseconds')
    by_code: dict[str, LaunchProduct] = {}
    excluded_codes: set[str] = set()
    for p in products:
        if not re.fullmatch(r'[A-Z0-9]{13}', p.product_code):
            raise GenerationError(f'INVALID_PLU: {p.product_code}')
        if p.product_code in by_code:
            raise GenerationError(f'DUPLICATE_PLU: {p.product_code}')
        if p.gender not in GENDER_LABELS or p.product_code[5] != p.gender:
            raise GenerationError(f'INVALID_GENDER: {p.product_code}')
        if (not isinstance(p.description, str) or not p.description.strip()
                or not p.product_style or type(p.launch_date) is not date):
            raise GenerationError(f'MISSING_PRODUCT_FIELD: {p.product_code}')
        if (p.product_code[3:5] == 'GM' and p.product_style == '99 DUMMY / GIFT'
                and isinstance(p.retail, Decimal) and p.retail.is_finite() and p.retail == 0):
            excluded_codes.add(p.product_code)
        else:
            validate_retail(p.retail)
        by_code[p.product_code] = p
    if batch_config is not None:
        if any(p.launch_date != batch_config.launch_date for p in products):
            raise GenerationError('BATCH_DATE_MISMATCH')
        unknown_codes = set(batch_config.product_extra_banners) - (by_code.keys() - excluded_codes)
        if unknown_codes:
            raise GenerationError(f'UNKNOWN_BANNER_PRODUCT: {",".join(sorted(unknown_codes))}')
    grouped: dict[str, list[SkuRecord]] = defaultdict(list)
    seen: set[str] = set()
    sku_rows = []
    for s in skus:
        if s.sku_code in seen:
            raise GenerationError(f'DUPLICATE_SKU: {s.sku_code}')
        seen.add(s.sku_code)
        if s.product_code not in by_code:
            raise GenerationError(f'ORPHAN_SKU: {s.sku_code}')
        p = by_code[s.product_code]
        if not re.fullmatch(r'[A-Z0-9]{3}', s.color) or not re.fullmatch(r'[A-Z0-9]{1,3}', s.size):
            raise GenerationError(f'INVALID_VARIANT: {s.sku_code}')
        if s.sku_code != s.product_code + s.color + s.size.zfill(3):
            raise GenerationError(f'SKU_CODE_CONFLICT: {s.sku_code}')
        if s.gender != p.gender:
            raise GenerationError(f'GENDER_CONFLICT: {s.product_code}')
        if s.category_code != s.product_code[3:5] or s.product_style != p.product_style:
            raise GenerationError(f'CATEGORY_CONFLICT: {s.product_code}')
        if not re.fullmatch(r'(SS|FW)\d{2}', s.birth_season):
            raise GenerationError(f'INVALID_BIRTH_SEASON: {s.product_code}')
        if s.product_code not in excluded_codes:
            validate_retail(s.retail)
        elif not isinstance(s.retail, Decimal) or not s.retail.is_finite():
            raise GenerationError('INVALID_RETAIL: gift SKU requires finite Decimal')
        if s.retail != p.retail:
            raise GenerationError(f'PRICE_CONFLICT: {s.product_code}')
        grouped[s.product_code].append(s)
        if s.product_code in excluded_codes:
            continue
        display_size = s.size
        if s.category_code in ('SH', 'SD'):
            if not s.size.isascii() or not s.size.isdigit() or int(s.size) <= 0:
                raise GenerationError(f'INVALID_FOOTWEAR_SIZE: {s.sku_code}')
            display_size = format((Decimal(s.size) / Decimal('10')).normalize(), 'f')
        sku_rows.append({'商品编码': s.product_code, 'SKU编码': s.sku_code, 'SKU ID': None,
                         '销售价': format(s.retail, '.2f'), '吊牌价': format(s.retail, '.2f'),
                         '是否禁用': '否', '是否主SKU': '否', '颜色(单选)': s.color, '尺码(单选)': display_size})
    spu_rows = []
    exclusions = []
    for p in products:
        variants = grouped[p.product_code]
        if not variants:
            raise GenerationError(f'MISSING_SKU: {p.product_code}')
        if p.product_code in excluded_codes:
            exclusions.append(ExcludedProduct(p.product_code, 'ZERO_PRICE_GM_DUMMY_GIFT', '0.00', len(variants)))
            continue
        seasons = {s.birth_season for s in variants}
        if len(seasons) != 1:
            raise GenerationError(f'SEASON_CONFLICT: {p.product_code}')
        extra_banners = (() if batch_config is None else
                         batch_config.product_extra_banners.get(p.product_code, batch_config.extra_banners))
        listing_fields = build_listing_fields(p, next(iter(seasons)), extra_banners)
        spu_row = {'商品编码': p.product_code, '商品ID': None,
                         '商品名称': f'「{p.launch_date.month:02d}.{p.launch_date.day:02d}即将上线」',
                         '商品副标题': p.description, '商品款式': p.product_style,
                         '商品类型': '标准商品', '品牌编码': 'BR1628754342399', '品牌': 'BAPE',
                         '销售价': format(p.retail, '.2f'), '吊牌价': format(p.retail, '.2f'),
                         '库存类型': '标准库存', '价格类型': '标准价格', '排序号': '0',
                         '创建时间': None, '编辑时间': None, '状态': '销售中',
                         '上架/定时上架时间': f'{p.launch_date.isoformat()} {parsed_time.isoformat()}',
                         '属性模板': 'BAPE通用模板', '商品性别(单选)': GENDER_LABELS[p.gender],
                         '商品品牌名(单选)': 'A BATHING APE', '品牌(单选)': 'BAPE',
                         '商品标签(多选)': '待售'}
        spu_row.update(listing_fields)
        spu_rows.append(spu_row)
    return GeneratedRows(spu_rows, sorted(sku_rows, key=lambda r: r['SKU编码']), exclusions)
