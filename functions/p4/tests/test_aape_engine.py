"""合成原表及商品导出。这里不接触真实店铺，也不注册业务入口。"""
from hashlib import sha256
from io import BytesIO
import json
from zipfile import ZipFile

import openpyxl
import pytest

from p4.aape_engine import review_aape
from p4.bape_engine import review_bape
from p4.core_files import digest
from p4.tests.test_bape_collector_engine import book_bytes, fixture


SCOPE = {"tool": "aape", "brand": "AAPE", "application_id": "p4-aape-price-verification",
         "brand_id": "synthetic-aape", "shop_id": "900001", "store_name": "合成 AAPE 店铺",
         "contract_version": "synthetic-contract"}


def sample(sale="12.30", grain="PLU"):
    task, standard, capture, metadata = fixture(sale, grain)
    task.update({k: v for k, v in SCOPE.items() if k not in ("store_name", "contract_version")},
                operation="price_review", execution_id="synthetic-execution")
    metadata["intent"].update(brand_code="AAPE", store_id=SCOPE["shop_id"],
                              store_name=SCOPE["store_name"], operator_id="900002")
    return task, standard, capture, metadata


@pytest.mark.parametrize("grain", ["PLU", "SKU"])
@pytest.mark.parametrize("sale,outcome", [("12.30", "PASS"), ("12.31", "FAIL")])
def test_aape_recalculates_and_binds_original_evidence(grain, sale, outcome):
    task, standard, capture, metadata = sample(sale, grain)
    review = review_aape(task, standard, capture, metadata, scope=SCOPE)
    result = review["result"]
    assert result["complete"] and result["outcome"] == outcome
    assert result["compared_skus"] == 1 and result["different_skus"] == int(outcome == "FAIL")
    assert result["output_sha256"] == sha256(review["content"]).hexdigest()
    assert review["review_result"] == {
        "producer": "FUNCTIONS", "outcome": outcome, "complete": True,
        "standard_sha256": sha256(standard).hexdigest(), "capture_sha256": sha256(capture).hexdigest(),
        "result_sha256": digest(result),
    }
    assert review["result_receipt"] == {"task_id": task["task_id"], "execution_id": task["execution_id"],
                                       "result_id": task["task_id"], "result_sha256": digest(result)}
    with ZipFile(BytesIO(review["content"])) as package:
        assert package.read("capture.zip") == capture
        assert json.loads(package.read("capture.json"))["intent"]["store_id"] == SCOPE["shop_id"]
        summary = json.loads(package.read("summary.json"))
        assert summary["brand_code"] == "AAPE" and summary["run_id"] == task["task_id"]
        assert summary["source_hash"] == task["standard_sha256"]
        assert sha256(package.read("details.csv")).hexdigest() == review["details"]["output_sha256"]
        assert (b"12.31" in package.read("differences.csv")) == (outcome == "FAIL")


@pytest.mark.parametrize("field,value", [
    ("created_at", "2026-12-08T23:59:57Z"), ("created_at", None),
    ("downloaded_at", "2026-12-09T00:00:00Z"), ("downloaded_at", ""),
])
def test_rejects_stale_or_unordered_export(field, value):
    task, standard, capture, metadata = sample()
    metadata["file"][field] = value
    with pytest.raises(ValueError, match="AAPE_CAPTURE_TIMESTAMP_INVALID"):
        review_aape(task, standard, capture, metadata, scope=SCOPE)


def test_shanghai_export_history_tolerance():
    task, standard, capture, metadata = sample()
    metadata["file"]["created_at"] = "2026-12-09 07:59:58"
    assert review_aape(task, standard, capture, metadata, scope=SCOPE)["result"]["complete"]


def test_missing_product_is_incomplete_even_when_collection_is_complete():
    task, standard, capture, metadata = sample()
    book = openpyxl.load_workbook(BytesIO(standard))
    book.active.append(["ZZZZZZZZZZZZZ", "12.30"])
    standard = book_bytes(book)
    task["standard_sha256"] = sha256(standard).hexdigest()
    review = review_aape(task, standard, capture, metadata, scope=SCOPE)
    assert review["collection"]["complete"] is True
    assert review["result"]["issues"] == 1 and review["result"]["matched_skus"] == 1
    assert review["review_result"]["outcome"] == "UNKNOWN" and not review["review_result"]["complete"]
    with ZipFile(BytesIO(review["content"])) as package:
        assert b"NOT_FOUND" in package.read("exceptions.csv")


@pytest.mark.parametrize("field,value", [
    ("tool", "bape"), ("brand", "BAPE"), ("application_id", "p4-bape-price-verification"),
    ("module_id", "P3"), ("brand_id", "other"), ("operation", "promotion"), ("shop_id", "other"),
])
def test_wrong_scope_is_rejected_in_either_task_or_registration(field, value):
    task, standard, capture, metadata = sample()
    with pytest.raises(ValueError, match="AAPE_INPUT_SCOPE"):
        review_aape({**task, field: value}, standard, capture, metadata, scope=SCOPE)
    with pytest.raises(ValueError, match="AAPE_INPUT_SCOPE"):
        review_aape(task, standard, capture, metadata, scope={**SCOPE, field: value})


def test_bape_entry_rejects_aape_task_or_export():
    task, standard, capture, metadata = sample()
    with pytest.raises(ValueError, match="BAPE_INPUT_SCOPE"):
        review_bape(task, standard, capture, metadata)
    with pytest.raises(ValueError, match="BAPE_CAPTURE_SCOPE"):
        review_bape({**task, "tool": "bape", "brand": "BAPE"}, standard, capture, metadata)


@pytest.mark.parametrize("field,value", [
    ("brand_code", "BAPE"), ("store_id", "other"), ("store_name", "other"), ("run_id", "other"),
    ("expected_skus", 2), ("expected_parts", 2), ("exclusive_operator", False),
    ("baseline_ids", ["export1"]), ("baseline_ids", "export1"), ("baseline_ids", ["same", "same"]),
    ("contract_version", "other"), ("operator_id", "invalid"), ("submitted_after", "invalid"),
])
def test_mismatched_capture_cannot_produce_a_result(field, value):
    task, standard, capture, metadata = sample()
    metadata["intent"][field] = value
    with pytest.raises(ValueError):
        review_aape(task, standard, capture, metadata, scope=SCOPE)


def test_reject_client_verdict_unconfirmed_mapping_and_tampered_evidence():
    task, standard, capture, metadata = sample()
    for changed in ({"outcome": "PASS"}, {"collection_complete": False}):
        with pytest.raises(ValueError):
            review_aape(task, standard, capture, {**metadata, **changed}, scope=SCOPE)
    for changed in ({"parameters": {}}, {"standard_sha256": "0" * 64}, {"capture_sha256": "1" * 64}):
        with pytest.raises(ValueError):
            review_aape({**task, **changed}, standard, capture, metadata, scope=SCOPE)
    with pytest.raises(ValueError, match="AAPE_CAPTURE_HASH"):
        review_aape(task, standard, capture + b"x", metadata, scope=SCOPE)


def test_existing_receipt_only_accepts_identical_evidence_and_execution():
    task, standard, capture, metadata = sample()
    first = review_aape(task, standard, capture, metadata, scope=SCOPE)
    task["result_receipt"] = first["result_receipt"]
    assert review_aape(task, standard, capture, metadata, scope=SCOPE) == first
    with pytest.raises(ValueError, match="AAPE_RESULT_RECEIPT_CONFLICT"):
        review_aape({**task, "execution_id": "other"}, standard, capture, metadata, scope=SCOPE)
    metadata["intent"]["operator_id"] = "900003"
    with pytest.raises(ValueError, match="AAPE_RESULT_RECEIPT_CONFLICT"):
        review_aape(task, standard, capture, metadata, scope=SCOPE)
