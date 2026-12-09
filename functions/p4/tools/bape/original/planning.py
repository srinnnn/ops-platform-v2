"""Strict preparation for automation. This never converts legacy Sales rows into an upload."""
from dataclasses import asdict, replace
from datetime import date, datetime, timedelta, timezone
from hashlib import sha256
import json
from pathlib import Path
import re
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .domain import BatchConfig, GenerationError, LISTING_THEME_PATTERNS, generate_rows
from .readers import audit_launch_plan, load_sku_list, load_batch_config, read_template, _unique_config_keys

BEIJING = timezone(timedelta(hours=8))
RULE_VERSION = 'bape-automation-v1'


class StrictModel(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)


class RowDecision(StrictModel):
    row: int = Field(ge=3)
    action: str  # EXCLUDE or an unambiguous year-first date
    reason: str = Field(min_length=1)


class ProductContent(StrictModel):
    product_code: str = Field(pattern=r'^[A-Z0-9]{13}$')
    name: str = ''
    description: str = ''
    main_images: list[str] = Field(default_factory=list)
    detail_images: list[str] = Field(default_factory=list)
    sku_images: dict[str, str] = Field(default_factory=dict)
    exclude_reason: str = ''
    theme_review_reason: str = ''


class Preparation(StrictModel):
    launch_plan: str
    sku_list: str
    template: str
    launch_date: str = Field(pattern=r'^\d{4}-\d{2}-\d{2}$')
    mode: Literal['IMMEDIATE', 'SCHEDULED']
    scheduled_at: str | None = None
    batch_config: str | None = None
    dictionary: str | None = None
    content: list[ProductContent] = Field(default_factory=list)
    row_decisions: list[RowDecision] = Field(default_factory=list)
    theme_aliases: dict[str, str] = Field(default_factory=dict)

    @model_validator(mode='after')
    def dates_and_unique_keys(self):
        date.fromisoformat(self.launch_date)
        if self.mode == 'IMMEDIATE' and self.scheduled_at is not None:
            raise ValueError('IMMEDIATE must not specify a time')
        if self.mode == 'SCHEDULED':
            if self.scheduled_at is None:
                raise ValueError('SCHEDULED requires an explicit Beijing time')
            value = datetime.fromisoformat(self.scheduled_at)
            if value.utcoffset() != timedelta(hours=8):
                raise ValueError('scheduled_at must include +08:00')
            if value.date().isoformat() != self.launch_date:
                raise ValueError('SCHEDULE_DATE_MISMATCH')
        if len({c.product_code for c in self.content}) != len(self.content):
            raise ValueError('DUPLICATE_CONTENT_PLU')
        if len({d.row for d in self.row_decisions}) != len(self.row_decisions):
            raise ValueError('DUPLICATE_ROW_DECISION')
        for alias, canonical in self.theme_aliases.items():
            if not alias.strip() or alias != ' '.join(alias.upper().split()) or canonical not in LISTING_THEME_PATTERNS:
                raise ValueError('INVALID_EXPLICIT_THEME_ALIAS')
        return self


def file_hash(path: Path) -> str:
    with path.open('rb') as stream:
        return sha256(stream.read()).hexdigest()


def canonical_json(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False)


def plan_hash(value: dict) -> str:
    return sha256(canonical_json(value).encode('utf-8')).hexdigest()


def rule_hash() -> str:
    return plan_hash({p.name: file_hash(p) for p in (Path(__file__), Path(__file__).with_name('domain.py'),
                                                   Path(__file__).with_name('readers.py'))})


def verify_bound_files(plan: dict) -> None:
    if plan['rule_hash'] != rule_hash():
        raise GenerationError('RULE_CHANGED_RECONFIRM_REQUIRED')
    for name, expected in plan['source_hashes'].items():
        try:
            actual = file_hash(Path(name))
        except OSError as exc:
            raise GenerationError('BOUND_FILE_UNAVAILABLE') from exc
        if actual != expected:
            raise GenerationError('BOUND_FILE_CHANGED_RECONFIRM_REQUIRED')


def normalized_description(raw: str, aliases: dict[str, str]) -> str:
    value = ' '.join(raw.upper().split())
    for alias, canonical in sorted(aliases.items(), key=lambda kv: -len(kv[0])):
        value = re.sub(r'(?<!\w)' + re.escape(alias) + r'(?!\w)', lambda _: canonical, value)
    return value


def suspicious_theme(description: str) -> bool:
    remainder = description
    for pattern in LISTING_THEME_PATTERNS.values():
        remainder = re.sub(pattern, '', remainder)
    return bool(re.search(r'\bCAMO\b|\bONE[\s\-]+POINT\b|\bBAPEX\w+', remainder))


def prepare_batch(request: Preparation, store_id: str) -> dict:
    if not store_id.strip():
        raise GenerationError('STORE_NOT_CONFIGURED')
    sources = [request.launch_plan, request.sku_list, request.template]
    sources += [p for p in (request.batch_config, request.dictionary) if p]
    hashes = {str(Path(p).resolve()): file_hash(Path(p)) for p in sources}
    day = date.fromisoformat(request.launch_date)
    audit = audit_launch_plan(Path(request.launch_plan), day,
                             {d.row: (d.action, d.reason) for d in request.row_decisions})
    records = [asdict(r) for r in audit.records]
    issues = [{'code': 'UNRESOLVED_LAUNCH_DATE', 'row': r.row_number, 'plu': r.product_code}
              for r in audit.records if r.disposition == 'NEEDS_REVIEW']
    contents = {c.product_code: c for c in request.content}
    selected_codes = {p.product_code for p in audit.products}
    if set(contents) - selected_codes:
        raise GenerationError('UNKNOWN_CONTENT_PLU')
    products = []
    for p in audit.products:
        c = contents.get(p.product_code)
        if c and c.exclude_reason.strip():
            for r in records:
                if r['product_code'] == p.product_code and r['disposition'] == 'SELECTED':
                    r.update(disposition='EXCLUDED', reason=c.exclude_reason)
        else:
            products.append(p)
    skus = load_sku_list(Path(request.sku_list), {p.product_code for p in products})
    config = load_batch_config(Path(request.batch_config), day) if request.batch_config else BatchConfig(day)
    # Product overrides for explicitly excluded products no longer apply in this version.
    config = replace(config, product_extra_banners={k:v for k,v in config.product_extra_banners.items()
                                                   if k in {p.product_code for p in products}})
    normalized = [replace(p, description=normalized_description(p.description, request.theme_aliases)) for p in products]
    rows = generate_rows(normalized, skus, '00:00:00', config) if products else None
    read_template(Path(request.template))  # Reuse the verified offline exporter contract.
    exclusions = [] if rows is None else [asdict(e) for e in rows.excluded_products]
    for excluded in exclusions:
        for r in records:
            if r['product_code'] == excluded['product_code'] and r['disposition'] == 'SELECTED':
                r.update(disposition='EXCLUDED', reason=excluded['reason'])
    dictionary = None
    if request.dictionary:
        dictionary = json.loads(Path(request.dictionary).read_text(encoding='utf-8-sig'), object_pairs_hook=_unique_config_keys)
        required = {'store_id', 'complete', 'verified_at', 'evidence_reference', 'categories', 'series', 'banners'}
        if not isinstance(dictionary, dict) or set(dictionary) != required:
            raise GenerationError('INVALID_DICTIONARY_SCHEMA')
        if dictionary['store_id'] != store_id or dictionary['complete'] is not True or not dictionary['evidence_reference']:
            issues.append({'code': 'DICTIONARY_NOT_VERIFIED'})
        for key in ('categories', 'series', 'banners'):
            if not isinstance(dictionary[key], dict):
                raise GenerationError('INVALID_DICTIONARY_SCHEMA')
            for code, item in dictionary[key].items():
                if not isinstance(code, str) or not isinstance(item, dict) or set(item) != {'name', 'active'}:
                    raise GenerationError('INVALID_DICTIONARY_SCHEMA')
                if not isinstance(item['name'], str) or type(item['active']) is not bool:
                    raise GenerationError('INVALID_DICTIONARY_SCHEMA')
        try:
            verified = datetime.fromisoformat(dictionary['verified_at'])
            if verified.utcoffset() is None or verified > datetime.now(timezone.utc):
                raise ValueError('invalid verification timestamp')
        except (TypeError, ValueError) as exc:
            raise GenerationError('INVALID_DICTIONARY_TIMESTAMP') from exc
    else:
        issues.append({'code': 'DICTIONARY_REQUIRED'})
    prepared = []
    by_code = {p.product_code: p for p in normalized}
    for row in ([] if rows is None else rows.spu_rows):
        code = row['商品编码']
        content = contents.get(code, ProductContent(product_code=code))
        if not content.name.strip() or not content.description.strip():
            issues.append({'code': 'CONTENT_REQUIRED', 'plu': code})
        if suspicious_theme(by_code[code].description) and not content.theme_review_reason.strip():
            issues.append({'code': 'THEME_REVIEW_REQUIRED', 'plu': code})
        product_skus = [r for r in rows.sku_rows if r['商品编码'] == code]
        expected_skus = {s['SKU编码'] for s in product_skus}
        if set(content.sku_images) - expected_skus:
            raise GenerationError('IMAGE_SKU_ASSOCIATION_CONFLICT')
        if not content.main_images or not content.detail_images or set(content.sku_images) != expected_skus:
            issues.append({'code': 'IMAGES_REQUIRED', 'plu': code})
        image_paths = content.main_images + content.detail_images + list(content.sku_images.values())
        for name in image_paths:
            path = Path(name).resolve()
            try:
                from PIL import Image
                before = file_hash(path)
                with Image.open(path) as picture:
                    if picture.format not in ('JPEG', 'PNG', 'WEBP'):
                        raise ValueError('unsupported image')
                    picture.verify()
                if file_hash(path) != before:
                    raise GenerationError('IMAGE_CHANGED_DURING_PREPARATION')
                hashes[str(path)] = before
            except (OSError, ValueError) as exc:
                issues.append({'code': 'INVALID_IMAGE', 'plu': code, 'file': str(path)})
        fields = dict(row)
        # Internal intent only. Platform draft fields/status have NOT been verified.
        fields['商品名称'] = content.name
        fields['商品副标题'] = content.description
        fields.pop('商品状态', None)
        fields.pop('状态', None)
        fields.pop('上架/定时上架时间', None)
        if dictionary:
            for field, group in [('商品分类编码', 'categories'), ('系列(多选)', 'series'), ('banner系列(多选)', 'banners')]:
                for value in filter(None, (fields[field] or '').split(',')):
                    entry = dictionary[group].get(value)
                    if not entry or entry['active'] is not True:
                        issues.append({'code': 'UNKNOWN_OR_INACTIVE_DICTIONARY_VALUE', 'plu': code, 'field': field, 'value': value})
            category_codes = fields['商品分类编码'].split(',')
            category_names = fields['商品分类'].split(',')
            if any(dictionary['categories'].get(k, {}).get('name') != n for k,n in zip(category_codes, category_names, strict=True)):
                issues.append({'code': 'CATEGORY_NAME_CONFLICT', 'plu': code})
        prepared.append({'product_code': code, 'intent': 'CREATE_UNLISTED_DRAFT', 'fields': fields,
                         'skus': product_skus, 'content': content.model_dump(), 'inventory_policy': 'READ_ONLY_AT_LEAST_ONE_SELLABLE_SKU'})
    counts = {state: sum(r['disposition'] == state for r in records)
              for state in ('SELECTED', 'OUT_OF_BATCH', 'EXCLUDED', 'NEEDS_REVIEW')}
    if counts['SELECTED'] != len(prepared) or sum(counts.values()) != len(records):
        raise GenerationError('SOURCE_ACCOUNTING_MISMATCH')
    if not prepared:
        issues.append({'code': 'EMPTY_LISTABLE_BATCH'})
    plan = {'schema_version': 1, 'rule_version': RULE_VERSION, 'rule_hash': rule_hash(), 'store_id': store_id,
            'request': request.model_dump(), 'source_hashes': hashes, 'records': records, 'counts': counts,
            'products': prepared, 'exclusions': exclusions, 'issues': issues,
            'mode': request.mode, 'scheduled_at': request.scheduled_at,
            'required_verification': ['BACKEND', 'WINDOWS_WECHAT_NATIVE'],
            'platform_payload_status': 'NOT_VERIFIED_DO_NOT_UPLOAD'}
    verify_bound_files(plan)
    return plan
