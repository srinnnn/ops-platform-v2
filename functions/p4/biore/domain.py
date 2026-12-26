"""Confirmed workbook mapping and read-only collector contract."""
from decimal import Decimal
import re
from typing import Annotated, Literal

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, model_validator

BIORE_BRAND_ID = "f394db42f21dc0b14546113c6bad3224"
APPLICATION_ID = "p4-biore-review"
EXECUTION_CONTRACT = "biore-review-v2"
SCOPE = (BIORE_BRAND_ID, APPLICATION_ID)
SELLER_SHOP = "碧柔官方旗舰店"
OMS_SHOP = "碧柔天猫官方旗舰店（新）"
OMS_CODE = "BIORE0S04"
STANDARD_LIMIT = 20 * 1024**2
ROW_LIMIT = 2000
LABELS = {
    "calculation": "优惠独立验算", "coupon": "优惠券配置", "stock": "券量预警",
    "fixed_gift": "商品固定赠品", "order_gift": "订单条件加赠", "price": "当前普惠券后价",
}


def money(value):
    text = str(value).strip()
    if not re.fullmatch(r"[0-9]{1,16}(?:\.[0-9]{1,12})?", text):
        return None
    return Decimal(text)


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)


Column = Annotated[int, Field(ge=1, le=16384)]
Row = Annotated[int, Field(ge=1, le=1048576)]


class Mapping(Input):
    sheet: str = Field(min_length=1)
    header_row: Row
    start_row: Row
    end_row: Row
    item_id_column: Column
    price_column: Column | None = None
    final_price_column: Column | None = None
    official_discount_column: Column | None = None
    item_discount_column: Column | None = None
    coupon_column: Column | None = None
    fixed_gift_column: Column | None = None
    sku_column: Column | None = None
    no_coupon: bool = False
    no_fixed_gift: bool = False
    no_sku: bool = False
    order_gift_sheet: str | None = Field(default=None, min_length=1)
    no_order_gift: bool = False

    @model_validator(mode="after")
    def check(self):
        if not self.header_row < self.start_row <= self.end_row or self.end_row - self.start_row >= ROW_LIMIT:
            raise ValueError("请确认表头及商品范围，商品不能超过 2000 行")
        if not (self.price_column or self.final_price_column):
            raise ValueError("请选择活动价或到手价列")
        for field in ("coupon", "fixed_gift", "sku"):
            if bool(getattr(self, field + "_column")) == getattr(self, "no_" + field):
                raise ValueError("请为优惠券、固定赠品、SKU 分别选列或明确声明没有")
        if self.order_gift_sheet and self.no_order_gift:
            raise ValueError("已选择加赠规则表，请取消无加赠声明")
        if len(set(self.columns.values())) != len(self.columns):
            raise ValueError("请为不同字段选择不同列")
        return self

    @property
    def columns(self):
        return {k.removesuffix("_column"): v for k, v in self.model_dump(exclude_none=True).items()
                if k.endswith("_column")}


class CollectionState(Input):
    phase: Literal["COLLECTING", "FAILED", "CANCELLED"]
    reason: Literal["WRONG_SHOP", "LOGIN_REQUIRED", "CAPTURE_INCOMPLETE"] | None = None

    @model_validator(mode="after")
    def terminal_evidence(self):
        if (self.phase == "FAILED") != (self.reason is not None):
            raise ValueError("只有明确采集失败才可提交失败原因，结果不明请保留原单")
        return self


class Acknowledgement(Input):
    result_id: str | None = Field(default=None, min_length=1)
    confirm_all: bool = False

    @model_validator(mode="after")
    def target(self):
        if bool(self.result_id) == self.confirm_all:
            raise ValueError("请指定一项，或二次确认全部悉知")
        return self


Amount = str | int | float
Count = Annotated[int, Field(ge=0)]


class Coupon(Input):
    coupon_id: str = Field(min_length=1)
    amount: Amount | None = None
    threshold: Amount | None = None
    remaining: Count | None = None
    total: Count | None = None
    claimed: Count | None = None
    ended: bool | None = None


class Gift(Input):
    name: str = Field(min_length=1)
    quantity: Annotated[int, Field(gt=0)] | None = None


class Product(Input):
    item_id: str = Field(pattern=r"^[0-9]+$")
    sku_id: str | None = None


class SellerProduct(Product):
    coupons: list[Coupon] | None = None
    gifts: list[Gift] | None = None
    common_coupon_price: Amount | None = None


class OrderRule(Input):
    activity_code: str = Field(min_length=1)
    gifts: list[Gift] | None = None
    active: bool | None = None
    threshold: Amount | None = None
    presale: bool | None = None
    audience: str | None = None
    memo: str | None = None
    sku_id: str | None = None


class OmsProduct(Product):
    rules: list[OrderRule] | None = None


class SellerCapture(Input):
    complete: bool
    shop_name: str
    items: list[SellerProduct]


class OmsCapture(Input):
    complete: bool
    shop_name: str
    shop_code: str
    items: list[OmsProduct]


class Capture(Input):
    captured_at: AwareDatetime = Field(strict=False)
    qianniu: SellerCapture
    oms: OmsCapture
