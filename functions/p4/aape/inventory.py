"""Match the collector's JSON tuples, including JavaScript's UTF-16 sort order."""

from ..core_files import digest
from .domain import AapeReviewError


SELLING = {"销售中", "已上架", "上架", "在售"}
UNLISTED = {"仓库中", "未上架", "已下架", "下架"}


def compute_inventory_sha256(rows) -> str:
    entries = []
    codes = set()
    for row in rows:
        product, sku = row["product_code"], row["sku_code"]
        cents, status = row["sale_price_cents"], row.get("sku_status")
        if (not isinstance(product, str) or not product.strip()
                or not isinstance(sku, str) or not sku.strip() or sku in codes
                or type(cents) is not int or not 0 <= cents <= 9007199254740991
                or (status is not None and (type(status) is not int or status not in (0, 1)))):
            raise AapeReviewError("AAPE_INVENTORY_INVALID")
        codes.add(sku)
        entries.append((product, sku, cents, status))
    entries.sort(key=lambda entry: entry[1].encode("utf-16-be"))
    return digest(entries)


def verify_inventory_consistency(rows, inventory):
    products = {}
    for row in rows:
        identity = (row.get("product_id"), row.get("status"))
        if products.setdefault(row["product_code"], identity) != identity:
            raise AapeReviewError("AAPE_INVENTORY_CHANGED", 409)
    if (len(products) != inventory["expected_products"] or len(rows) != inventory["expected_skus"]
            or compute_inventory_sha256(rows) != inventory["inventory_sha256"]):
        raise AapeReviewError("AAPE_INVENTORY_CHANGED", 409)
    # A flat volume may lack product IDs. Check the additional listing evidence
    # when the export exposes the complete set of identities and states.
    if all(pid and status in SELLING | UNLISTED for pid, status in products.values()):
        selling = sorted(pid for pid, status in products.values() if status in SELLING)
        if len(selling) != inventory["selling_count"] or digest(selling) != inventory["selling_ids_sha256"]:
            raise AapeReviewError("AAPE_INVENTORY_CHANGED", 409)
