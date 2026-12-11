"""Versioned, non-sensitive P4 collection progress projection."""
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_serializer, model_validator

SAFE_INTEGER = 9_007_199_254_740_991
EXECUTION_CONTRACT = 'af-hco-review-v1'


class Counts(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    records: int | None = Field(ge=0, le=SAFE_INTEGER)
    total: int | None = Field(ge=0, le=SAFE_INTEGER)
    complete: bool | None

    @model_validator(mode='after')
    def consistent(self):
        if self.records is not None and self.total is not None and self.records > self.total:
            raise ValueError('COLLECTION_COUNT_CONFLICT')
        if self.complete and (self.records is None or self.total != self.records):
            raise ValueError('COLLECTION_TOTAL_UNCONFIRMED')
        return self


class Products(Counts):
    pages: int | None = Field(ge=0, le=SAFE_INTEGER)


class Activities(Counts):
    details_read: int | None = Field(ge=0, le=SAFE_INTEGER)
    details_total: int | None = Field(ge=0, le=SAFE_INTEGER)
    details_failed: int | None = Field(default=None, ge=0, le=SAFE_INTEGER)

    @model_serializer(mode='wrap')
    def preserve_legacy_wire(self, handler):
        value = handler(self)
        # Old progress fingerprints include the exact v1 wire object. Missing
        # evidence stays unknown without changing a replay's original body.
        if 'details_failed' not in self.model_fields_set:
            value.pop('details_failed', None)
        return value

    @model_validator(mode='after')
    def details_consistent(self):
        if self.details_read is not None and self.details_total is not None and self.details_read > self.details_total:
            raise ValueError('COLLECTION_DETAIL_CONFLICT')
        if self.details_failed is not None and self.details_total is not None:
            if self.details_failed > self.details_total or (
                    self.details_read is not None and self.details_read + self.details_failed > self.details_total):
                raise ValueError('COLLECTION_DETAIL_CONFLICT')
        if self.complete and (self.details_read is None or self.details_total != self.details_read):
            raise ValueError('COLLECTION_DETAILS_UNCONFIRMED')
        if self.complete and self.details_failed not in (None, 0):
            raise ValueError('COLLECTION_DETAILS_FAILED')
        return self


class Collection(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    schema_version: Literal[1]
    state: Literal['NOT_STARTED', 'RUNNING', 'WAITING_LOGIN', 'COMPLETED', 'INCOMPLETE', 'FAILED', 'UNKNOWN']
    phase: Literal['WORKBOOK', 'PRODUCTS', 'ACTIVITIES', 'ARCHIVE']
    updated_at: str
    started_at: str | None
    finished_at: str | None
    products: Products
    activities: Activities
    source: Literal['DATA_QUERY', 'PAGE']
    error_code: Literal['INVALID_INPUT', 'INCOMPLETE_SOURCE', 'WAITING_FOR_OPERATOR',
                        'BROWSER_READ_FAILED', 'INTERNAL_ERROR', 'EVIDENCE_WRITE_FAILED',
                        'RECORD_WRITE_FAILED', 'LOG_WRITE_FAILED'] | None

    @field_validator('schema_version', mode='before')
    @classmethod
    def integer_version(cls, value):
        if type(value) is not int:
            raise ValueError('COLLECTION_VERSION_REQUIRES_INTEGER')
        return value

    @field_validator('updated_at', 'started_at', 'finished_at')
    @classmethod
    def aware_time(cls, value):
        if value is not None:
            parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
            if parsed.tzinfo is None:
                raise ValueError('COLLECTION_TIME_REQUIRES_TIMEZONE')
        return value

    @model_validator(mode='after')
    def completed_counts(self):
        if self.state == 'COMPLETED' and (not self.products.complete or not self.activities.complete or self.finished_at is None):
            raise ValueError('COLLECTION_INCOMPLETE')
        return self
