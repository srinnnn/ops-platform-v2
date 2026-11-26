from __future__ import annotations

from datetime import date, datetime
from decimal import Decimal
from enum import StrEnum
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict, Field


class RunStatus(StrEnum):
    COMPLETED = "completed"
    COMPLETED_WITH_WARNINGS = "completed_with_warnings"
    FAILED = "failed"


class Severity(StrEnum):
    INFO = "info"
    WARNING = "warning"
    ERROR = "error"


class SourceRef(BaseModel):
    model_config = ConfigDict(frozen=True)

    file: str
    sheet: str
    row: int
    business_key: str


class Issue(BaseModel):
    code: str
    severity: Severity
    message: str
    location: str | None = None
    source: SourceRef | None = None
    pending: dict[str, Any] | None = None


class CoreDailyRecord(BaseModel):
    report_date: date
    visitors: int
    page_views: int
    payment_amount: Decimal
    payment_buyers: int
    payment_child_orders: int
    payment_items: int
    payment_parent_orders: int
    followers: int | None = None
    member_total: int | None = None
    new_members: int | None = None
    active_members: int | None = None
    member_gmv: Decimal | None = None
    member_buyers: int | None = None
    raw_fields: dict[str, Any] = Field(default_factory=dict)
    normalized_fields: dict[str, Any] = Field(default_factory=dict)
    source: SourceRef


class ProductRecord(BaseModel):
    report_date: date
    product_id: str
    product_name: str
    visitors: int
    page_views: int
    bounce_rate: Decimal | None = None
    favorites: int
    add_to_cart: int
    payment_items: int
    payment_amount: Decimal
    payment_conversion_rate: Decimal | None = None
    successful_refund_amount: Decimal
    raw_headers: list[str] = Field(default_factory=list)
    raw_fields: list[Any] = Field(default_factory=list)
    source: SourceRef


class ChildOrderRecord(BaseModel):
    child_order_id: str
    parent_order_id: str
    product_title: str
    product_price: Decimal
    quantity: Decimal
    merchant_code: str
    buyer_payable_amount: Decimal
    payment_time: datetime
    product_id: str
    raw_fields: list[Any] = Field(default_factory=list)
    source: SourceRef


class ParentOrderRecord(BaseModel):
    order_id: str
    buyer_paid_amount: Decimal
    order_status: str
    payment_time: datetime
    item_quantity: Decimal
    shopping_card_info: str
    global_shopping_card_info: str
    raw_fields: list[Any] = Field(default_factory=list)
    source: SourceRef


class SkuMapping(BaseModel):
    primary_code: str
    fallback_code: str | None = None
    category: str
    quantity_multiplier: Decimal
    amount_divisor: Decimal
    barcode: str
    source: SourceRef


class PageSnapshot(BaseModel):
    report_date: date
    collected_at: datetime
    page_code: str
    url: str
    values: dict[str, Decimal | int | str]
    screenshot: str | None = None
    html_snapshot: str | None = None


class PageData(BaseModel):
    report_date: date
    pc_uv: int
    pc_pv: int
    wireless_uv: int
    wireless_pv: int
    all_uv: int | None = None
    all_pv: int | None = None
    pc_shop_favorite_buyers: int | None = None
    wireless_shop_favorite_buyers: int | None = None
    total_fans: int
    new_fans: int
    net_fans: int
    member_total: int
    new_members: int
    active_members: int
    member_gmv: Decimal
    member_buyers: int
    member_aov: Decimal | None
    old_coupon_claims: int | None
    old_coupon_gmv: Decimal | None
    new_coupon_claims: int | None
    new_coupon_gmv: Decimal | None
    pending_metrics: list[dict[str, Any]] = Field(default_factory=list)
    snapshots: list[PageSnapshot] = Field(default_factory=list)

    @property
    def previous_total_fans(self) -> int:
        return self.total_fans - self.net_fans


class InputBundle(BaseModel):
    template: Path
    i1_core_daily: Path
    i2_item_rank: Path
    i3_child_orders: Path
    i4_parent_orders: Path


class RunManifest(BaseModel):
    run_id: str
    report_date: date
    started_at: datetime
    finished_at: datetime | None = None
    status: RunStatus
    inputs: dict[str, str]
    input_hashes: dict[str, str] = Field(default_factory=dict)
    browser_snapshots: dict[str, str] = Field(default_factory=dict)
    spreadsheet_engine: dict[str, str] = Field(default_factory=dict)
    output_files: dict[str, str] = Field(default_factory=dict)
    issues: list[Issue] = Field(default_factory=list)
