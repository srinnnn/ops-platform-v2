"""AAPE review inputs and result invariants."""

from datetime import datetime
import re
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator


APPLICATION_ID = "p4-aape-price-verification"
EXECUTION_CONTRACT = "aape-price-review-v2"
MIB = 1024 ** 2
CAPTURE_LIMIT = 64 * MIB
STANDARD_LIMIT = 20 * MIB


class AapeReviewError(ValueError):
    def __init__(self, code: str, status_code: int = 422):
        super().__init__(code)
        self.code = code
        self.status_code = status_code


class WorkbookTooLarge(AapeReviewError):
    def __init__(self):
        super().__init__("AAPE_WORKBOOK_TOO_LARGE", 413)


class _Input(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)


Column = Annotated[int, Field(ge=1, le=16384)]
Identifier = Annotated[str, Field(min_length=1, max_length=128)]
Hash = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]


class AapeServiceSettings(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)

    brand_id: Identifier
    application_id: Literal["p4-aape-price-verification"] = APPLICATION_ID
    shop_id: str = Field(pattern=r"^[1-9][0-9]*$")
    store_name: str = Field(min_length=1, pattern=r"^\S(?:.*\S)?$")

    @field_validator("brand_id")
    @classmethod
    def check_brand(cls, value):
        # Core workspace identifiers also allow named scopes.
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}", value):
            raise ValueError("INVALID_BRAND_ID")
        if re.fullmatch(r"[0-9A-Fa-f]{32}", value) and value != value.lower():
            raise ValueError("INVALID_BRAND_ID")
        return value

    @property
    def scope(self):
        return self.brand_id, self.application_id


class PriceMapping(_Input):
    sheet: str = Field(min_length=1)
    header_row: int = Field(ge=1, le=100)
    code_column: Column
    price_column: Column
    grain: Literal["PLU", "SKU"]
    product_column: Column | None = None

    @model_validator(mode="after")
    def distinct(self):
        columns = [self.code_column, self.price_column]
        if self.grain == "PLU" and "product_column" in self.model_fields_set:
            raise ValueError("PLU_PRODUCT_COLUMN_FORBIDDEN")
        if self.product_column is not None:
            columns.append(self.product_column)
        if len(columns) != len(set(columns)):
            raise ValueError("MAPPING_COLUMNS_CONFLICT")
        return self


def _timestamp(value: str) -> str:
    if datetime.fromisoformat(value).tzinfo is None:
        raise ValueError("TIMEZONE_REQUIRED")
    return value


class InventorySnapshotInput(_Input):
    operator_id: Identifier
    submitted_after: str
    expected_products: int = Field(gt=0)
    expected_skus: int = Field(gt=0)
    expected_parts: int = Field(gt=0)
    baseline_ids: list[Identifier]
    inventory_sha256: Hash
    selling_count: int = Field(ge=0)
    warehouse_count: int = Field(ge=0)
    selling_ids_sha256: Hash

    _time = field_validator("submitted_after")(_timestamp)

    @model_validator(mode="after")
    def counts(self):
        if self.selling_count + self.warehouse_count != self.expected_products:
            raise ValueError("INVENTORY_COUNT_MISMATCH")
        return self


class ExportStateUpdate(_Input):
    phase: Literal["EXPORT_SUBMITTING", "EXPORT_SUBMITTED", "EXPORT_FAILED", "CANCELLED"]
    export_task_id: Identifier | None = None
    export_file_name: str | None = Field(default=None, min_length=1, max_length=255)
    export_created_at: str | None = None
    reason: Literal[
        "MERCHANT_EXPORT_FAILED", "MERCHANT_EXPORT_AMBIGUOUS", "INVENTORY_CHANGED",
        "WRONG_SHOP", "OPERATOR_CHANGED",
    ] | None = None

    @model_validator(mode="after")
    def evidence(self):
        if (self.phase == "EXPORT_FAILED") != (self.reason is not None):
            raise ValueError("EXPLICIT_EXPORT_FAILURE_REQUIRED")
        if self.export_created_at:
            _timestamp(self.export_created_at)
        identity = (self.export_task_id, self.export_file_name, self.export_created_at)
        if self.phase == "EXPORT_SUBMITTED":
            if not all(identity):
                raise ValueError("EXPORT_IDENTITY_REQUIRED")
        elif any(value is not None for value in identity):
            raise ValueError("UNEXPECTED_EXPORT_IDENTITY")
        return self


class CaptureMetadata(_Input):
    shop_id: str = Field(pattern=r"^[1-9][0-9]*$")
    export_task_id: Identifier
    file_name: str = Field(min_length=1, max_length=255, pattern=r"(?i)^[^/\\\x00]+\.zip$")
    sha256: Hash
    size: int = Field(gt=0, le=CAPTURE_LIMIT)
    created_at: str
    downloaded_at: str
    workbook_count: int = Field(gt=0)
    operator_id: Identifier

    _time = field_validator("created_at", "downloaded_at")(_timestamp)

    @model_validator(mode="after")
    def chronology(self):
        if datetime.fromisoformat(self.downloaded_at) < datetime.fromisoformat(self.created_at):
            raise ValueError("INVALID_CAPTURE_TIME")
        return self


def verdict(counts):
    if counts["issues"] or not counts["compared_skus"] or not counts["input_rows"]:
        return "INCOMPLETE"
    return "DIFFERENCES" if counts["different_skus"] else "PASS"
