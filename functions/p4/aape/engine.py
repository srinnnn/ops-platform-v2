"""Read-only target matching and reproducible verification packages."""

from collections import defaultdict
import csv
from datetime import datetime
from hashlib import sha256
from io import BytesIO, StringIO
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile, ZipInfo

from ..core_files import canonical
from .catalog_exports import parse_export_zip
from .domain import AapeReviewError, CaptureMetadata, PriceMapping, verdict
from .inventory import SELLING, UNLISTED, verify_inventory_consistency
from .workbooks import parse_price_rows


_FIELDS = (
    "source_row", "code", "product_code", "sku_code", "product_id", "sku_id",
    "current_price", "target_price", "tag_price", "state", "reason",
)


def _escape(value):
    if isinstance(value, str) and value.lstrip(" ").startswith(("=", "+", "-", "@", "\t", "\r", "\n")):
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
    if (metadata.shop_id != task["shop_id"] or len(capture_bytes) != metadata.size
            or sha256(capture_bytes).hexdigest() != metadata.sha256
            or metadata.workbook_count != inventory["expected_parts"]
            or metadata.operator_id != inventory["operator_id"]
            or metadata.export_task_id in inventory.get("baseline_ids", ())
            or datetime.fromisoformat(metadata.created_at) < datetime.fromisoformat(inventory["submitted_after"])):
        raise AapeReviewError("AAPE_CAPTURE_INVALID")
    if "export_task_id" in task and (
        task["export_task_id"] != metadata.export_task_id
        or task["export_file_name"] != metadata.file_name
        or datetime.fromisoformat(task["export_created_at"]) != datetime.fromisoformat(metadata.created_at)
    ):
        raise AapeReviewError("AAPE_CAPTURE_INVALID")


def _compare(rows, catalog, grain):
    index = defaultdict(list)
    key = "product_code" if grain == "PLU" else "sku_code"
    for item in catalog:
        index[item[key]].append(item)
    for row in rows:
        source = {"source_row": row.row_number, "code": row.code, "target_price": str(row.target_price)}
        if row.issues:
            yield {**source, "state": "INVALID", "reason": ",".join(row.issues)}
            continue
        matches = index.get(row.code, [])
        if not matches:
            yield {**source, "state": "INCOMPLETE", "reason": "NOT_FOUND"}
            continue
        conflict = len({item["sale_price_cents"] for item in matches}) > 1
        for item in matches:
            cents = item["sale_price_cents"]
            record = {**source, "current_price": f"{cents // 100}.{cents % 100:02d}"}
            for field in ("product_code", "sku_code", "product_id", "sku_id", "tag_price"):
                record[field] = item.get(field, "")
            status = item.get("status")
            if row.product_code and row.product_code != item["product_code"]:
                reason = "PRODUCT_MISMATCH"
            elif status in UNLISTED:
                reason = "NOT_LISTED"
            elif status is not None and status not in SELLING:
                reason = "ABNORMAL_STATUS"
            elif item.get("sku_status") == 0:
                reason = "SKU_DISABLED"
            elif conflict:
                reason = "MULTIPLE_PRICES"
            else:
                yield {**record, "state": "MATCHED" if cents == int(row.target_price * 100) else "MISMATCH"}
                continue
            yield {**record, "state": "INCOMPLETE", "reason": reason}


def build_result_bundle_zip(summary, records, differences, exceptions, metadata, capture_bytes):
    package = BytesIO()
    with ZipFile(package, "w") as archive:
        # Fixed timestamps make retries byte-identical for Core receipt recovery.
        for name, data in (
            ("summary.json", canonical(summary)), ("details.csv", _csv(records)),
            ("differences.csv", _csv(differences)), ("unmatched.csv", _csv(exceptions)),
            ("capture.json", canonical(metadata.model_dump())), ("capture.zip", capture_bytes),
        ):
            archive.writestr(ZipInfo(name), data, compress_type=ZIP_STORED if name == "capture.zip" else ZIP_DEFLATED)
    return package.getvalue()


def run_price_verification(
    *, task: dict, standard_bytes: bytes, capture_bytes: bytes, metadata: CaptureMetadata,
) -> dict:
    if sha256(standard_bytes).hexdigest() != task["standard_sha256"]:
        raise AapeReviewError("AAPE_STANDARD_HASH_MISMATCH", 409)
    check_capture(task, capture_bytes, metadata)
    mapping = PriceMapping.model_validate(task["parameters"]["mapping"])
    rows = parse_price_rows(standard_bytes, mapping)
    inventory = task["inventory"]
    catalog = parse_export_zip(capture_bytes, expected_parts=inventory["expected_parts"])
    verify_inventory_consistency(catalog, inventory)
    records = list(_compare(rows, catalog, mapping.grain))
    differences = [r for r in records if r["state"] == "MISMATCH"]
    exceptions = [r for r in records if r.get("reason")]
    counts = {
        "matched_skus": sum(r["state"] == "MATCHED" for r in records),
        "different_skus": len(differences), "compared_skus": len(records) - len(exceptions),
        "issues": len(exceptions), "input_rows": len(rows),
        "catalog_products": inventory["expected_products"], "catalog_skus": len(catalog),
    }
    summary = {**counts, "verification_result": verdict(counts), "source_sha256": task["standard_sha256"]}
    content = build_result_bundle_zip(summary, records, differences, exceptions, metadata, capture_bytes)
    return {
        "result": {**summary, "output_size": len(content), "output_sha256": sha256(content).hexdigest()},
        "differences_preview": differences[:500], "exceptions_preview": exceptions[:500],
        "package_bytes": content,
    }
