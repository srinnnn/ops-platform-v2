"""Parse natural-language image searches into strict metadata filters.

Known business fields become hard constraints. Text left after those fields are
removed remains a visual description for the CLIP text encoder.
"""

from __future__ import annotations

import re
from collections import defaultdict
from typing import Iterable, Protocol


FIELD_LABELS = {
    "product_id": "SKU", "color": "颜色", "category": "一级品类",
    "subcategory": "二级品类", "season": "季节", "image_type": "图片类型",
    "view": "视角", "detail_part": "细节部位", "composition": "构图",
    "tone": "色调", "series": "系列", "year": "年份",
    "technology": "科技", "material": "材质",
    "list_price": "吊牌价", "product_name": "品名", "product_model": "款号", "excel_product_id": "产品ID",
}
FIELD_SOURCES = {
    "product_id": "CLIP匹配", "color": "Excel", "category": "Excel",
    "subcategory": "Excel", "season": "Excel", "series": "Excel",
    "year": "Excel", "technology": "Excel", "material": "Excel",
    "image_type": "DeepSeek", "view": "DeepSeek", "detail_part": "DeepSeek",
    "composition": "DeepSeek", "tone": "DeepSeek",
    "list_price": "Excel", "product_name": "Excel", "product_model": "Excel", "excel_product_id": "Excel",
}

ALIASES = {
    "color": {
        "黑色": "BLACK", "black": "BLACK",
        "白色": "WHITE", "white": "WHITE",
        "米白色": "OFFWHITE", "米白": "OFFWHITE", "米色": "OFFWHITE",
        "offwhite": "OFFWHITE", "beige": "OFFWHITE",
        "棕黄色": "BROWNYELLOW", "棕黄": "BROWNYELLOW", "brownyellow": "BROWNYELLOW",
        "灰色": "GREY", "grey": "GREY", "gray": "GREY",
        "蓝色": "BLUE", "blue": "BLUE",
        "红色": "RED", "red": "RED",
        "绿色": "GREEN", "green": "GREEN",
        "黄色": "YELLOW", "yellow": "YELLOW",
        "粉色": "PINK", "pink": "PINK",
    },
    "image_type": {
        "模特图": "MODEL", "模特": "MODEL", "model": "MODEL",
        "产品图": "PRODUCT", "商品图": "PRODUCT", "单品图": "PRODUCT",
        "product": "PRODUCT", "细节图": "DETAIL", "细节": "DETAIL",
        "特写图": "DETAIL", "detail": "DETAIL", "海报图": "POSTER",
        "海报": "POSTER", "poster": "POSTER", "尺码图": "SIZECHART",
        "包装图": "PACKAGING", "色卡图": "SWATCH", "抠图": "CUTOUT",
    },
    "view": {
        "正面": "FRONT", "正视": "FRONT", "front": "FRONT",
        "侧面": "SIDE", "侧视": "SIDE", "side": "SIDE",
        "背面": "BACK", "后面": "BACK", "back": "BACK",
    },
    "detail_part": {
        "领口": "COLLAR", "collar": "COLLAR", "口袋": "POCKET",
        "pocket": "POCKET", "拉链": "ZIPPER", "zipper": "ZIPPER",
        "标志": "LOGO", "logo": "LOGO", "袖口": "CUFF", "cuff": "CUFF",
        "帽兜": "HOOD", "hood": "HOOD",
        "鞋底": "SOLE", "sole": "SOLE", "鞋面": "UPPER", "upper": "UPPER",
        "面料": "FABRIC", "fabric": "FABRIC",
    },
    "composition": {
        "居中构图": "CENTERED", "居中": "CENTERED", "centered": "CENTERED",
        "全身": "FULLBODY", "fullbody": "FULLBODY", "半身": "HALFBODY",
        "halfbody": "HALFBODY", "近景": "CLOSEUP", "closeup": "CLOSEUP",
        "平铺": "FLATLAY", "flatlay": "FLATLAY", "左侧留白": "LEFTSPACE",
        "右侧留白": "RIGHTSPACE",
    },
    "tone": {
        "明亮": "LIGHT", "亮调": "LIGHT", "light": "LIGHT",
        "暗调": "DARK", "深色调": "DARK", "dark": "DARK",
        "暖调": "WARM", "暖色调": "WARM", "warm": "WARM",
        "冷调": "COOL", "冷色调": "COOL", "cool": "COOL",
        "中性色调": "NEUTRAL", "neutral": "NEUTRAL",
        "高对比": "HIGHCONTRAST", "低对比": "LOWCONTRAST",
    },
    "season": {
        "春季": "SPRING", "春": "SPRING", "spring": "SPRING",
        "夏季": "SUMMER", "夏": "SUMMER", "summer": "SUMMER",
        "秋季": "AUTUMN", "秋": "AUTUMN", "autumn": "AUTUMN", "fall": "AUTUMN",
        "冬季": "WINTER", "冬": "WINTER", "winter": "WINTER",
    },
}

# A business term can represent several exact subcategories in the current
# catalogue. Values are resolved against the active index, not invented.
SUBCATEGORY_ALIASES = {
    '针织短袖衫': '短T',
    '针织运动长裤': '长裤',
    '梭织运动长裤': '长裤',
    '针织套头衫': '套头衫',
    '梭织运动上衣': ['梭织薄外套', '梭织厚外套'],
    '梭织五分裤': '中裤',
    '双肩背包': ['包类', '配件'],
    '框子鞋': '沙滩鞋',
    '针织运动套': '套装',
    '针织长袖衫': '长T',
    '沙滩凉鞋': '沙滩鞋',
    '短袖POLO衫': '短T',
    '中袜': '袜类',
    '丝光绒运动上衣': ['梭织厚外套', '梭织薄外套'],
    '短袜': '袜类',
    '长袜': '袜类',
    '运动背心': '内着类',
    '针织五分裤': '中裤',
    '梭织短裙': '半身裙',
    '针织连衣裙': '连衣裙',
    '迷你小包': '包类',
    '空顶帽': '帽类',
    '针织连帽套头衫': '套头衫',
    '梭织短裤': '短裤',
    '徒步鞋': '户外鞋',
    '棒球帽': '帽类',
    '儿童分体泳装': '游泳装备类',
    '运动套装': '套装',
    '摇粒绒运动上衣': '梭织厚外套',
    '足球鞋': '综训鞋',
    '篮球比赛套': ['篮球套', '套装'],
    '两件套上衣': ['两件套', '羽绒服'],
    '儿童连体泳装': '游泳装备类',
    '针织连帽运动上衣': '针织运动上衣',
    '船袜': '袜类',
    '针织背心': '背心',
    '平衡车鞋': '跑鞋',
    '静音球': '球类',
    '中袜三双装': '袜类',
    '短袜三双装': '袜类',
    '越野鞋': '户外鞋',
    '斜挎包': '包类',
    '卡车司机帽': '帽类',
    '针织长袖上衣': '内着类',
    '梭织裙裤': ['短裤', '裙裤'],
    '中长羽绒服': '羽绒服',
    '轻薄羽绒服': '羽绒服',
    '梭织半身裙': '半身裙',
    '泳帽': '游泳配件类',
    '针织摇粒绒外套': '针织运动上衣',
    '乒羽鞋': '综训鞋',
    '泳裤': '游泳装备类',
    '梭织短袖衫': '短T',
    '针织短裤': '短裤',
    '成人泳镜': '游泳配件类',
    '足球比赛套': ['足球套', '套装'],
    '篮球': '球类',
    '双肩背包+附袋1+附袋2+附袋3': '包类',
    '针织七分裤': '中裤',
    '梭织七分裤': '中裤',
    '针织套装': ['内着类', '套装'],
    '梭织连衣裙': '连衣裙',
    '中袜两双装': '袜类',
    '平角内裤三条装': '内着类',
    '儿童泳镜': '游泳配件类',
    '篮球袜': '袜类',
    '平角内裤四条装': '内着类',
    '足训鞋': '综训鞋',
    '针织九分裤': '长裤',
    '短袖衬衫': '衬衫',
    '针织短裙': '半身裙',
    '男女同款成人泳镜': '游泳配件类',
    '长袖POLO衫': '长T',
    '毛巾': '游泳配件类',
    '儿童泳裤': '游泳装备类',
    '针织打底裤': '长裤',
    '针织两件套': '两件套',
    '女子连体泳装': '游泳装备类',
    '足球袜': '袜类',
    '游泳浮板': '游泳配件类',
    '游泳圈': '游泳配件类',
    '渔夫帽': '帽类',
    '高筒袜': '袜类',
    '针织裙裤': '短裤',
    '护膝': '护具类',
    '男女同款近视泳镜': '游泳配件类',
    '针织长裤': '内着类',
    '包挂件': '包类',
    '男短袖POLO衫': '短T',
    '竞速跳绳': '健身器械类',
    '针织短袖衫两件装': '短T',
    '针织打底七分裤': '中裤',
    '梭织裤裙': '短裤',
    '连体泳装': '游泳装备类',
    '男子泳裤': '游泳装备类',
    '轻薄羽绒马甲': '羽绒服',
    '双肩背包+附袋': '包类',
    '男女同款运动水杯': '其它器械类',
    '男女同款行李箱': '其它器械类',
    '长羽绒服': '羽绒服',
    '梭织休闲上衣': '梭织薄外套',
    '冰袖': '护具类',
    '短袜七双装': '袜类',
    '迷你收纳包': '包类',
    '针织连帽背心': '背心',
    '梭织马甲': '马甲',
    '冲锋衣': '梭织薄外套',
    '男女同款羽毛球拍': '球拍运动类',
    '男子沙滩裤': '游泳装备类',
    '健身男女同款头带': '护具类',
    '梭织运动套': '套装',
    '针织羊羔绒外套': '针织运动上衣',
    '文具袋': '包类',
    '补习袋': '包类',
    '船袜三双装': '袜类',
    '泳衣': '游泳装备类',
    '干发巾': '游泳配件类',
    '浴巾': '游泳配件类',
    '短袜两双装': '袜类',
    '护腰': '护具类',
    '女子分体泳装': '游泳装备类',
    '分体泳装': '游泳装备类',
    '男女同款防晒口罩': '护具类',
    'Mini球': '球类',
    '钥匙扣': '球拍运动类',
    '足球': '球类',
    '排球': '球类',
    '中袜五双装': '袜类',
    '中袜七双装': '袜类',
    '鞋垫': '护具类',
    '男女同款髌骨带': '护具类',
    '男女同款护踝': '护具类',
    '男女同款护腰': '护具类',
    '男子泳衣套装': '游泳装备类',
    '男女同款护膝': '护具类',
    '拍柄套': '球拍运动类',
    '冲锋衣两件套': '两件套',
    '羽绒长裤': '长裤',
    '梭织羽绒马甲': '羽绒服',
    '双面穿背心': '背心',
    '针织衫': ['短T', '长T', '套头衫', '针织运动上衣'],
    '水杯': '其它器械类',
    '运动水杯': '其它器械类',
    '泳镜': '游泳配件类',
    'POLO衫': ['短T', '长T'],
    '跳绳': '健身器械类',
    '行李箱': '其它器械类',
    '防晒口罩': '护具类', '口罩': '护具类',
}

PRODUCT_GROUPS = {
    "外套": ("外套", "冲锋衣", "夹克"),
    "裤子": ("裤",), "长裤": ("长裤", "冲锋裤", "软壳裤"),
    "鞋": ("鞋", "靴"),
    "徒步鞋": ("户外",), "足球鞋": ("综训",), "越野鞋": ("户外",),
    "乒羽鞋": ("综训",), "足训鞋": ("综训",),
    "速干衣": ("速干衣",), "上衣": ("上衣", "速干衣", "衬衫", "T恤"),
    "护具": ("护具",), "护膝": ("护具",), "护腕": ("护具",), "护踝": ("护具",),
    "泳装": ("游泳",), "泳衣": ("游泳",), "泳裤": ("游泳",),
    "帽子": ("帽",), "袜子": ("袜",), "背包": ("包",),
    "裙子": ("裙",), "马甲": ("马甲",), "背心": ("背心",),
}

CATALOG_FIELDS = {
    "product_id", "color", "category", "subcategory", "season", "image_type",
    "view", "detail_part", "composition", "tone", "series", "year",
    "technology", "material", "product_name", "product_model", "excel_product_id",
}
SINGLE_VALUE_FIELDS = {"product_id", "color", "image_type", "view", "detail_part", "composition", "tone"}


class SemanticMatcher(Protocol):
    def resolve(self, query: str, skip_fields: Iterable[str] = ()) -> list[dict[str, object]]: ...


def build_catalog(metadata_rows: Iterable[dict[str, object]]) -> dict[str, list[str]]:
    values: dict[str, set[str]] = defaultdict(set)
    for metadata in metadata_rows:
        for field in CATALOG_FIELDS:
            raw = metadata.get(field)
            items = raw if isinstance(raw, list) else [raw]
            for item in items:
                value = str(item or "").strip()
                if value:
                    values[field].add(value)
    return {field: sorted(items, key=str.casefold) for field, items in values.items()}


_PRICE_RANGE = re.compile(r"(?<!\d)(\d{2,5})\s*(?:-|—|到|~|至)\s*(\d{2,5})\s*元?")
_PRICE_MAX = re.compile(r"(?:以内|以下|不超过|不高于|低于|最多)\s*(\d{2,5})\s*元?|(\d{2,5})\s*元?\s*(?:以内|以下)")
_PRICE_MIN = re.compile(r"(?:以上|高于|至少|最低)\s*(\d{2,5})\s*元?|(\d{2,5})\s*元?\s*(?:以上|起)")
_PRICE_EQ = re.compile(r"(?:吊牌价|售价|价格|价位)\s*(?:是|为|在|：|:)?\s*(\d{2,5})\s*(?:元|块钱|块)?")


def _parse_price_condition(query: str) -> tuple[float | None, float | None, str]:
    """Extract a numeric price range from a natural-language query.

    Returns (price_min, price_max, matched_text).  matched_text is empty when
    no price expression is found; it is removed from the visual query by the
    caller so prices never leak into CLIP ranking.
    """
    match = _PRICE_RANGE.search(query)
    if match:
        return (float(match.group(1)), float(match.group(2)), match.group(0))
    match = _PRICE_MAX.search(query)
    if match:
        return (None, float(match.group(1) or match.group(2)), match.group(0))
    match = _PRICE_MIN.search(query)
    if match:
        return (float(match.group(1) or match.group(2)), None, match.group(0))
    match = _PRICE_EQ.search(query)
    if match:
        value = float(match.group(1))
        return (value, value, match.group(0))
    return (None, None, "")


def _contains(query: str, term: str) -> bool:
    return term.casefold() in query.casefold()


def parse_query(query: str, metadata_rows: Iterable[dict[str, object]],
                semantic_matcher: SemanticMatcher | None = None) -> dict[str, object]:
    """Return strict filters plus the text that remains for visual ranking."""
    catalog = build_catalog(metadata_rows)
    found: dict[str, set[str]] = defaultdict(set)
    matched_terms: set[str] = set()
    matched_aliases: dict[str, set[str]] = defaultdict(set)
    recognized: list[dict[str, object]] = []
    product_groups: set[str] = set()

    def add(field: str, values: Iterable[str], term: str, **details: object) -> None:
        clean = {str(value).strip() for value in values if str(value).strip()}
        if not clean:
            clean = {"__NO_MATCH__"}
        new_values = clean - found[field]
        found[field].update(clean)
        matched_terms.add(term)
        if new_values:
            recognized.append({
                "field": field, "label": FIELD_LABELS.get(field, field),
                "term": term, "values": sorted(new_values, key=str.casefold),
                "source": FIELD_SOURCES.get(field, "元数据"),
                **details,
            })

    price_min, price_max, price_term = _parse_price_condition(query)
    if price_term:
        matched_terms.add(price_term)
        recognized.append({
            "field": "list_price", "label": FIELD_LABELS["list_price"],
            "term": price_term,
            "values": [str(int(value)) for value in (price_min, price_max) if value is not None],
            "source": FIELD_SOURCES["list_price"], "kind": "price",
        })

    for field, aliases in ALIASES.items():
        for term in sorted(aliases, key=len, reverse=True):
            if _contains(query, term):
                if any(term.casefold() in previous.casefold() for previous in matched_aliases[field]):
                    continue
                add(field, [aliases[term]], term)
                matched_aliases[field].add(term)

    for term, values in sorted(SUBCATEGORY_ALIASES.items(), key=lambda item: len(item[0]), reverse=True):
        if not _contains(query, term):
            continue
        if any(term.casefold() in previous.casefold() for previous in matched_aliases["subcategory"]):
            continue
        add("subcategory", values if isinstance(values, list) else [values], term)
        matched_aliases["subcategory"].add(term)

    # Match exact catalogue values such as SKU, series, technology and full
    # subcategory names. Longer values win naturally when terms overlap.
    exact_subcategories: set[str] = set()
    for field, values in catalog.items():
        for value in sorted(values, key=len, reverse=True):
            if len(value) < 2:
                continue
            if field in ("product_name", "product_id"):
                if not (_contains(query, value) or _contains(value, query)):
                    continue
            elif not _contains(query, value):
                continue
            if field not in ("product_name", "product_id") and any(
                    value.casefold() in previous.casefold()
                    for previous in found[field]):
                continue
            add(field, [value], value)
            if field == "subcategory":
                    exact_subcategories.add(value)
                    product_groups.add(value)

    for group, keywords in sorted(PRODUCT_GROUPS.items(), key=lambda item: len(item[0]), reverse=True):
        if not _contains(query, group):
            continue
        all_matched = {value for values in found.values() for value in values}
        if any(group.casefold() in value.casefold() for value in all_matched):
            continue
        product_groups.add(group)
        candidates = [value for value in catalog.get("subcategory", [])
                      if any(keyword.casefold() in value.casefold() for keyword in keywords)]
        add("subcategory", candidates, group)

    if semantic_matcher is not None:
        for match in semantic_matcher.resolve(query, skip_fields=found):
            field = str(match["field"])
            values = match.get("values", [])
            term = str(match.get("term") or "")
            details = {key: value for key, value in match.items()
                       if key not in {"field", "values", "term"}}
            details["source"] = "本地语义匹配 → " + FIELD_SOURCES.get(field, "元数据")
            add(field, values if isinstance(values, list) else [str(values)], term, **details)

    issues = []
    if len(product_groups) > 1:
        issues.append("当前版本暂不支持多个产品联合筛选")
    for field in SINGLE_VALUE_FIELDS - {"product_id"}:
        values = found.get(field, set()) - {"__NO_MATCH__"}
        if len(values) > 1:
            issues.append(f"检索条件冲突：{FIELD_LABELS.get(field, field)}同时出现多个值")

    if found.get("product_id"):
        found.pop("product_model", None)
    filters = {field: sorted(values, key=str.casefold) for field, values in found.items()}
    residual = query
    for term in sorted(matched_terms, key=len, reverse=True):
        residual = re.sub(re.escape(term), " ", residual, flags=re.IGNORECASE)
    visual_query = re.sub(r"[\s,，;；、。]+", " ", residual).strip(" -_")

    unmatched_identifiers = []
    known_identifiers = set(filters.get("product_id", [])) | set(filters.get("year", []))
    for value in re.findall(r"(?<!\d)\d{6,}(?!\d)", query):
        if value in known_identifiers:
            continue
        if any(value in identifier for identifier in known_identifiers):
            continue
        unmatched_identifiers.append(value)

    return {
        "price_min": price_min,
        "price_max": price_max,
        "filters": filters,
        "recognized_conditions": recognized,
        "visual_query": visual_query,
        "unrecognized_terms": unmatched_identifiers,
        "issues": issues,
    }
