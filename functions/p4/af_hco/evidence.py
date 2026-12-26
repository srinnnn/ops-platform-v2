"""Recompute AF/HCO overlap facts without inferring promotion stacking rules."""
from datetime import datetime
import re
from typing import Annotated, Literal, Self

from pydantic import BaseModel, Field, TypeAdapter, model_validator

Timestamp = Annotated[str, Field(pattern=r'^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$')]
ProductCode = Annotated[str, Field(pattern=r'^[^#\s\p{Cc}][^\s\p{Cc}]*$', max_length=128)]
ProductCodes = Annotated[list[ProductCode], Field(min_length=1, max_length=100000)]
_product_codes = TypeAdapter(ProductCodes)


SCHEDULED = 'SCHEDULED_CLOSE_CONFIRMED'
UNKNOWN = 'UNCONFIRMED'


def valid_time(value):
    if not value or not re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}', value):
        return False
    try:
        datetime.fromisoformat(value)
        return True
    except ValueError:
        return False


class ActivityWindow(BaseModel, strict=True, extra='forbid'):
    id: str = Field(pattern=r'^P[0-9]+$', max_length=80)
    start: Timestamp
    end: Timestamp
    original_end: str | None = None
    timing_end: str | None = None
    cus_service_id: str | None = None
    deadline_status: Literal['ORIGINAL', 'SCHEDULED_CLOSE_CONFIRMED', 'UNCONFIRMED'] | None = None

    @property
    def effective_end(self) -> str:
        if self.deadline_status == SCHEDULED:
            return self.timing_end
        return self.end

    @model_validator(mode='after')
    def check_dates(self) -> Self:
        if datetime.fromisoformat(self.start) > datetime.fromisoformat(self.end):
            if self.deadline_status not in (SCHEDULED, UNKNOWN) and self.timing_end is None:
                raise ValueError('活动结束时间早于开始时间。')
            self.deadline_status = UNKNOWN
        if self.deadline_status == SCHEDULED:
            confirmed = (
                self.cus_service_id == self.id and valid_time(self.timing_end)
                and valid_time(self.original_end) and self.start <= self.timing_end <= self.original_end
                and self.end in (self.timing_end, self.original_end)
            )
        else:
            confirmed = (self.cus_service_id in (None, self.id) and self.timing_end is None
                         and self.original_end in (None, self.end))
        if not confirmed:
            self.deadline_status = UNKNOWN
        return self

    def agrees(self, other: 'ActivityWindow') -> bool:
        if (self.id, self.start) != (other.id, other.start) or UNKNOWN in (self.deadline_status, other.deadline_status):
            return False
        if SCHEDULED in (self.deadline_status, other.deadline_status):
            return (self.deadline_status == other.deadline_status and self.timing_end == other.timing_end
                    and self.original_end == other.original_end)
        return self.end == other.end

    def intersects(self, other: 'ActivityWindow') -> bool:
        # Pioneer supplies inclusive wall times to the second in Beijing time.
        return self.start <= other.effective_end and self.effective_end >= other.start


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
        # Status exclusions are independent of a possibly disputed deadline.
        return (self.status == 4 or self.final_status == 10
                or checked_at is not None and self.final_status in (0, 1, 3, 4, 9, 21))

    def phase(self, checked_at: str) -> str | None:
        if self.excluded(checked_at) or self.effective_end < checked_at:
            return None
        if self.final_status == 20 and self.status in (1, 20):
            return '审核中'
        if self.status == 2 and self.final_status == 2 and checked_at < self.start:
            return '待生效'
        if self.status == 2 and self.final_status == 6 and self.start <= checked_at:
            return '生效中'
        return None


class ReviewEvidence(BaseModel, strict=True, extra='forbid'):
    target: Promotion
    peers: list[Promotion]
    list_total: int = Field(ge=1)
    elapsed_ms: int = Field(ge=0)
    scan: list[ScanRow] | None = None
    checked_at: Timestamp | None = None

    @model_validator(mode='after')
    def check_scope(self) -> Self:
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
        if self.scan is None and self.checked_at is None:
            # Legacy captures did not include the list. They cannot certify a new deadline.
            self.target = reconcile(self.target, None)
            self.peers = [reconcile(peer, None) for peer in self.peers]
            return self
        if not self.scan or len(self.scan) != self.list_total:
            raise ValueError('活动列表不完整。')
        rows = {row.id: row for row in self.scan}
        if len(rows) != self.list_total or len({row.shop for row in self.scan}) != 1:
            raise ValueError('活动列表包含重复编号或其他店铺。')
        selected = rows.get(self.target.id)
        if not selected or selected.shipping or selected.kind != self.target.kind:
            raise ValueError('目标活动与列表不一致或不在复查范围内。')
        for peer in self.peers:
            if peer.id not in rows or rows[peer.id].kind != peer.kind:
                raise ValueError('同期活动与列表不一致。')
        self.target = reconcile(self.target, selected)
        self.peers = [reconcile(peer, rows[peer.id]) for peer in self.peers]
        return self


def reconcile(detail: Promotion, row: ScanRow | None) -> Promotion:
    if (row is None and detail.deadline_status == SCHEDULED) or (row and not detail.agrees(row)):
        return detail.model_copy(update={'deadline_status': UNKNOWN})
    return detail


def evaluate_evidence(evidence: ReviewEvidence, activity_id: str, codes: list[str]) -> dict:
    target = evidence.target
    if target.id != activity_id or (target.codes is not None and target.codes != codes):
        raise ValueError('复查证据与目标活动不一致。')
    positions = {code: i for i, code in enumerate(_product_codes.validate_python(codes, strict=True))}
    if len(positions) != len(codes):
        raise ValueError('目标活动包含重复商品。')

    rows = {row.id: row for row in evidence.scan or ()}
    peers = {peer.id: peer for peer in evidence.peers}
    checked = evidence.checked_at

    def describe(activity: Promotion) -> dict:
        detail = activity.model_dump(exclude={'codes'}, exclude_none=True)
        detail['end'] = activity.effective_end
        if checked:
            row = rows[activity.id]
            detail['sub_type'] = row.sub_type
            phase = row.phase(checked)
            if phase and activity.deadline_status != UNKNOWN:
                detail['phase'] = phase
        return detail

    uncertain = [target.id] if target.deadline_status == UNKNOWN else []
    expired = bool(checked and not uncertain and target.effective_end < checked)
    pending = []
    overlaps = []
    matches = []
    for pid, window in (rows or peers).items():
        if pid == target.id:
            continue
        row = rows.get(pid)
        peer = peers.get(pid)
        if row and (row.shipping or row.excluded(checked)):
            continue
        # Check disputed times before filtering on the possibly shortened end.
        if window.deadline_status == UNKNOWN or (peer and peer.deadline_status == UNKNOWN):
            uncertain.append(pid)
            continue
        if expired or (checked and window.effective_end < checked):
            continue
        if (peer is None and window.deadline_status == SCHEDULED
                and window.start <= target.effective_end and window.original_end >= target.start):
            uncertain.append(pid)
            continue
        if target.deadline_status == UNKNOWN:
            pending.append(pid)
            continue
        if not window.intersects(target):
            continue
        if row and not checked and (row.sub_type != rows[target.id].sub_type or row.kind not in (None, target.kind)):
            continue
        if (peer is None or (not peer.all_products and peer.codes is None)
                or (row and checked and not row.phase(checked))
                or (row and not checked and (row.status != 2 or row.final_status not in (2, 6)))):
            pending.append(pid)
            continue
        shared = codes if peer.all_products else sorted(
            (code for code in peer.codes if code in positions), key=positions.__getitem__)
        overlaps.append({
            **describe(peer),
            'same_label': bool(target.label.strip()) and target.label.strip() == peer.label.strip(),
            'shared_count': len(shared),
            'rule_status': 'REVIEW_REQUIRED',
        })
        if shared:
            matches.append(dict(id=pid, start=max(target.start, peer.start),
                                end=min(target.effective_end, peer.effective_end), codes=shared))
    result = {
        'activity': describe(target),
        'list_total': evidence.list_total,
        'elapsed_ms': evidence.elapsed_ms,
        'overlaps': overlaps,
        'label_validity': UNKNOWN,
        'target_expired': expired,
        'deadline_review_status': UNKNOWN if uncertain else 'CONFIRMED',
        'duplicate_check': dict(pending_ids=uncertain + pending, unconfirmed_deadline_ids=uncertain,
                                matches=matches),
    }
    if checked:
        result.update(checked_at=checked, item_activity=rows[target.id].sub_type == 'ITEM_ACTIVITY')
    return result
