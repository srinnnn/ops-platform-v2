from __future__ import annotations

from decimal import Decimal


def safe_ratio(numerator: Decimal | int, denominator: Decimal | int) -> Decimal | None:
    denominator_value = Decimal(str(denominator))
    if denominator_value == 0:
        return None
    return Decimal(str(numerator)) / denominator_value


def member_aov(member_gmv: Decimal, member_buyers: int) -> Decimal | None:
    return safe_ratio(member_gmv, member_buyers)


def member_buyer_share(member_buyers: int, payment_buyers: int) -> Decimal | None:
    """Confirmed R-column denominator: all shop payment buyers on the same day."""
    if member_buyers < 0 or payment_buyers < 0:
        raise ValueError("会员及全店支付买家数不能为负数")
    return safe_ratio(member_buyers, payment_buyers)
