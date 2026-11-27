from __future__ import annotations

import re
from decimal import Decimal, InvalidOperation
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

Module = Literal["calculation", "formula", "coupon", "gift", "price", "stock"]


def decimal_value(value):
    try:
        number = Decimal(value)
    except (InvalidOperation, ValueError, TypeError):
        raise ValueError("金额或比例必须填写有效数字") from None
    if not number.is_finite():
        raise ValueError("金额或比例必须是有限数字")
    return number


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Step(StrictModel):
    name: str
    kind: Literal["fixed", "percent"]
    value: str
    base: Literal["activity", "remaining"] = "activity"
    digits: int = Field(default=2, ge=0, le=2)
    rounding: Literal["half_up", "up", "down"] = "half_up"

    @field_validator("value")
    @classmethod
    def amount(cls, value):
        if decimal_value(value)<0:
            raise ValueError("优惠必须是有限非负数")
        return value


class Entry(StrictModel):
    id: str
    item_id: str
    sku_id: str | None = None
    quantity: int = Field(default=1, ge=1, le=999)
    label: str = ""
    activity_price: str | None = None
    target_price: str | None = None
    discounts: list[Step] = Field(default_factory=list)
    calculation_confirmed: bool = False
    expected_coupons: list[dict] = Field(default_factory=list)
    expected_gifts: list[dict] | None = None
    expected_gift_names: list[dict] | None = None
    source: dict = Field(default_factory=dict)
    input_errors: list[str] = Field(default_factory=list)

    @field_validator("item_id", "sku_id")
    @classmethod
    def identifiers(cls, value):
        if value is not None and not re.fullmatch(r"\d{5,30}", value):
            raise ValueError("商品/SKU ID必须是完整数字字符串")
        return value

    @field_validator("activity_price", "target_price")
    @classmethod
    def money(cls, value):
        if value is not None and decimal_value(value)<0:
            raise ValueError("价格必须是有限非负数")
        return value


class PlanInput(StrictModel):
    gift_channel_mode: Literal['qianniu_only','dual_separate','rules_separate_v2']='qianniu_only'
    gift_rule_standards: list[dict] = Field(default_factory=list,max_length=500)
    gift_rule_sources: list[dict] | None = Field(default=None,max_length=200)
    title: str = Field(min_length=1, max_length=100)
    shop_name: str = Field(min_length=1, max_length=100)
    phase: str = Field(min_length=1)
    phase_start: str
    phase_end: str
    modules: list[Module]
    entries: list[Entry] = Field(min_length=1, max_length=2000)
    artifact_ids: list[str] = Field(default_factory=list)
    mapping_id: str | None = None
    auxiliary_mapping_ids: list[str] = Field(default_factory=list)
    scope_adjustments: dict = Field(default_factory=dict)
    price_tolerance: str | None = None
    price_label: str = "店铺优惠后"
    price_source: Literal["page", "seller_common"] = "page"
    seller_price_basis_confirmed: bool = False
    price_phase_confirmed: bool = False
    buyer_scene: str = Field(min_length=1)
    buyer_scene_confirmed: bool = False
    # Legacy values remain readable for historical reports, never for new plans.
    collector_mode: Literal["seller", "single", "separate"] = "seller"
    coupon_fields: list[Literal["amount", "threshold", "use_start", "use_end", "claim_start", "claim_end"]] = Field(default_factory=lambda: ["amount"])
    coupon_basis_confirmed: bool = False
    stock_remaining: int | None = Field(default=None, ge=0)
    stock_ratio: str | None = None
    confirmed: bool

    @model_validator(mode="after")
    def rules(self):
        from datetime import datetime
        start, end = datetime.fromisoformat(self.phase_start), datetime.fromisoformat(self.phase_end)
        if start.tzinfo is None or end.tzinfo is None or end <= start:
            raise ValueError("阶段起止需包含时区且结束晚于开始")
        if not self.confirmed or not self.modules or len(set(self.modules)) != len(self.modules):
            raise ValueError("必须确认范围且检查模块不得重复")
        if len({e.id for e in self.entries}) != len(self.entries):
            raise ValueError("记录ID重复")
        pairs = [(e.item_id,e.sku_id) for e in self.entries if e.sku_id is not None]
        if len(set(pairs)) != len(pairs):
            raise ValueError("同阶段商品/SKU记录重复，不能静默覆盖")
        if "price" in self.modules and (self.price_tolerance is None or decimal_value(self.price_tolerance)<0):
            raise ValueError("页面价检查必须明确填写非负阈值")
        if "price" in self.modules and self.price_source=="seller_common":
            if self.price_label!="当前普惠券后价" or not self.seller_price_basis_confirmed:
                raise ValueError("须确认后台普惠券后价与所选表格到手价口径一致；不代表个人结算价")
        if "coupon" in self.modules and not self.coupon_fields:
            raise ValueError("至少选择一个券核验字段")
        if self.stock_ratio is not None and not 0<=decimal_value(self.stock_ratio)<=1:
            raise ValueError("剩余比例需在0和1之间")
        if "stock" in self.modules and self.stock_remaining is None and self.stock_ratio is None:
            raise ValueError("券量检查必须填写数量或比例阈值")
        return self


class Observation(StrictModel):
    event_id: str = Field(min_length=8, max_length=100)
    sequence: int = Field(ge=1)
    entry_id: str
    module: Literal["coupon", "gift", "price", "stock"]
    captured_at: str
    source_url: str
    shop_name: str
    complete: bool = False
    provenance: Literal["browser", "official_export"] = "browser"
    data: dict
    error: str | None = None

    @field_validator("captured_at")
    @classmethod
    def timestamp(cls, value):
        from datetime import datetime
        if datetime.fromisoformat(value).tzinfo is None:
            raise ValueError("采集时间必须包含时区")
        return value


class MappingInput(StrictModel):
    artifact_id: str
    sheet: str
    block_id: str | None = None
    start_row: int = Field(ge=1)
    end_row: int = Field(ge=1)
    row_numbers: list[int] | None = None
    columns: dict[str,str]
    absent_fields: list[Literal['sku_id','official_discount','item_discount','coupon_discount','gift']] = Field(default_factory=list,max_length=5)
    wizard_checked: bool = False
    blank_discounts_zero: bool = False
    blank_gifts_none: bool = False
    calculation_confirmed: bool = False
    gift_aliases: dict[str,list[dict]] = Field(default_factory=dict)
    confirmed: bool

    @model_validator(mode="after")
    def validate_mapping(self):
        if not self.confirmed or self.end_row<self.start_row or self.end_row-self.start_row>10000:
            raise ValueError("必须确认有效数据范围")
        if not self.columns.get("item_id") or any(not re.fullmatch(r"[A-Z]{1,3}",c) for c in self.columns.values() if c):
            raise ValueError("映射需要商品ID列，列使用A、AB等字母")
        if len(set(self.absent_fields))!=len(self.absent_fields) or any(self.columns.get(k) for k in self.absent_fields):
            raise ValueError('同一字段不能既指定数据列，又确认本表没有该项')
        from openpyxl.utils.cell import column_index_from_string
        if any(column_index_from_string(c)>16384 for c in self.columns.values() if c):raise ValueError('列字母超出Excel范围，请使用A至XFD')
        if self.row_numbers is not None and (not self.row_numbers or len(self.row_numbers)>10000 or self.row_numbers!=sorted(set(self.row_numbers)) or any(not self.start_row<=r<=self.end_row for r in self.row_numbers)):
            raise ValueError("选定商品行必须唯一、有序且位于确认范围内")
        return self


class ColumnPreviewInput(StrictModel):
    artifact_id: str
    sheet: str
    start_row: int = Field(ge=1)
    end_row: int = Field(ge=1)
    columns: dict[str,str]

    @model_validator(mode='after')
    def check(self):
        from openpyxl.utils.cell import column_index_from_string
        if self.end_row<self.start_row or self.end_row-self.start_row>10000:raise ValueError('请填写有效的商品数据起止行，最多10001行')
        allowed={'item_id','sku_id','label','activity_price','official_discount','item_discount','coupon_discount','target_price','gift'}
        if set(self.columns)-allowed or any(not re.fullmatch('[A-Z]{1,3}',c) or column_index_from_string(c)>16384 for c in self.columns.values() if c):raise ValueError('请填写A、AB等有效Excel列字母')
        return self
