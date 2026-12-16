"""Recompute AF/HCO overlap facts without inferring promotion stacking rules."""
from datetime import datetime
from typing import Annotated, Self

from pydantic import BaseModel, Field, TypeAdapter, model_validator

Timestamp = Annotated[str, Field(pattern=r'^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$')]
ProductCode = Annotated[str, Field(pattern=r'^[^#\s\p{Cc}][^\s\p{Cc}]*$', max_length=128)]
ProductCodes = Annotated[list[ProductCode], Field(min_length=1, max_length=100000)]
_product_codes = TypeAdapter(ProductCodes)


class Promotion(BaseModel, strict=True, extra='forbid'):
    id: str = Field(pattern=r'^P[0-9]+$', max_length=80)
    start: Timestamp
    end: Timestamp
    label: str
    sharable: bool
    shareType: str
    kind: int
    all_products: bool
    codes: ProductCodes | None = None

    @model_validator(mode='after')
    def check_details(self) -> Self:
        if datetime.fromisoformat(self.start) > datetime.fromisoformat(self.end):
            raise ValueError('活动结束时间早于开始时间。')
        if not self.shareType.strip():
            raise ValueError('缺少活动叠加类型。')
        if 'codes' in self.model_fields_set:
            if self.codes is None or self.all_products:
                raise ValueError('商品范围与活动商品清单不符。')
            if len(set(self.codes)) != len(self.codes):
                raise ValueError('活动商品清单包含重复编码。')
        return self


class ReviewEvidence(BaseModel, strict=True, extra='forbid'):
    target: Promotion
    peers: list[Promotion]
    list_total: int = Field(ge=1)
    elapsed_ms: int = Field(ge=0)

    @model_validator(mode='after')
    def check_scope(self) -> Self:
        if self.target.codes is not None:
            raise ValueError('目标活动须使用本次采集的商品清单。')
        if self.list_total < len(self.peers) + 1:
            raise ValueError('活动数量与复查范围不符。')
        seen = {self.target.id}
        for peer in self.peers:
            if peer.id in seen:
                raise ValueError('存在重复的活动编号。')
            seen.add(peer.id)
            if not peer.all_products and peer.codes is None:
                raise ValueError('缺少指定商品活动的商品清单。')
        return self


def evaluate_evidence(evidence: ReviewEvidence, activity_id: str, codes: list[str]) -> dict:
    target = evidence.target
    if target.id != activity_id:
        raise ValueError('复查证据与目标活动不一致。')
    products = set(_product_codes.validate_python(codes, strict=True))
    if len(products) != len(codes):
        raise ValueError('目标活动包含重复商品。')

    overlaps = []
    for peer in evidence.peers:
        # Both intervals are inclusive Pioneer wall times in the same shop.
        if peer.end < target.start or peer.start > target.end:
            continue
        shared_count = len(products) if peer.all_products else len(products.intersection(peer.codes))
        overlaps.append({
            **peer.model_dump(exclude={'codes'}),
            'same_label': bool(target.label.strip()) and target.label.strip() == peer.label.strip(),
            'shared_count': shared_count,
            'rule_status': 'REVIEW_REQUIRED',
        })
    return {
        'activity': target.model_dump(exclude={'codes'}),
        'list_total': evidence.list_total,
        'elapsed_ms': evidence.elapsed_ms,
        'overlaps': overlaps,
        'label_validity': 'UNCONFIRMED',
    }
