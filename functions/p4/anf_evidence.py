"""Recompute AF/HCO overlap facts without inferring promotion stacking rules."""
from datetime import datetime
from typing import Annotated, Literal, Self

from pydantic import BaseModel, Field, TypeAdapter, model_validator

Timestamp = Annotated[str, Field(pattern=r'^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$')]
ProductCode = Annotated[str, Field(pattern=r'^[^#\s\p{Cc}][^\s\p{Cc}]*$', max_length=128)]
ProductCodes = Annotated[list[ProductCode], Field(min_length=1, max_length=100000)]
_product_codes = TypeAdapter(ProductCodes)


class ActivityWindow(BaseModel, strict=True, extra='forbid'):
    id: str = Field(pattern=r'^P[0-9]+$', max_length=80)
    start: Timestamp
    end: Timestamp

    @model_validator(mode='after')
    def check_dates(self) -> Self:
        if datetime.fromisoformat(self.start) > datetime.fromisoformat(self.end):
            raise ValueError('活动结束时间早于开始时间。')
        return self

    def intersects(self, other: 'ActivityWindow') -> bool:
        # Pioneer supplies inclusive wall times to the second in Beijing time.
        return self.start <= other.end and self.end >= other.start


class Promotion(ActivityWindow):
    label: str
    sharable: bool
    shareType: str
    kind: int = Field(ge=0)
    all_products: bool
    codes: ProductCodes | None = None
    offer: str | None = Field(default=None, pattern=r'^[^\p{Cc}]+$', max_length=160)

    @model_validator(mode='after')
    def check_details(self) -> Self:
        if not self.shareType.strip():
            raise ValueError('缺少活动叠加类型。')
        if 'offer' in self.model_fields_set and not (self.offer or '').strip():
            raise ValueError('无法确认优惠规则时请省略该字段。')
        if 'codes' in self.model_fields_set:
            if self.codes is None or self.all_products:
                raise ValueError('商品范围与活动商品清单不符。')
            if len(set(self.codes)) != len(self.codes):
                raise ValueError('活动商品清单包含重复编码。')
        return self


class ScanRow(ActivityWindow):
    shop: Literal['ANF0S01', 'HCO0S01']
    sub_type: Literal[
        'ITEM_ACTIVITY', 'BINDING_ACTIVITY', 'FULL_FREE_ACTIVITY', 'OPTIONALLY_ACTIVITY',
        'EXCHANGE_ACTIVITY', 'SINGLE_PRODUCT_ACTIVITY', 'CARRIAGE_ACTIVITY', 'LINEATION_ACTIVITY',
    ]
    kind: int | None = Field(ge=0)
    status: int | None
    final_status: int | None

    @property
    def shipping(self) -> bool:
        return self.sub_type == 'CARRIAGE_ACTIVITY' or (self.sub_type == 'ITEM_ACTIVITY' and self.kind in (6, 7))

    def excluded(self, checked_at: str | None) -> bool:
        if self.status == 4 or self.final_status == 10:
            return True
        # Creating, awaiting review, rejected, terminated, creation failed or terminating.
        return checked_at is not None and (self.end < checked_at or self.final_status in (0, 1, 3, 4, 9, 21))

    def phase(self, checked_at: str) -> str | None:
        if self.excluded(checked_at):
            return None
        if self.final_status == 20 and self.status in (1, 20):
            return '审核中'
        if self.status == 2 and self.final_status == 2 and checked_at < self.start:
            return '待生效'
        if self.status == 2 and self.final_status == 6 and self.start <= checked_at:
            return '生效中'
        return None

    def confirms(self, detail: Promotion, checked_at: str | None) -> bool:
        if self.kind != detail.kind or self.start != detail.start or self.end != detail.end:
            return False
        if checked_at is None:
            return self.status == 2 and self.final_status in (2, 6)
        return self.phase(checked_at) is not None

    def may_duplicate(self, target: 'ScanRow', checked_at: str | None) -> bool:
        # Only a known exclusion may remove an overlapping row from review.
        same_kind = self.sub_type == target.sub_type and self.kind in (None, target.kind)
        return (self.id != target.id and not self.shipping and self.intersects(target)
                and (checked_at is not None or same_kind) and not self.excluded(checked_at))


class ReviewEvidence(BaseModel, strict=True, extra='forbid'):
    target: Promotion
    peers: list[Promotion]
    list_total: int = Field(ge=1)
    elapsed_ms: int = Field(ge=0)
    scan: list[ScanRow] | None = None
    checked_at: Timestamp | None = None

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
            if self.scan is None and not peer.all_products and peer.codes is None:
                raise ValueError('缺少指定商品活动的商品清单。')
        return self

    @model_validator(mode='after')
    def check_scan(self) -> Self:
        if 'checked_at' in self.model_fields_set:
            if self.checked_at is None:
                raise ValueError('缺少复查时间。')
            datetime.fromisoformat(self.checked_at)
        elif self.target.offer is not None or any(peer.offer is not None for peer in self.peers):
            raise ValueError('上报优惠规则时需提供复查时间和活动列表。')
        if 'scan' not in self.model_fields_set and self.checked_at is None:
            return self
        if not self.scan or len(self.scan) != self.list_total:
            raise ValueError('活动列表不完整。')
        rows = {row.id: row for row in self.scan}
        if len(rows) != self.list_total or len({row.shop for row in self.scan}) != 1:
            raise ValueError('活动列表包含重复编号或其他店铺。')
        selected = rows.get(self.target.id)
        if not selected or selected.shipping or not selected.confirms(self.target, self.checked_at):
            raise ValueError('目标活动与列表不一致或不在复查范围内。')
        for peer in self.peers:
            row = rows.get(peer.id)
            if (not row or not row.may_duplicate(selected, self.checked_at)
                    or not row.confirms(peer, self.checked_at)):
                raise ValueError('同期活动与列表不一致或不在复查范围内。')
        return self


def evaluate_evidence(evidence: ReviewEvidence, activity_id: str, codes: list[str]) -> dict:
    target = evidence.target
    if target.id != activity_id:
        raise ValueError('复查证据与目标活动不一致。')
    positions = {code: i for i, code in enumerate(_product_codes.validate_python(codes, strict=True))}
    if len(positions) != len(codes):
        raise ValueError('目标活动包含重复商品。')

    rows = {row.id: row for row in evidence.scan or ()}

    def describe(activity: Promotion) -> dict:
        detail = activity.model_dump(exclude={'codes'}, exclude_none=True)
        if evidence.checked_at is not None:
            detail['sub_type'] = rows[activity.id].sub_type
            phase = rows[activity.id].phase(evidence.checked_at)
            if phase is not None:
                detail['phase'] = phase
        return detail

    overlaps = []
    matches = []
    for peer in evidence.peers:
        if not peer.intersects(target) or (not peer.all_products and peer.codes is None):
            continue
        shared = codes if peer.all_products else [code for code in peer.codes if code in positions]
        overlaps.append({
            **describe(peer),
            'same_label': bool(target.label.strip()) and target.label.strip() == peer.label.strip(),
            'shared_count': len(shared),
            'rule_status': 'REVIEW_REQUIRED',
        })
        if evidence.scan and shared:
            if not peer.all_products:
                shared.sort(key=positions.__getitem__)
            matches.append(dict(id=peer.id, start=max(target.start, peer.start),
                                end=min(target.end, peer.end), codes=shared))
    result = {
        'activity': describe(target),
        'list_total': evidence.list_total,
        'elapsed_ms': evidence.elapsed_ms,
        'overlaps': overlaps,
        'label_validity': 'UNCONFIRMED',
    }
    if rows:
        selected = rows[target.id]
        if evidence.checked_at is not None:
            result['checked_at'] = evidence.checked_at
            result['item_activity'] = selected.sub_type == 'ITEM_ACTIVITY'
        checked = {peer['id'] for peer in overlaps}
        pending = [row.id for row in rows.values()
                   if row.may_duplicate(selected, evidence.checked_at) and row.id not in checked]
        result['duplicate_check'] = dict(pending_ids=pending, matches=matches)
    return result
