"""Explicit local API inputs; platform field mappings remain in verified readers."""
from typing import Literal
from dataclasses import dataclass
from datetime import datetime
from pydantic import field_validator
from pathlib import Path

from pydantic import BaseModel, ConfigDict, Field, StrictInt


class TrafficSheetInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    input_id: str = Field(pattern=r'^[a-f0-9]{32}$')
    sheet_name: str = Field(min_length=1)


class PriceSheetInput(TrafficSheetInput):
    period_year: int = Field(ge=1, le=9999, strict=True)
    column_mapping: dict[Literal['brand', 'code', 'price_flag', 'gender', 'effective_period',
                                 'time_note', 'department', 'key_item'], StrictInt] | None = None


class DailyPeriodInputs(BaseModel):
    model_config = ConfigDict(extra='forbid')
    traffic: list[TrafficSheetInput] = Field(min_length=1, max_length=24)
    prices: list[PriceSheetInput] = Field(default_factory=list, max_length=24)
    confirmed_genders: dict[str, Literal["男", "女"]] = Field(default_factory=dict)
    refund_exported_at: datetime | None = None
    cancellation_data_available: bool = True

    @field_validator("refund_exported_at")
    @classmethod
    def aware_export_time(cls, value):
        if value is not None and (value.tzinfo is None or value > datetime.now(value.tzinfo)):
            raise ValueError("退款导出时间需包含时区且不晚于当前时间")
        return value

    @field_validator("confirmed_genders")
    @classmethod
    def valid_gender_codes(cls, value):
        if any(not code.strip() or code != code.strip() for code in value):
            raise ValueError("性别确认需要完整非空款号")
        return value
    order_input_id: str | None = Field(default=None, pattern=r'^[a-f0-9]{32}$')
    refund_input_ids: list[str] = Field(default_factory=list, max_length=24)


class DailyBrandInputs(BaseModel):
    model_config = ConfigDict(extra='forbid')
    brand: Literal['ANF', 'HCO']
    current: DailyPeriodInputs
    prior: DailyPeriodInputs | None = None


class DailyReportRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    report_date: str = Field(pattern=r'^\d{4}-\d{2}-\d{2}$')
    comparison_date: str | None = Field(default=None, pattern=r'^\d{4}-\d{2}-\d{2}$')
    brands: list[DailyBrandInputs] = Field(min_length=1, max_length=2)
    trade_source: Literal['PLATFORM', 'FILES'] = 'PLATFORM'
    files_complete: bool = Field(default=False, strict=True)
    include_rprl: bool = False


class DailyDraftRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    text: str = Field(max_length=1024 * 1024)
    expected_revision: int = Field(ge=0, strict=True)


@dataclass(frozen=True)
class DailyTradeFiles:
    orders: Path
    refunds: tuple[Path, ...]
    evidence: tuple[dict, ...]
    complete: bool
