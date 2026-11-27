import pytest
from pydantic import ValidationError

from rituals_audit.engine import verify
from rituals_audit.models import Action, ProductBinding, Result, Snapshot, StandardRow, yuan_to_minor


def example():
    rows = [StandardRow(code="001122", name="测试商品", specification="单件", price_minor=28000,
                        channels=["mini_program", "wechat_shop"], source_regions=[{
                            "document_sha256": "a" * 64, "page": 1, "bbox": [0, 0, 0.5, 0.5],
                            "text": "001122 280元", "method": "text"}])]
    binding = ProductBinding(batch_id="batch", standard_id="std", channel="mini_program", shop_id="shop",
                             product_id="product", expected_codes=["001122"])
    snapshot = Snapshot(channel="mini_program", shop_id="shop", product_id="product", stage="live",
                        page_url="https://weisas-admin.baozun.com/newframe/#/commodity/price", adapter_version="test-1",
                        complete=True, page_supported=True, declared_sku_count=1,
                        skus=[{"sku_id": "sku", "sku_code": "001122", "specification": "单件", "price_minor": 28000}])
    return rows, binding, snapshot


def test_correct_price_and_leading_zero_identity():
    rows, binding, snapshot = example()
    assert verify(rows, binding, snapshot, Action.INSPECT).status == Result.PASS
    snapshot.skus[0].sku_code = "1122"
    result = verify(rows, binding, snapshot, Action.INSPECT)
    assert result.status == Result.INCOMPLETE
    assert {f.reason for f in result.findings} >= {"MISSING_EXPECTED_SKU", "UNEXPECTED_SKU"}


def test_tenfold_price_error_reports_exact_difference():
    rows, binding, snapshot = example()
    snapshot.skus[0].price_minor = 2800
    result = verify(rows, binding, snapshot, Action.INSPECT)
    assert result.status == Result.FAIL
    assert result.findings[0].difference_minor == -25200


@pytest.mark.parametrize("mutation,reason", [
    (lambda s: setattr(s, "complete", False), "COLLECTION_INCOMPLETE_OR_UNSUPPORTED"),
    (lambda s: setattr(s, "page_supported", False), "COLLECTION_INCOMPLETE_OR_UNSUPPORTED"),
    (lambda s: setattr(s, "declared_sku_count", None), "SKU_COUNT_UNVERIFIED"),
    (lambda s: setattr(s, "declared_sku_count", 2), "SKU_COUNT_UNVERIFIED"),
    (lambda s: setattr(s, "stage", "form"), "PUBLISHED_PRODUCT_REQUIRED"),
    (lambda s: setattr(s, "shop_id", "other-shop"), "TARGET_MISMATCH"),
    (lambda s: setattr(s.skus[0], "price_minor", None), "MISSING_PRICE"),
])
def test_partial_collection_or_wrong_context_never_passes(mutation, reason):
    rows, binding, snapshot = example()
    mutation(snapshot)
    result = verify(rows, binding, snapshot, Action.INSPECT)
    assert result.status == Result.INCOMPLETE
    assert reason in {f.reason for f in result.findings}


def test_missing_entire_sku_not_hidden_by_remaining_correct_price():
    rows, binding, snapshot = example()
    binding.expected_codes.append("002233")
    result = verify(rows, binding, snapshot, Action.INSPECT)
    assert result.status == Result.INCOMPLETE
    assert result.expected_count == 2 and result.matched_count == 1


def test_duplicate_sku_is_not_complete_coverage():
    rows, binding, snapshot = example()
    snapshot.skus.append(snapshot.skus[0].model_copy())
    snapshot.declared_sku_count = 2
    assert verify(rows, binding, snapshot, Action.INSPECT).status == Result.INCOMPLETE


@pytest.mark.parametrize("value,expected", [("280", 28000), ("19.90", 1990), ("0", 0), ("0.01", 1)])
def test_decimal_amount(value, expected):
    assert yuan_to_minor(value) == expected


@pytest.mark.parametrize("value", ["1.005", "1e2", "NaN", "-1", "1,280", "01", "￥280", "280/290", 19.9, True])
def test_ambiguous_amount_not_rounded_or_guessed(value):
    with pytest.raises(ValueError):
        yuan_to_minor(value)


def test_snapshot_rejects_credentials_and_spoofed_host():
    _, _, snapshot = example()
    for url in ["https://weisas-admin.baozun.com.evil.test/", "http://weisas-admin.baozun.com/",
                "https://weisas-admin.baozun.com/?token=secret", "https://weisas-admin.baozun.com/#/price?token=secret"]:
        with pytest.raises(ValidationError):
            Snapshot(**{**snapshot.model_dump(), "page_url": url})


def test_price_does_not_accept_float_bool_or_negative():
    _, _, snapshot = example()
    for value in [280.0, True, -1]:
        with pytest.raises(ValidationError):
            snapshot.skus[0].price_minor = value
