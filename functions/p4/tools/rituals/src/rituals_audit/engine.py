from collections import Counter

from .models import Action, Finding, ProductBinding, Result, Snapshot, Stage, StandardRow, Verification


def verify(rows: list[StandardRow], binding: ProductBinding, snapshot: Snapshot, action: Action) -> Verification:
    findings: list[Finding] = []
    expected = set(binding.expected_codes)
    standards = {row.code: row for row in rows}
    incomplete = False

    def missing(reason: str, code: str = ""):
        nonlocal incomplete
        incomplete = True
        findings.append(Finding(code=code, reason=reason))

    if (binding.channel, binding.shop_id, binding.product_id) != (snapshot.channel, snapshot.shop_id, snapshot.product_id):
        missing("TARGET_MISMATCH")
    if not snapshot.complete or not snapshot.page_supported:
        missing("COLLECTION_INCOMPLETE_OR_UNSUPPORTED")
    if not snapshot.skus:
        missing("NO_SKUS")
    if snapshot.declared_sku_count is None or snapshot.declared_sku_count != len(snapshot.skus):
        missing("SKU_COUNT_UNVERIFIED")
    if action != Action.INSPECT:
        missing("POST_LISTING_INSPECTION_ONLY")
    if snapshot.stage != Stage.LIVE:
        missing("PUBLISHED_PRODUCT_REQUIRED")
    ids = Counter(s.sku_id for s in snapshot.skus)
    codes = Counter(s.sku_code for s in snapshot.skus)
    for sku_id, count in ids.items():
        if count > 1:
            missing("DUPLICATE_SKU_ID", sku_id)
    for code, count in codes.items():
        if count > 1:
            missing("DUPLICATE_SKU_CODE", code)
    captured = set(codes)
    for code in sorted(expected - captured):
        missing("MISSING_EXPECTED_SKU", code)
    for code in sorted(captured - expected):
        missing("UNEXPECTED_SKU", code)
    for code in sorted(expected):
        row = standards.get(code)
        if row is None or binding.channel not in row.channels:
            missing("STANDARD_NOT_APPLICABLE", code)

    matched = 0
    for sku in snapshot.skus:
        row = standards.get(sku.sku_code)
        if sku.sku_code not in expected or row is None or snapshot.channel not in row.channels:
            continue
        if sku.price_minor is None:
            missing("MISSING_PRICE", sku.sku_code)
            continue
        if sku.price_minor != row.price_minor:
            findings.append(Finding(code=sku.sku_code, sku_id=sku.sku_id, reason="PRICE_MISMATCH",
                                    expected_minor=row.price_minor, actual_minor=sku.price_minor,
                                    difference_minor=sku.price_minor - row.price_minor))
        else:
            matched += 1
    status = Result.INCOMPLETE if incomplete else (Result.FAIL if findings else Result.PASS)
    return Verification(status=status, expected_count=len(expected), captured_count=len(snapshot.skus),
                        matched_count=matched, findings=findings)
