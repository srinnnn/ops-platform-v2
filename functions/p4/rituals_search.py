"""Browser-only evidence for Rituals WeChat merchant-code searches."""
from typing import Annotated, Literal

from pydantic import BaseModel, Field

from .rituals_routes import Evidence, SourceIndex
from .rituals_sources import Mini, Wechat, check, flatten


class SearchPage(BaseModel, extra="forbid"):
    page: int = Field(ge=1, le=100)
    total: int = Field(ge=0, le=2000)
    ids: list[Annotated[str, Field(pattern=r"^[0-9]{1,64}$")]] = Field(max_length=20)


class SearchBatch(BaseModel, extra="forbid"):
    codes: list[str] = Field(min_length=1, max_length=2)
    before: list[SearchPage] = Field(min_length=1, max_length=100)
    after: list[SearchPage] = Field(min_length=1, max_length=100)


class SearchWechat(Wechat):
    identity_source: Literal["account-shop-id-v1"]
    search_batches: list[SearchBatch] = Field(min_length=1, max_length=500)


BrowserCaptures = Annotated[list[Mini | SearchWechat], Field(min_length=2, max_length=2)]


class BrowserIndex(SourceIndex):
    captures: BrowserCaptures


class BrowserEvidence(Evidence):
    captures: BrowserCaptures


def validate_search(captures, codes, shop_id):
    """Verify the shop against the frozen task, then reconcile search hits with SKU details."""
    check({cap.channel for cap in captures} == {"mini_program", "wechat_shop"})
    shop = next(cap for cap in captures if cap.channel == "wechat_shop")
    before, = shop.shop_before
    after, = shop.shop_after
    check(before.id == after.id == shop_id and before.name == after.name and before.name.strip())
    groups = [codes[i:i + 2] for i in range(0, len(codes), 2)]
    check(shop.requested_codes == codes and [batch.codes for batch in shop.search_batches] == groups)

    hits = {}
    for group, batch in enumerate(shop.search_batches):
        check(batch.before == batch.after)
        total = batch.before[0].total
        check(len(batch.before) == max(1, (total + 19) // 20))
        for i, page in enumerate(batch.before):
            check(page.page == i + 1 and page.total == total and len(page.ids) == min(20, total - i * 20))
            for pid in page.ids:
                seen = hits.setdefault(pid, set())
                check(group not in seen)
                seen.add(group)

    # A product may span groups. Its first occurrence fixes its position in both passes.
    ids = list(hits)
    check(shop.before == shop.after)
    check([str(product.id) for product in flatten(shop.before, 20)] == ids)
    check([str(detail.requested_id) for detail in shop.details] == ids)
    by_code = {code: i for i, group in enumerate(groups) for code in group}
    for detail in shop.details:
        exact = {row.sku_code.strip() for row in detail.rows}
        check(hits[str(detail.requested_id)] == {by_code[code] for code in exact if code in by_code})
