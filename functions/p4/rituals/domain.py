"""Wire contracts for the confirmed standard and the two collection channels."""

from enum import StrEnum
import math
import re
from typing import Annotated, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, field_validator, model_validator


RITUALS_BRAND_ID = "6fda585d42e1e842fcdc26a34888c3be"
APPLICATION_ID = "rituals-price-audit"
SHOP_ID = "sit-rituals-review"
EXECUTION_CONTRACT = "rituals-price-audit-v2"
MAX_PDF_FILES = 10
MAX_PDF_FILE_BYTES = 20 * 1024 * 1024
MAX_TOTAL_PDF_BYTES = 25 * 1024 * 1024
MAX_PDF_PAGES = 200


class Channel(StrEnum):
    MINI = "mini_program"
    WECHAT = "wechat_shop"


def valid_capture_time(captured_at: float, now: float) -> bool:
    return math.isfinite(captured_at) and -30 <= now - captured_at <= 600


def validate_channel_shops(shops: object) -> dict[str, str]:
    patterns = {"mini_program": r"[0-9]{1,64}", "wechat_shop": r"wx[a-f0-9]{16}"}
    if not isinstance(shops, dict) or shops.keys() != patterns.keys() or not all(
        isinstance(shops[key], str) and re.fullmatch(pattern, shops[key])
        for key, pattern in patterns.items()
    ):
        raise ValueError("INVALID_CHANNEL_SHOPS")
    return dict(shops)


def yuan_to_minor(value: str) -> int:
    if not isinstance(value, str) or not re.fullmatch(r"(?:0|[1-9][0-9]{0,10})(?:\.[0-9]{1,2})?", value.strip()):
        raise ValueError("INVALID_PRICE")
    whole, _, fraction = value.strip().partition(".")
    minor = int(whole) * 100 + int(fraction.ljust(2, "0"))
    if minor > 10**12:
        raise ValueError("INVALID_PRICE")
    return minor


def parse_page_range(raw: str, page_count: int) -> list[int]:
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError("PAGE_SELECTION_REQUIRED")
    pages = set()
    for part in re.split(r"[,，;；]", raw):
        match = re.fullmatch(r"\s*([0-9]{1,4})(?:\s*[-–—]\s*([0-9]{1,4}))?\s*", part)
        if not match:
            raise ValueError("INVALID_PAGE_RANGE")
        first = int(match[1])
        last = int(match[2] or first)
        if not 1 <= first <= last <= page_count:
            raise ValueError("PAGE_OUT_OF_RANGE")
        pages.update(range(first, last + 1))
    return sorted(pages)


class Model(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


Digest = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]
Code = Annotated[str, Field(pattern=r"^[0-9]{6,12}$")]
PageNumber = Annotated[int, Field(strict=True, ge=1, le=MAX_PDF_PAGES)]
Coordinate = Annotated[float, Field(strict=True, ge=0, le=1)]
NonBlank = Annotated[str, Field(pattern=r"\S")]
MinorAmount = Annotated[int, Field(strict=True, ge=0, le=10**12)]


class Region(Model):
    document_sha256: Digest
    page: PageNumber
    bbox: tuple[Coordinate, Coordinate, Coordinate, Coordinate]
    text: str
    method: Literal["text", "table", "manual"]

    @field_validator("bbox")
    @classmethod
    def check_box(cls, box):
        if box[0] >= box[2] or box[1] >= box[3]:
            raise ValueError("INVALID_SOURCE_REGION")
        return box


class StandardRow(Model):
    code: Code
    name: NonBlank
    specification: NonBlank
    price_minor: MinorAmount
    currency: Literal["CNY"]
    price_field: Literal["base_sale_price"]
    channels: list[Channel] = Field(min_length=1, max_length=2)
    source_regions: list[Region] = Field(min_length=1)
    confirmation_note: str = ""

    @field_validator("channels")
    @classmethod
    def unique_channels(cls, channels):
        if len(set(channels)) != len(channels):
            raise ValueError("DUPLICATE_CHANNEL")
        return channels


class ConfirmReviewPayload(Model):
    batch_id: str = Field(min_length=1, max_length=160, pattern=r"^[^\s\x00-\x1f]+$")
    documents: list[Digest] = Field(min_length=1, max_length=MAX_PDF_FILES)
    selected_pages: dict[Digest, list[PageNumber]]
    scope_attested: dict[Digest, StrictBool]
    page_reviews: dict[Digest, list[PageNumber]]
    page_notes: dict[Digest, dict[str, str]]
    rows: list[StandardRow]
    excluded_codes: dict[Code, str]

    @model_validator(mode="after")
    def check_confirmation(self) -> Self:
        documents = set(self.documents)
        if (self.selected_pages.keys() != documents or self.page_reviews.keys() != documents
                or self.scope_attested.keys() != documents or not self.page_notes.keys() <= documents):
            raise ValueError("DOCUMENT_SCOPE_MISMATCH")
        for sha, pages in self.selected_pages.items():
            if not pages or not self.scope_attested[sha] or not set(pages) <= set(self.page_reviews[sha]):
                raise ValueError("PAGE_REVIEW_REQUIRED")
        codes = {row.code for row in self.rows}
        if (not codes or len(codes) != len(self.rows) or codes.intersection(self.excluded_codes)
                or any(not reason.strip() for reason in self.excluded_codes.values())):
            raise ValueError("CANDIDATE_COVERAGE_NOT_CONFIRMED")
        for row in self.rows:
            for region in row.source_regions:
                if region.page not in self.selected_pages.get(region.document_sha256, ()):
                    raise ValueError("INVALID_SOURCE_REGION")
        return self


# Merchant identifiers may be delivered as JSON integers or as decimal strings.
MerchantId = Annotated[str, Field(pattern=r"^[0-9]{1,64}$")] | Annotated[int, Field(strict=True, ge=0)]
Count = Annotated[int, Field(strict=True, ge=0)]
Timestamp = Count | Annotated[float, Field(strict=True, ge=0)]


class MiniShop(Model):
    id: MerchantId
    name: NonBlank
    status: StrictInt | None = None


class MiniProduct(Model):
    id: MerchantId
    code: str
    status: StrictInt | None = None
    sku_ids: list[MerchantId]
    name: str = ""


class MiniPrice(Model):
    item_id: MerchantId
    item_code: str = ""
    sku_id: MerchantId
    sku_code: str = ""
    sku_status: StrictInt | None = None
    name: str | None = ""
    store_sale_price: str | None = None


class Page[T](Model):
    page: StrictInt
    total: Count
    rows: list[T]


class MiniPage[T](Page[T]):
    pages: Count


class MiniQuery(Model):
    code: Code
    pages: list[MiniPage[MiniPrice]]


class MiniChannelCapture(Model):
    channel: Literal["mini_program"]
    captured_at: Timestamp
    requested_codes: list[Code]
    shop_before: MiniShop
    shop_after: MiniShop
    before: list[MiniPage[MiniProduct]]
    after: list[MiniPage[MiniProduct]]
    queries: list[MiniQuery]
    queries_after: list[MiniQuery] | None = None


class WechatShop(Model):
    id: str = Field(pattern=r"^wx[a-f0-9]{16}$")
    name: NonBlank


class SearchPage(Model):
    page: StrictInt
    total: Count
    ids: list[MerchantId]


class SearchBatch(Model):
    codes: list[Code] = Field(min_length=1, max_length=2)
    before: list[SearchPage]
    after: list[SearchPage]


class Quote(Model):
    sku_id: MerchantId
    snapshot: str | None = None
    list_price: MinorAmount | None = None


class WechatProduct(Model):
    id: MerchantId
    name: str = ""
    status: StrictInt | None = None
    sku_ids: list[MerchantId]
    quotes: list[Quote]


class WechatSku(Model):
    product_id: MerchantId
    sku_id: MerchantId
    snapshot: str | None = None
    sku_code: str = ""
    status: StrictInt | None = None
    detail_price: MinorAmount | None = None


class WechatDetail(Model):
    requested_id: MerchantId
    rows: list[WechatSku]


class WechatChannelCapture(Model):
    channel: Literal["wechat_shop"]
    identity_source: Literal["account-shop-id-v1"]
    captured_at: Timestamp
    requested_codes: list[Code]
    shop_before: list[WechatShop] = Field(min_length=1, max_length=1)
    shop_after: list[WechatShop] = Field(min_length=1, max_length=1)
    search_batches: list[SearchBatch]
    before: list[Page[WechatProduct]]
    after: list[Page[WechatProduct]]
    details: list[WechatDetail]


Capture = Annotated[MiniChannelCapture | WechatChannelCapture, Field(discriminator="channel")]


class CapturesSubmission(Model):
    standard_sha256: Digest
    captures: list[Capture] = Field(min_length=1, max_length=2)


# Only compact diagnostic codes cross the workspace boundary.
Diagnostic = Annotated[str, Field(pattern=r"^[A-Za-z][A-Za-z0-9_-]{0,63}$")]


class CollectionStateUpdate(Model):
    phase: Literal["COLLECTING", "PAUSED"]
    channel: Channel | None = None
    reason: Diagnostic | None = None
    stage: Diagnostic | None = None
    issue: Diagnostic | None = None
    retry_at: Timestamp | None = None
