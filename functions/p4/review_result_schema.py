"""Bounded facts from the existing ANF/HCO result, never raw merchant payloads."""
import json
import re
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .adapters import normalize_http
from .collection_schema import Collection, SAFE_INTEGER

MAX_SHEETS = 10
MAX_ITEMS = 10
MAX_RESULT_BYTES = 64 * 1024
Count = int | None


class Facts(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)


class Difference(Facts):
    total: Count = Field(ge=0, le=SAFE_INTEGER)
    items: list[str] = Field(max_length=MAX_ITEMS)
    truncated: bool

    @model_validator(mode='after')
    def counts(self):
        if any(not value or len(value) > 128 for value in self.items):
            raise ValueError('INVALID_RESULT_CODE')
        if self.total is not None and (self.total < len(self.items) or self.truncated != (self.total > len(self.items))):
            raise ValueError('INVALID_RESULT_TOTAL')
        return self


class Stage(Facts):
    baseline_sheet: str = Field(min_length=1, max_length=128)
    baseline_product_rows: Count = Field(ge=0, le=SAFE_INTEGER)
    baseline_unique_count: Count = Field(ge=0, le=SAFE_INTEGER)
    added_count: Count = Field(ge=0, le=SAFE_INTEGER)

    @model_validator(mode='after')
    def counts(self):
        if self.baseline_unique_count is not None and self.baseline_product_rows is not None and self.baseline_unique_count > self.baseline_product_rows:
            raise ValueError('RESULT_BASELINE_COUNT_CONFLICT')
        return self


class Duplicate(Facts):
    code: str = Field(min_length=1, max_length=128)
    count: int = Field(ge=2, le=SAFE_INTEGER)


class Duplicates(Facts):
    total: Count = Field(ge=0, le=SAFE_INTEGER)
    items: list[Duplicate] = Field(max_length=MAX_ITEMS)
    truncated: bool

    @model_validator(mode='after')
    def counts(self):
        if self.total is not None and (self.total < len(self.items) or self.truncated != (self.total > len(self.items))):
            raise ValueError('INVALID_DUPLICATE_TOTAL')
        return self


class ProductSheet(Facts):
    sheet_name: str = Field(min_length=1, max_length=128)
    status: Literal['MATCH', 'MISMATCH', 'UNKNOWN']
    file_product_rows: Count = Field(ge=0, le=SAFE_INTEGER)
    file_unique_count: Count = Field(ge=0, le=SAFE_INTEGER)
    backend_record_count: Count = Field(ge=0, le=SAFE_INTEGER)
    backend_unique_count: Count = Field(ge=0, le=SAFE_INTEGER)
    matched_count: Count = Field(ge=0, le=SAFE_INTEGER)
    file_duplicate_count: Count = Field(ge=0, le=SAFE_INTEGER)
    backend_duplicate_count: Count = Field(ge=0, le=SAFE_INTEGER)
    missing_in_activity: Difference
    extra_in_activity: Difference
    file_duplicates: Duplicates
    backend_duplicates: Duplicates
    stage: Stage | None

    @model_validator(mode='after')
    def counts(self):
        values = [self.file_product_rows, self.file_unique_count, self.backend_record_count,
                  self.backend_unique_count, self.matched_count, self.file_duplicate_count, self.backend_duplicate_count,
                  self.missing_in_activity.total, self.extra_in_activity.total]
        if all(value is not None for value in values):
            rows, unique, records, actual, matched, duplicate, actual_duplicate, missing, extra = values
            if (unique > rows or actual > records or matched > min(unique, actual) or duplicate != rows-unique
                    or actual_duplicate != records-actual or missing != unique-matched or extra != actual-matched
                    or self.status != ('MISMATCH' if missing or extra else 'MATCH')):
                raise ValueError('RESULT_SHEET_COUNT_CONFLICT')
        for duplicate, extra, unique in ((self.file_duplicates, self.file_duplicate_count, self.file_unique_count),
                                         (self.backend_duplicates, self.backend_duplicate_count, self.backend_unique_count)):
            if duplicate.total is not None and unique is not None and duplicate.total > unique:
                raise ValueError('RESULT_DUPLICATE_COUNT_CONFLICT')
            observed = sum(item.count-1 for item in duplicate.items)
            if extra is not None and (observed > extra or duplicate.total is not None and not duplicate.truncated and observed != extra):
                raise ValueError('RESULT_DUPLICATE_COUNT_CONFLICT')
        if self.stage is not None and self.file_unique_count is not None and self.stage.baseline_unique_count is not None and self.stage.added_count is not None and self.file_unique_count != self.stage.baseline_unique_count+self.stage.added_count:
            raise ValueError('RESULT_STAGE_COUNT_CONFLICT')
        return self


class Products(Facts):
    status: Literal['MATCH', 'MISMATCH', 'UNKNOWN']
    complete: bool
    sheets_total: Count = Field(ge=0, le=SAFE_INTEGER)
    truncated: bool
    sheets: list[ProductSheet] = Field(max_length=MAX_SHEETS)

    @model_validator(mode='after')
    def counts(self):
        if self.sheets_total is not None and (self.sheets_total < len(self.sheets) or self.truncated != (self.sheets_total > len(self.sheets))):
            raise ValueError('INVALID_RESULT_SHEETS')
        if self.complete and (self.status == 'UNKNOWN' or not self.sheets_total or not self.sheets or any(
            row.status == 'UNKNOWN' or any(getattr(row, field) is None for field in (
                'file_product_rows', 'file_unique_count', 'backend_record_count', 'backend_unique_count',
                'matched_count', 'file_duplicate_count', 'backend_duplicate_count'))
            or row.missing_in_activity.total is None or row.extra_in_activity.total is None
            or row.file_duplicates.total is None or row.backend_duplicates.total is None
            or row.file_product_rows == 0 or row.file_unique_count == 0
            or row.stage is not None and any(getattr(row.stage,key) is None for key in ('baseline_product_rows','baseline_unique_count','added_count'))
            for row in self.sheets)):
            raise ValueError('RESULT_PRODUCTS_INCOMPLETE')
        if self.status == 'MATCH' and any(row.status != 'MATCH' for row in self.sheets):
            raise ValueError('RESULT_PRODUCT_STATUS_CONFLICT')
        if self.complete and not self.truncated and (self.status == 'MISMATCH') != any(row.status == 'MISMATCH' for row in self.sheets):
            raise ValueError('RESULT_PRODUCT_STATUS_CONFLICT')
        return self


class Activity(Facts):
    activity_id: str = Field(pattern=r'^P[0-9]+$', max_length=80)
    name: str = Field(max_length=256)
    start: str
    end: str


class Conflict(Facts):
    activity_ids: list[str] = Field(min_length=2, max_length=2)
    label: str = Field(min_length=1, max_length=256)
    overlap_start: str
    overlap_end: str
    activities: list[Activity] = Field(min_length=2, max_length=2)

    @model_validator(mode='after')
    def bindings(self):
        from datetime import datetime

        if self.activity_ids != [item.activity_id for item in self.activities] or len(set(self.activity_ids)) != 2:
            raise ValueError('INVALID_RESULT_ACTIVITIES')
        for start, end in [(self.overlap_start, self.overlap_end), *((a.start, a.end) for a in self.activities)]:
            if any(not re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})',value) for value in (start,end)):
                raise ValueError('INVALID_RESULT_TIME')
            first, last = (datetime.fromisoformat(value.replace('Z', '+00:00')) for value in (start, end))
            if first.tzinfo is None or last.tzinfo is None or first > last:
                raise ValueError('INVALID_RESULT_TIME')
        starts=[datetime.fromisoformat(a.start.replace('Z','+00:00')) for a in self.activities]
        ends=[datetime.fromisoformat(a.end.replace('Z','+00:00')) for a in self.activities]
        if datetime.fromisoformat(self.overlap_start.replace('Z','+00:00'))!=max(starts) or datetime.fromisoformat(self.overlap_end.replace('Z','+00:00'))!=min(ends):
            raise ValueError('INVALID_RESULT_OVERLAP')
        return self


class Labels(Facts):
    status: Literal['CLEAR', 'CONFLICT', 'UNKNOWN']
    complete: bool
    conflicts_total: Count = Field(ge=0, le=SAFE_INTEGER)
    observed_conflicts: int = Field(ge=0, le=SAFE_INTEGER)
    truncated: bool
    conflicts: list[Conflict] = Field(max_length=MAX_ITEMS)

    @model_validator(mode='after')
    def counts(self):
        if self.observed_conflicts < len(self.conflicts) or self.truncated != (self.observed_conflicts > len(self.conflicts)):
            raise ValueError('INVALID_RESULT_CONFLICTS')
        if self.complete and (self.status == 'UNKNOWN' or self.conflicts_total != self.observed_conflicts
                or (self.status == 'CLEAR') != (self.conflicts_total == 0)):
            raise ValueError('RESULT_LABELS_INCOMPLETE')
        if not self.complete and self.conflicts_total is not None:
            raise ValueError('RESULT_CONFLICT_TOTAL_UNCONFIRMED')
        return self


class ReviewResult(Facts):
    schema_version: Literal[1]
    review_id: str = Field(pattern=r'^[A-Za-z0-9_-]{1,128}$')
    complete: bool
    outcome: Literal['PASS', 'FAIL', 'UNKNOWN']
    products: Products
    labels: Labels

    @field_validator('schema_version', mode='before')
    @classmethod
    def integer_version(cls, value):
        if type(value) is not int:
            raise ValueError('RESULT_VERSION_REQUIRES_INTEGER')
        return value

    @model_validator(mode='after')
    def conclusion(self):
        expected = 'UNKNOWN'
        if self.complete:
            if not self.products.complete or not self.labels.complete:
                raise ValueError('RESULT_INCOMPLETE')
            expected = 'FAIL' if self.products.status == 'MISMATCH' or self.labels.status == 'CONFLICT' else 'PASS'
        if self.outcome != expected:
            raise ValueError('INVALID_RESULT_OUTCOME')
        if len(json.dumps(self.model_dump(),ensure_ascii=False,separators=(',',':')).encode('utf8')) > MAX_RESULT_BYTES:
            raise ValueError('RESULT_PROJECTION_TOO_LARGE')
        return self


def result_projection(raw):
    """Select only known business facts; absent counts stay unknown, not zero."""
    product, label = raw.get('product_check', {}), raw.get('conflict_check', {})
    rows, conflicts = product.get('sheets'), label.get('conflicts')
    if not isinstance(rows,list) or not isinstance(conflicts,list):
        raise ValueError('RESULT_DETAILS_UNAVAILABLE')
    known_counts = ('file_product_rows', 'file_unique_count', 'backend_record_count', 'backend_unique_count',
                    'matched_count', 'file_duplicate_count', 'backend_duplicate_count')
    product_complete = product.get('status') in ('MATCH', 'MISMATCH') and bool(rows) and all(
        row.get('status') in ('MATCH', 'MISMATCH') and all(type(row.get(key)) is int for key in known_counts)
        and all(isinstance(row.get(key), list) for key in ('missing_in_activity', 'extra_in_activity'))
        and all(isinstance(row.get(key), dict) for key in ('file_duplicates','backend_duplicates'))
        and (row.get('stage') is None or all(type(row['stage'].get(key)) is int for key in ('baseline_product_rows','baseline_unique_count','new_unique_count')))
        for row in rows)
    sheets = []
    for row in rows:
        if not isinstance(row.get('sheet_name'), str) or not 1 <= len(row['sheet_name']) <= 128 or len(sheets) == MAX_SHEETS:
            continue
        item = {key: row.get(key) for key in ('sheet_name', 'status', 'file_product_rows', 'file_unique_count',
            'backend_record_count', 'backend_unique_count', 'matched_count', 'file_duplicate_count', 'backend_duplicate_count')}
        for key in ('missing_in_activity', 'extra_in_activity'):
            values = row.get(key)
            selected = [value for value in values if isinstance(value, str) and 1 <= len(value) <= 128][:MAX_ITEMS] if isinstance(values, list) else []
            item[key] = dict(total=len(values) if isinstance(values, list) else None,
                items=selected, truncated=isinstance(values, list) and len(values) > len(selected))
        for key in ('file_duplicates', 'backend_duplicates'):
            values = row.get(key)
            selected = [dict(code=code, count=count) for code, count in values.items()
                        if isinstance(code, str) and 1 <= len(code) <= 128][:MAX_ITEMS] if isinstance(values, dict) else []
            item[key] = dict(total=len(values) if isinstance(values, dict) else None, items=selected,
                             truncated=isinstance(values, dict) and len(values) > len(selected))
        stage = row.get('stage')
        item['stage'] = None if stage is None else {**{key: stage.get(key) for key in (
            'baseline_sheet', 'baseline_product_rows', 'baseline_unique_count')}, 'added_count': stage.get('new_unique_count')}
        sheets.append(item)
    label_complete = label.get('status') in ('CLEAR', 'CONFLICT')
    if any(key in label for key in ('source_activity_count','candidate_count','details_read')):
        source,candidates,read=(label.get(key) for key in ('source_activity_count','candidate_count','details_read'))
        label_complete = label_complete and all(type(value) is int and 0 <= value <= SAFE_INTEGER for value in (source,candidates,read)) and read == candidates and candidates <= source
    if raw.get('collection') is not None:
        collected=Collection.model_validate(raw['collection'])
        product_complete = product_complete and collected.products.complete is True
        label_complete = label_complete and collected.activities.complete is True
    safe_conflicts = []
    for row in conflicts:
        item = {**{key: row.get(key) for key in ('activity_ids', 'label', 'overlap_start', 'overlap_end')},
            'activities': [{key: activity.get(key) for key in ('activity_id', 'name', 'start', 'end')} for activity in row.get('activities', [])]}
        try:
            checked = Conflict.model_validate(item).model_dump()
        except ValueError:
            continue  # Never shorten identifiers/names into different merchant facts.
        if len(safe_conflicts) < MAX_ITEMS:
            safe_conflicts.append(checked)
    normalized = normalize_http('anf', raw)
    result = dict(schema_version=1, review_id=raw['review_id'], complete=normalized['complete'] and product_complete and label_complete,
        outcome=normalized['outcome'], products=dict(status=product.get('status', 'UNKNOWN'), complete=product_complete,
            sheets_total=len(rows) if product.get('status') in ('MATCH', 'MISMATCH') else None,
            truncated=len(rows)>len(sheets), sheets=sheets),
        labels=dict(status=label.get('status', 'UNKNOWN'), complete=label_complete,
            conflicts_total=len(conflicts) if label_complete else None, observed_conflicts=len(conflicts),
            truncated=len(conflicts)>len(safe_conflicts), conflicts=safe_conflicts))
    if not result['complete']:
        result['outcome'] = 'UNKNOWN'
    # Multibyte identifiers can otherwise exceed the existing 128KiB workspace
    # summary limit even when each list individually satisfies its item cap.
    lists = [(sheet[key], 'items') for sheet in sheets for key in (
        'missing_in_activity','extra_in_activity','file_duplicates','backend_duplicates')]
    lists.append((result['labels'],'conflicts'))
    while len(json.dumps(result,ensure_ascii=False,separators=(',',':')).encode('utf8')) > MAX_RESULT_BYTES:
        candidates = [(container,key) for container,key in lists if container[key]]
        if not candidates:
            raise ValueError('RESULT_PROJECTION_TOO_LARGE')
        container,key = max(candidates,key=lambda pair:len(json.dumps(pair[0][pair[1]],ensure_ascii=False)))
        container[key].pop()
        container['truncated'] = True
    return ReviewResult.model_validate(result).model_dump()
