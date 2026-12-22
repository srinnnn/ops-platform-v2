"""BAPE VERIFY-only contracts shared by the API and employee adapter."""
import re

from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator
from typing import Literal


class PriceMapping(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    sheet: str = Field(min_length=1, max_length=31)
    header_row: int = Field(ge=1, le=100)
    code_column: int = Field(ge=1, le=16384)
    price_column: int = Field(ge=1, le=16384)
    grain: Literal["PLU", "SKU"]
    product_column: int | None = Field(default=None, ge=1, le=16384)
    header_hash: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")

    @model_validator(mode="after")
    def valid_columns(self):
        columns = [self.code_column, self.price_column]
        if self.product_column is not None:
            columns.append(self.product_column)
            if self.grain != "SKU":
                raise ValueError("SKU_ONLY_PRODUCT_COLUMN")
        if len(columns) != len(set(columns)):
            raise ValueError("MAPPING_COLUMNS_CONFLICT")
        return self


def validate_parameters(params):
    if not isinstance(params, dict) or set(params) != {"mapping"}:
        raise ValueError("BAPE_CONFIRMED_MAPPING_REQUIRED")
    try:
        mapping = PriceMapping.model_validate(params["mapping"])
    except ValidationError:
        raise ValueError("BAPE_INVALID_FIELD_MAPPING") from None
    return {"mapping": mapping.model_dump(exclude_none=True)}


def validate_result(task, details, *, max_bytes=10 * 1024 * 1024):
    counts = ("matched_skus", "different_skus", "compared_skus", "issues", "input_rows")
    expected = {"source_sha256", "output_sha256", "output_size", "verification_result", *counts}
    if not isinstance(details, dict) or set(details) != expected:
        raise ValueError("BAPE_INVALID_RESULT")
    if (details["source_sha256"] != task["standard_sha256"]
            or not re.fullmatch(r"[a-f0-9]{64}", str(details["output_sha256"]))
            or type(details["output_size"]) is not int or not 0 < details["output_size"] <= max_bytes):
        raise ValueError("BAPE_INVALID_RESULT_BINDING")
    if any(type(details[k]) is not int or details[k] < 0 for k in counts):
        raise ValueError("BAPE_INVALID_COUNTS")
    if details["matched_skus"] + details["different_skus"] != details["compared_skus"]:
        raise ValueError("BAPE_INCONSISTENT_COUNTS")
    result = details["verification_result"]
    if result not in ("INCOMPLETE", "DIFFERENCES", "PASS"):
        raise ValueError("BAPE_INVALID_VERDICT")
    if result != "INCOMPLETE" and (not details["compared_skus"] or not details["input_rows"]
            or details["issues"] or (result == "PASS") != (details["different_skus"] == 0)):
        raise ValueError("BAPE_INCONSISTENT_VERDICT")
    return {**details, "complete": result != "INCOMPLETE",
            "outcome": {"INCOMPLETE": "UNKNOWN", "DIFFERENCES": "FAIL", "PASS": "PASS"}[result]}
