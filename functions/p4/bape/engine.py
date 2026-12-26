"""Read-only target matching and reproducible verification packages."""

import csv
from datetime import datetime, timedelta
from hashlib import sha256
from io import BytesIO, StringIO
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile, ZipInfo

from ..core_files import canonical
from .catalog_exports import parse_and_verify_catalog_zip
from .domain import (
    BapeReviewError, CaptureMetadata, PriceMapping, SCOPE, SHOP_ID, validate_parameters,
    validate_result, verdict,
)
from .workbooks import parse_price_rows


_FIELDS = (
    "source_row", "code", "product_code", "sku_code", "product_id", "sku_id",
    "current_price", "target_price", "tag_price", "state", "reason",
)


def _escape(value):
    if isinstance(value, str) and value.startswith(("=", "+", "-", "@", "\t", "\r")):
        return "'" + value
    return value


def _csv(records):
    stream = StringIO(newline="")
    writer = csv.DictWriter(stream, _FIELDS)
    writer.writeheader()
    for record in records:
        writer.writerow({k: _escape(v) for k, v in record.items()})
    return stream.getvalue().encode("utf-8-sig")


def check_capture(task, capture_bytes, metadata):
    inventory = task["inventory"]
    if (len(capture_bytes) != metadata.size or sha256(capture_bytes).hexdigest() != metadata.sha256
            or metadata.workbook_count != inventory["expected_parts"]
            or metadata.operator_id != inventory["operator_id"]
            or metadata.export_task_id in inventory.get("baseline_ids", ())
            or ("submitted_after" in inventory and
                datetime.fromisoformat(metadata.created_at)
                < datetime.fromisoformat(inventory["submitted_after"]) - timedelta(seconds=60))):
        raise BapeReviewError("BAPE_CAPTURE_INVALID")
    if "export_task_id" in task and (
        task["export_task_id"] != metadata.export_task_id
        or task["export_file_name"] != metadata.file_name
        or datetime.fromisoformat(task["export_created_at"]) != datetime.fromisoformat(metadata.created_at)
    ):
        raise BapeReviewError("BAPE_CAPTURE_INVALID")


def _compare(rows, catalog):
    for row in rows:
        source = {"source_row": row.row_number, "code": row.code,
                  "target_price": str(row.target_price) if row.target_price is not None else ""}
        if row.issues:
            yield {**source, "state": "INVALID", "reason": ",".join(row.issues)}
            continue
        matches = catalog.prices.get(row.code, [])
        if not matches:
            yield {**source, "state": "INCOMPLETE", "reason": "NOT_FOUND"}
        for item in matches:
            pid, _, status = catalog.product_info[item.product_code]
            record = {
                **source, "product_code": item.product_code, "sku_code": item.sku_code,
                "product_id": pid, "sku_id": item.sku_id, "current_price": str(item.sale_price),
                "tag_price": item.tag_price,
            }
            if row.product_code and row.product_code != item.product_code:
                yield {**record, "state": "INCOMPLETE", "reason": "PRODUCT_MISMATCH"}
            elif not item.enabled and status != "仓库中":
                yield {**record, "state": "INCOMPLETE", "reason": "SKU_DISABLED"}
            else:
                yield {**record, "state": "MATCHED" if item.sale_price == row.target_price else "MISMATCH"}


def run_price_verification(
    *, task: dict, standard_bytes: bytes, capture_bytes: bytes, metadata: CaptureMetadata,
) -> dict:
    if (task.get("brand_id"), task.get("application_id"), task.get("shop_id")) != (*SCOPE, SHOP_ID):
        raise BapeReviewError("REVIEW_SCOPE_NOT_FOUND", 404)
    if sha256(standard_bytes).hexdigest() != task["standard_sha256"]:
        raise BapeReviewError("BAPE_STANDARD_HASH_MISMATCH", 409)
    check_capture(task, capture_bytes, metadata)
    mapping = PriceMapping(**validate_parameters(task["parameters"])["mapping"])
    rows = parse_price_rows(standard_bytes, mapping)
    inventory = task["inventory"]
    catalog = parse_and_verify_catalog_zip(
        capture_bytes, expected_products=inventory["expected_products"],
        expected_skus=inventory["expected_skus"], expected_parts=inventory["expected_parts"],
        expected_inventory_sha256=inventory["inventory_sha256"],
        target_codes={r.code for r in rows if not r.issues}, grain=mapping.grain,
    )
    records = list(_compare(rows, catalog))
    differences = [r for r in records if r["state"] == "MISMATCH"]
    exceptions = [r for r in records if r.get("reason")]
    counts = {
        "matched_skus": sum(r["state"] == "MATCHED" for r in records),
        "different_skus": len(differences), "compared_skus": len(records) - len(exceptions),
        "issues": len(exceptions), "input_rows": len(rows),
        "catalog_products": catalog.products, "catalog_skus": catalog.skus,
    }
    summary = {**counts, "verification_result": verdict(counts), "source_sha256": task["standard_sha256"]}
    detail_csv = _csv(records)
    details = {**summary, "output_sha256": sha256(detail_csv).hexdigest(), "output_size": len(detail_csv)}
    result = validate_result(task, details)
    package = BytesIO()
    with ZipFile(package, "w") as archive:
        # Fixed timestamps keep the Core receipt valid on retries.
        for name, data in (
            ("summary.json", canonical(summary)), ("details.csv", detail_csv),
            ("differences.csv", _csv(differences)), ("exceptions.csv", _csv(exceptions)),
            ("capture.json", canonical(metadata.model_dump())), ("capture.zip", capture_bytes),
        ):
            archive.writestr(ZipInfo(name), data, compress_type=ZIP_STORED if name == "capture.zip" else ZIP_DEFLATED)
    content = package.getvalue()
    return {
        "summary": summary, "details": details,
        "result": {**result, "output_size": len(content), "output_sha256": sha256(content).hexdigest()},
        "differences_preview": differences[:500], "exceptions_preview": exceptions[:500],
        "capture_sha256": metadata.sha256, "package_bytes": content,
    }
