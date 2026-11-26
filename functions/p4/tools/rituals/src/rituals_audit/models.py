from __future__ import annotations

import hashlib
import json
from decimal import Decimal, InvalidOperation
from enum import StrEnum
from typing import Annotated
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator


class Model(BaseModel):
    model_config = ConfigDict(extra="forbid", validate_assignment=True)


Identifier = Annotated[str, Field(min_length=1, max_length=160, pattern=r"^[^\s\x00-\x1f]+$")]
Digest = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]
MinorAmount = Annotated[int, Field(strict=True, ge=0, le=10**12)]


class Channel(StrEnum):
    MINI = "mini_program"
    WECHAT = "wechat_shop"


class Stage(StrEnum):
    FORM = "form"
    DRAFT = "draft"
    REVIEW = "review"
    LIVE = "live"


class Result(StrEnum):
    PASS = "PASS"
    FAIL = "FAIL"
    INCOMPLETE = "INCOMPLETE"
    STALE = "STALE"
    ERROR = "ERROR"


class ControlLevel(StrEnum):
    READ_ONLY = "read_only"


class Action(StrEnum):
    INSPECT = "inspect"


def canonical(value: object) -> bytes:
    if isinstance(value, BaseModel):
        value = value.model_dump(mode="json")
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")


def fingerprint(value: object) -> str:
    return hashlib.sha256(canonical(value)).hexdigest()


def yuan_to_minor(value: str) -> int:
    """Convert an unambiguous decimal to fen; never round or accept floats."""
    if not isinstance(value, str):
        raise ValueError("金额必须以十进制文本提供")
    text = value.strip()
    import re
    if not re.fullmatch(r"(?:0|[1-9]\d*)(?:\.\d{1,2})?", text):
        raise ValueError("金额格式不明确，必须人工确认")
    try:
        amount = Decimal(text) * 100
    except InvalidOperation as exc:
        raise ValueError("金额无效") from exc
    if amount > 10**12:
        raise ValueError("金额超过支持范围")
    return int(amount)


class Region(Model):
    document_sha256: Digest
    page: int = Field(ge=1, le=10000)
    bbox: tuple[float, float, float, float]
    text: str = Field(min_length=1, max_length=10000)
    method: str = Field(pattern=r"^(text|manual)$")

    @field_validator("bbox")
    @classmethod
    def valid_bbox(cls, value):
        import math
        if not all(math.isfinite(n) and 0 <= n <= 1 for n in value):
            raise ValueError("原文区域坐标必须为0到1的有限数")
        if value[0] >= value[2] or value[1] >= value[3]:
            raise ValueError("原文区域为空或反向")
        return value


class StandardRow(Model):
    code: Identifier
    name: str = Field(min_length=1, max_length=500)
    specification: str = Field(min_length=1, max_length=500)
    price_minor: MinorAmount
    currency: str = Field(default="CNY", pattern=r"^CNY$")
    price_field: str = Field(default="base_sale_price", pattern=r"^base_sale_price$")
    channels: list[Channel] = Field(min_length=1, max_length=2)
    source_regions: list[Region] = Field(min_length=1, max_length=20)
    confirmation_note: str = Field(default="", max_length=2000)

    @field_validator("channels")
    @classmethod
    def unique_channels(cls, value):
        if len(set(value)) != len(value):
            raise ValueError("渠道重复")
        return value


class ConfirmStandard(Model):
    batch_id: Identifier
    rows: list[StandardRow] = Field(min_length=1, max_length=5000)
    confirmed_codes: list[Identifier] = Field(min_length=1, max_length=5000)
    excluded_codes: dict[str, str] = Field(default_factory=dict)
    candidate_manifest_sha256: Digest

    @model_validator(mode="after")
    def confirmed_coverage(self):
        codes = [row.code for row in self.rows]
        if len(codes) != len(set(codes)):
            raise ValueError("标准存在重复款号，必须先处理冲突")
        if len(self.confirmed_codes) != len(set(self.confirmed_codes)) or set(codes) != set(self.confirmed_codes):
            raise ValueError("每个正式标准款号都必须明确确认")
        if set(codes) & set(self.excluded_codes):
            raise ValueError("同一款号不能同时纳入和排除")
        if any(not reason.strip() for reason in self.excluded_codes.values()):
            raise ValueError("排除项必须提供原因")
        return self


class ProductBinding(Model):
    batch_id: Identifier
    standard_id: Identifier
    channel: Channel
    shop_id: Identifier
    product_id: Identifier
    expected_codes: list[Identifier] = Field(min_length=1, max_length=1000)

    @field_validator("expected_codes")
    @classmethod
    def unique_expected(cls, value):
        if len(value) != len(set(value)):
            raise ValueError("应核款号重复")
        return value


class Sku(Model):
    sku_id: Identifier
    sku_code: Identifier
    specification: str = Field(min_length=1, max_length=500)
    price_minor: MinorAmount | None


class Snapshot(Model):
    channel: Channel
    shop_id: Identifier
    product_id: Identifier
    stage: Stage
    page_url: str = Field(max_length=2000)
    adapter_version: Identifier
    platform_revision: str | None = Field(default=None, max_length=200)
    complete: bool
    page_supported: bool
    declared_sku_count: int | None = Field(default=None, ge=0, le=1000)
    skus: list[Sku] = Field(max_length=1000)

    @model_validator(mode="after")
    def page_origin(self):
        u = urlsplit(self.page_url)
        expected = "weisas-admin.baozun.com" if self.channel == Channel.MINI else "store.weixin.qq.com"
        if u.scheme != "https" or u.hostname != expected or u.username or u.password or u.port not in (None, 443):
            raise ValueError("页面来源与渠道不一致")
        if u.query:
            raise ValueError("审计页面地址不能携带查询参数或认证信息")
        # SPA fragments may contain sensitive query parameters too; keep a path only.
        if "?" in u.fragment or "=" in u.fragment:
            raise ValueError("页面片段只能保留路径")
        return self


class PreflightRequest(Model):
    request_id: Identifier
    device_id: Identifier
    binding_id: Identifier
    standard_id: Identifier
    action: Action
    control_level: ControlLevel = ControlLevel.READ_ONLY
    snapshot: Snapshot


class Finding(Model):
    code: str
    sku_id: str | None = None
    reason: str
    expected_minor: int | None = None
    actual_minor: int | None = None
    difference_minor: int | None = None


class Verification(Model):
    status: Result
    expected_count: int
    captured_count: int
    matched_count: int
    findings: list[Finding]



