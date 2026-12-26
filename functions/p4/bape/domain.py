"""BAPE review inputs and result invariants."""

from datetime import datetime, timedelta
import re
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator


BAPE_BRAND_ID = "b3fcfcc319ba669fae2a92780cc62601"
APPLICATION_ID = "p4-bape-price-verification"
SHOP_ID = "22"
STORE_NAME = "Bape商城"
EXECUTION_CONTRACT = "bape-price-review-v2"
SCOPE = (BAPE_BRAND_ID, APPLICATION_ID)
MIB = 1024 ** 2
CAPTURE_LIMIT = 64 * MIB
STANDARD_LIMIT = 20 * MIB


class BapeReviewError(ValueError):
    def __init__(self, code: str, status_code: int = 422):
        super().__init__(code)
        self.code = code
        self.status_code = status_code


class WorkbookTooLarge(BapeReviewError):
    def __init__(self):
        super().__init__("BAPE_WORKBOOK_TOO_LARGE", 413)


class _Input(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)


Column = Annotated[int, Field(ge=1, le=16384)]
Identifier = Annotated[str, Field(min_length=1, max_length=128)]
Hash = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]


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
        if self.product_column is not None:
            if self.grain != "SKU":
                raise ValueError("PLU_PRODUCT_COLUMN_FORBIDDEN")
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
        if datetime.fromisoformat(self.downloaded_at) < datetime.fromisoformat(self.created_at) - timedelta(seconds=60):
            raise ValueError("INVALID_CAPTURE_TIME")
        return self


def validate_parameters(params):
    if not isinstance(params, dict) or set(params) != {"mapping"}:
        raise BapeReviewError("BAPE_CONFIRMED_MAPPING_REQUIRED")
    try:
        mapping = PriceMapping.model_validate(params["mapping"])
    except ValidationError as exc:
        raise BapeReviewError("BAPE_INVALID_FIELD_MAPPING") from exc
    return {"mapping": mapping.model_dump(exclude_none=True)}


def verdict(counts):
    if counts["issues"] or not counts["compared_skus"] or not counts["input_rows"]:
        return "INCOMPLETE"
    return "DIFFERENCES" if counts["different_skus"] else "PASS"


def validate_result(task, details, max_bytes=512 * MIB):
    counts = {"matched_skus", "different_skus", "compared_skus", "issues", "input_rows"}
    required = counts | {"source_sha256", "output_sha256", "output_size", "verification_result"}
    if not isinstance(details, dict) or not required <= details.keys() <= required | {"catalog_products", "catalog_skus"}:
        raise BapeReviewError("BAPE_INVALID_RESULT")
    if (details["source_sha256"] != task["standard_sha256"]
            or not re.fullmatch("[a-f0-9]{64}", str(details["output_sha256"]))
            or type(details["output_size"]) is not int or not 0 < details["output_size"] <= max_bytes):
        raise BapeReviewError("BAPE_INVALID_RESULT_BINDING")
    counts.update(details.keys() - required)
    if (any(type(details[k]) is not int or details[k] < 0 for k in counts)
            or details["matched_skus"] + details["different_skus"] != details["compared_skus"]):
        raise BapeReviewError("BAPE_INCONSISTENT_COUNTS")
    if details["verification_result"] != verdict(details):
        raise BapeReviewError("BAPE_INCONSISTENT_VERDICT")
    return dict(details)
