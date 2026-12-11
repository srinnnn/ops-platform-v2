"""Price source contracts and pure comparison. Never submits platform changes."""
from collections import defaultdict
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta
from decimal import Decimal
from itertools import islice
from pathlib import Path
import re
from typing import Literal

from pydantic import Field, field_validator, model_validator

from .domain import GenerationError, validate_retail
from .planning import StrictModel, file_hash, plan_hash
from .readers import binary_rows, retail, text


class PriceMapping(StrictModel):
    sheet: str = Field(min_length=1)
    header_row: int = Field(ge=1, le=100)
    code_column: int = Field(ge=1, le=16384)
    price_column: int = Field(ge=1, le=16384)
    grain: Literal['PLU', 'SKU']
    product_column: int | None = Field(default=None, ge=1, le=16384)
    header_hash: str | None = None

    @model_validator(mode='after')
    def distinct_columns(self):
        if self.code_column == self.price_column or self.product_column == self.price_column:
            raise ValueError('MAPPING_COLUMNS_CONFLICT')
        if self.grain == 'PLU' and self.product_column is not None:
            raise ValueError('PLU_MAPPING_HAS_NO_SECOND_PRODUCT_COLUMN')
        return self


class PromotionSettings(StrictModel):
    name: str = Field(min_length=1, max_length=100)
    starts_at: str
    ends_at: str
    audience: Literal['ALL']  # Other scopes require a separately verified selector contract.
    stores: Literal['ALL']

    @model_validator(mode='after')
    def explicit_window(self):
        start, end = beijing_time(self.starts_at), beijing_time(self.ends_at)
        if start >= end:
            raise ValueError('PROMOTION_WINDOW_INVALID')
        if not self.name.strip():
            raise ValueError('PROMOTION_NAME_REQUIRED')
        return self


def beijing_time(raw: str) -> datetime:
    value = datetime.fromisoformat(raw)
    if value.utcoffset() != timedelta(hours=8):
        raise ValueError('BEIJING_TIME_REQUIRED')
    return value


class PriceRequest(StrictModel):
    source_path: str
    mapping: PriceMapping
    mode: Literal['DIRECT', 'PROMOTION', 'VERIFY']
    exclusions: dict[int, str] = Field(default_factory=dict)
    effective_at: str | None = None
    promotion: PromotionSettings | None = None

    @field_validator('exclusions',mode='before')
    @classmethod
    def json_row_numbers(cls,value):
        if not isinstance(value,dict):
            raise ValueError('EXCLUSIONS_REQUIRE_ROW_REASON_MAP')
        result={}
        for key,reason in value.items():
            if type(key) is int:
                number=key
            elif isinstance(key,str) and re.fullmatch(r'[1-9]\d*',key):
                number=int(key)
            else:
                raise ValueError('EXCLUSION_ROW_INVALID')
            if number in result:
                raise ValueError('DUPLICATE_EXCLUSION_ROW')
            result[number]=reason
        return result

    @model_validator(mode='after')
    def execution_settings(self):
        if self.mode == 'VERIFY' and (self.promotion is not None or self.effective_at is not None):
            raise ValueError('VERIFICATION_HAS_NO_EXECUTION_SETTINGS')
        if self.mode == 'PROMOTION' and (self.promotion is None or self.effective_at is not None):
            raise ValueError('EXPLICIT_PROMOTION_SETTINGS_REQUIRED')
        if self.mode == 'DIRECT' and self.promotion is not None:
            raise ValueError('DIRECT_HAS_NO_PROMOTION')
        if self.effective_at is not None:
            beijing_time(self.effective_at)
        if any(k <= self.mapping.header_row or not v.strip() for k,v in self.exclusions.items()):
            raise ValueError('EXCLUSION_ROW_AND_REASON_REQUIRED')
        return self


class PriceImportReceipt(StrictModel):
    """Internal adapter contract, independent of an unverified platform response schema."""
    import_id: str = Field(min_length=1)
    status: Literal['SUCCESS','PARTIAL','FAILED','UNKNOWN']
    total: int = Field(ge=1)
    received: int = Field(ge=0)
    succeeded: int = Field(ge=0)
    failed: int = Field(ge=0)
    unknown: int = Field(ge=0)
    promotion_verified: bool = False

    @model_validator(mode='after')
    def consistent_counts(self):
        if (not self.import_id.strip() or self.succeeded+self.failed+self.unknown!=self.total
                or not self.succeeded+self.failed<=self.received<=self.total):
            raise ValueError('PRICE_IMPORT_RECEIPT_COUNTS_INVALID')
        if self.status=='SUCCESS' and (self.succeeded!=self.total or self.received!=self.total):
            raise ValueError('PRICE_IMPORT_SUCCESS_COUNTS_INVALID')
        return self


@dataclass(frozen=True)
class PriceSourceRow:
    row_number: int
    code: str
    product_code: str | None
    target_price: str | None
    state: str
    issues: tuple[str, ...] = ()
    exclusion_reason: str = ''


@dataclass(frozen=True)
class BackendPrice:
    product_code: str
    sku_code: str
    product_id: str
    sku_id: str
    sale_price: Decimal | None
    tag_price: Decimal | None
    sku_status: str
    price_type: str


@dataclass(frozen=True)
class PriceTarget:
    source_row: int
    product_code: str
    sku_code: str
    product_id: str
    sku_id: str
    current_price: str
    target_price: str
    tag_price: str
    state: str


def spreadsheet_rows(path: Path, sheet_name: str):
    """Stream actual rows; the declared XLSX dimension is untrusted."""
    if path.suffix.lower() == '.xlsb':
        yield from binary_rows(path, sheet_name)
    elif path.suffix.lower() == '.xlsx':
        from openpyxl import load_workbook
        with path.open('rb') as stream:
            book = load_workbook(stream, read_only=True, data_only=False)
            try:
                if sheet_name not in book.sheetnames:
                    raise GenerationError('PRICE_SHEET_NOT_FOUND')
                sheet = book[sheet_name]
                sheet.reset_dimensions()
                for number, row in enumerate(sheet.iter_rows(values_only=True), 1):
                    yield number, row
            finally:
                book.close()
    else:
        raise GenerationError('PRICE_SOURCE_FORMAT_UNSUPPORTED')


def inspect_price_file(path: Path) -> dict:
    if path.suffix.lower() == '.xlsx':
        from openpyxl import load_workbook
        with path.open('rb') as stream:
            book = load_workbook(stream, read_only=True)
            try:
                names = book.sheetnames
            finally:
                book.close()
    elif path.suffix.lower() == '.xlsb':
        from pyxlsb import open_workbook
        with open_workbook(str(path)) as book:
            names = list(book.sheets)
    else:
        raise GenerationError('PRICE_SOURCE_FORMAT_UNSUPPORTED')
    sheets = []
    for name in names:
        candidates = []
        iterator = spreadsheet_rows(path,name)
        try:
            sample = list(islice(iterator,100))
        finally:
            iterator.close()
        for number, cells in sample:
            headers = [text(v) for v in cells]
            codes = [(i+1,'SKU' if h.upper() in ('SKU','SKU编码') else 'PLU')
                     for i,h in enumerate(headers) if h.upper() in ('PLU','商品编码','SKU','SKU编码')]
            prices = [i+1 for i,h in enumerate(headers) if h in ('到手价','目标价','目标销售价','销售价')]
            for column, grain in codes:
                for price_column in prices:
                    candidates.append(PriceMapping(sheet=name,header_row=number,code_column=column,
                                                   price_column=price_column,grain=grain,
                                                   header_hash=plan_hash(headers)).model_dump())
        sheets.append({'name':name,'sample':[[n,[text(v)[:100] for v in cells[:40]]] for n,cells in sample[:8]],
                       'suggestions':candidates,'headers':{str(n):[text(v) for v in cells] for n,cells in sample}})
    return {'path':str(path),'source_hash':file_hash(path),'sheets':sheets,'mapping_confirmation_required':True}


def parse_price_rows(path: Path, mapping: PriceMapping, exclusions: dict[int,str]):
    header_seen = False
    used_exclusions = set()
    for number,cells in spreadsheet_rows(path,mapping.sheet):
        if number == mapping.header_row:
            header_seen = True
            if max(mapping.code_column,mapping.price_column,mapping.product_column or 0) > len(cells):
                raise GenerationError('PRICE_MAPPING_OUTSIDE_HEADER')
            if mapping.header_hash and plan_hash([text(v) for v in cells]) != mapping.header_hash:
                raise GenerationError('PRICE_HEADER_CHANGED')
        if number <= mapping.header_row or not any(v is not None and v != '' for v in cells):
            continue
        def at(column):
            return cells[column-1] if column and column <= len(cells) else None
        code_raw = at(mapping.code_column)
        code = text(code_raw)
        product = text(at(mapping.product_column)) if mapping.product_column else (code if mapping.grain=='PLU' else None)
        if number in exclusions:
            used_exclusions.add(number)
            yield PriceSourceRow(number,code,product,None,'EXCLUDED',(),exclusions[number])
            continue
        issues = []
        pattern = r'[A-Z0-9]{13}' if mapping.grain=='PLU' else r'[A-Z0-9]{14,64}'
        if not isinstance(code_raw,str) or not re.fullmatch(pattern,code) or code != code_raw:
            issues.append('INVALID_PRODUCT_CODE' if mapping.grain=='PLU' else 'INVALID_SKU_CODE')
        if mapping.product_column and (not re.fullmatch(r'[A-Z0-9]{13}',product) or not code.startswith(product)):
            issues.append('SKU_PRODUCT_CONFLICT')
        target = None
        try:
            amount = retail(at(mapping.price_column))
            validate_retail(amount)
            target = format(amount,'.2f')
        except GenerationError as exc:
            issues.append(str(exc).split(':')[0])
        yield PriceSourceRow(number,code,product,target,'INVALID' if issues else 'VALID',tuple(issues))
    if not header_seen:
        raise GenerationError('PRICE_HEADER_NOT_FOUND')
    if set(exclusions)-used_exclusions:
        raise GenerationError('EXCLUSION_ROW_NOT_FOUND')


def match_price_targets(rows: list[PriceSourceRow], observations: list[BackendPrice], mode: str):
    if mode not in ('DIRECT','PROMOTION','VERIFY'):
        raise GenerationError('INVALID_PRICE_MODE')
    by_product, by_sku = defaultdict(list), defaultdict(list)
    for item in observations:
        by_product[item.product_code].append(item)
        by_sku[item.sku_code].append(item)
    targets, issues, seen = [], [], set()
    for row in rows:
        if row.state != 'VALID':
            continue
        matches = by_product[row.code] if row.product_code == row.code else by_sku[row.code]
        if not matches:
            issues.append({'source_row':row.row_number,'code':row.code,'reason':'NOT_FOUND'})
        for item in matches:
            reason = None
            if (not item.product_id or not item.sku_id or not item.sku_code.startswith(item.product_code)
                    or len(by_sku[item.sku_code]) != 1 or len({v.product_id for v in by_product[item.product_code]})!=1
                    or (row.product_code and row.product_code!=item.product_code)):
                reason='BACKEND_IDENTITY_CONFLICT'
            elif item.sku_status != '启用中' or item.price_type != '标准价格':
                reason='SKU_STATUS_OR_PRICE_TYPE_UNSUPPORTED'
            elif item.sku_code in seen:
                reason='TARGET_SKU_DUPLICATE'
            try:
                validate_retail(item.sale_price)
                validate_retail(item.tag_price)
            except GenerationError:
                reason='BACKEND_PRICE_INVALID'
            if reason:
                issues.append({'source_row':row.row_number,'code':item.sku_code,'reason':reason})
                continue
            seen.add(item.sku_code)
            if mode=='VERIFY':
                state='MATCHED' if item.sale_price==Decimal(row.target_price) else 'MISMATCH'
            else:
                state='UNCHANGED' if mode=='DIRECT' and item.sale_price==Decimal(row.target_price) else 'CHANGE'
            targets.append(PriceTarget(row.row_number,item.product_code,item.sku_code,item.product_id,item.sku_id,
                                       format(item.sale_price,'.2f'),row.target_price,format(item.tag_price,'.2f'),
                                       state))
    return targets,issues


def split_price_packages(rows: list[dict], limit: int = 50000) -> list[list[dict]]:
    if type(limit) is not int or not 1 <= limit <= 50000:
        raise GenerationError('PACKAGE_LIMIT_INVALID')
    groups = defaultdict(list)
    for row in rows:
        groups[row['product_code']].append(row)
    result, package = [], []
    for code in sorted(groups):
        group = sorted(groups[code],key=lambda r:r['sku_code'])
        if len(group)>limit:
            raise GenerationError('PRODUCT_EXCEEDS_PACKAGE_LIMIT')
        if package and len(package)+len(group)>limit:
            result.append(package)
            package=[]
        package.extend(group)
    if package:
        result.append(package)
    return result
