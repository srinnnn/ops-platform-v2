"""File-mode report input. Brand and employee come from the server scope."""

from datetime import date, datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, field_validator, model_validator

from .engine.domain import SHANGHAI


APP_ID = "p1-anf-hco-daily-report"
MAX_FILES = 20
SLOT = Annotated[str, Field(pattern=r"^[a-z][a-z0-9-]{0,31}$")]


class Sheet(BaseModel):
    model_config = ConfigDict(extra="forbid")

    slot: SLOT
    sheet_name: str = Field(min_length=1, max_length=31)


class PriceSheet(Sheet):
    period_year: int = Field(ge=1, le=9999, strict=True)
    column_mapping: dict[Literal["brand", "code", "price_flag", "gender", "effective_period",
                                 "time_note", "department", "key_item"], StrictInt] | None = None


class Period(BaseModel):
    model_config = ConfigDict(extra="forbid")

    traffic: list[Sheet] = Field(min_length=1, max_length=MAX_FILES)
    orders: SLOT
    refunds: list[SLOT] = Field(default_factory=list, max_length=MAX_FILES)
    prices: list[PriceSheet] = Field(default_factory=list, max_length=MAX_FILES)
    refund_exported_at: datetime | None = None
    confirmed_genders: dict[str, Literal["男", "女"]] = Field(default_factory=dict, max_length=200)

    @field_validator("confirmed_genders")
    @classmethod
    def valid_codes(cls, mapping):
        if any(not code or code != code.strip() or len(code) > 96 for code in mapping):
            raise ValueError("性别确认需要完整非空款号")
        return mapping

    @model_validator(mode="after")
    def cutoff(self):
        if bool(self.refunds) != (self.refund_exported_at is not None):
            raise ValueError("退款文件及真实导出时间需一同提供")
        if self.refund_exported_at is not None:
            if self.refund_exported_at.utcoffset() is None or self.refund_exported_at > datetime.now(SHANGHAI):
                raise ValueError("退款导出时间需包含时区且不晚于当前时间")
        return self

    def files(self):
        return [*(('traffic', item.slot) for item in self.traffic), ('orders', self.orders),
                *(('refunds', slot) for slot in self.refunds), *(('prices', item.slot) for item in self.prices)]


class ReportInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    report_date: date
    comparison_date: date | None = None
    confirmed_store: str = Field(min_length=1, max_length=80)
    files_complete: StrictBool
    current: Period
    prior: Period | None = None
    include_rprl: bool = Field(default=False, strict=True)

    @model_validator(mode="after")
    def scope(self):
        if not self.files_complete:
            raise ValueError("请明确确认订单和退款文件范围完整")
        if not self.current.refunds:
            raise ValueError("本期无取消时仍须提供带表头的空退款导出")
        slots = self.file_slots()
        if len(slots) > MAX_FILES:
            raise ValueError("输入文件超出上传上限")
        today = datetime.now(SHANGHAI).date()
        if self.report_date >= today or (self.comparison_date and self.comparison_date >= today):
            raise ValueError("报数日和对比日必须完整结束后才能生成全天日报")
        return self

    def file_slots(self):
        by_slot = {}
        for kind, slot in self.current.files() + (self.prior.files() if self.prior else []):
            if by_slot.setdefault(slot, kind) != kind:
                raise ValueError("同一输入文件标识不能用于不同类型")
        return list(by_slot)
