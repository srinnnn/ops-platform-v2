"""Reconcile the complete BAPE export with the pre-submit merchant inventory."""
from decimal import Decimal
from hashlib import sha256
from types import FunctionType

from .core_files import canonical, digest as fingerprint
from .tools.bape.original import catalog_exports as catalog


def _sale_cents(raw):
    amount = catalog._catalog_amount(raw)
    if amount is None or not amount.is_finite() or amount < 0 or (amount and not -2 <= amount.adjusted() <= 13):
        raise ValueError("BAPE_INVENTORY_PRICE_INVALID")
    if not amount:
        return 0
    cents = int(amount * 100)
    if cents > 9_007_199_254_740_991 or amount != Decimal(cents).scaleb(-2):
        raise ValueError("BAPE_INVENTORY_PRICE_INVALID")
    return cents


def _update(digest, rows):
    # V24 enforces unique positive decimal IDs. The first JSON field is that
    # ID as a string. Its closing quote sorts before another digit, so even
    # prefix IDs ("1", "10") retain the browser's lexicographic order.
    rows.sort()
    digest.update(b"[")
    for start in range(0, len(rows), 4096):
        if start:
            digest.update(b",")
        digest.update(b",".join(rows[start:start + 4096]))
    digest.update(b"]")


def parse_verified_inventory(exports, intent, codes, grain, expected, *, observation=None, expected_snapshot=None):
    """Validate all Chrome BAPE rows while V24 builds its target-only snapshot."""
    # Keep only one compact encoded row per entry alongside V24's own indexes.
    products, skus = [], []
    selling_ids = []

    def observed_rows(archive, member, shared, headers):
        # V24 checks each row first, including identifiers and duplicates.
        # Observe the same decoded cells even for products with no target SKU.
        for row, cells in catalog._catalog_rows(archive, member, shared, headers):
            yield row, cells
            if headers is catalog._SPU_HEADERS:
                product_id = catalog._catalog_entity_id(cells["B"])
                products.append(canonical((product_id, cells["A"])))
                if observation is not None:
                    if cells.get("X") == "销售中":
                        selling_ids.append(product_id)
                    elif cells.get("X") != "仓库中":
                        raise ValueError("BAPE_INVENTORY_STATUS_INVALID")
            elif headers is catalog._SKU_HEADERS:
                if cells.get("G") not in ("是", "否"):
                    raise ValueError("BAPE_INVENTORY_STATUS_INVALID")
                skus.append(canonical((catalog._catalog_entity_id(cells["C"]), cells["B"], cells["A"],
                                       _sale_cents(cells.get("E")), cells["G"] == "否")))
            else:
                raise ValueError("BAPE_INVENTORY_UNREADABLE")

    # The pinned V24 entry point has no row callback. Bind its unchanged code
    # to a per-call namespace so parallel reviews never share an observer or
    # mutate the original module used by AAPE and the legacy path.
    original = catalog.parse_catalog_exports
    parse = FunctionType(original.__code__, {**vars(catalog), "_catalog_rows": observed_rows})
    snapshot = parse(exports, intent, codes, grain)

    # Keep the final identity check for earlier volumes after the last is read.
    for source in exports:
        if catalog.file_hash(source.path) != source.sha256:
            raise ValueError("BAPE_INVENTORY_FILE_CHANGED")
    digest = sha256(b"[")
    _update(digest, products)
    digest.update(b",")
    _update(digest, skus)
    digest.update(b"]")
    if len(products) != snapshot.products or len(skus) != snapshot.skus or digest.hexdigest() != expected:
        raise ValueError("BAPE_INVENTORY_CHANGED")
    if observation is not None:
        selling, warehouse = len(selling_ids), snapshot.products - len(selling_ids)
        counts = {"selling": {"count": selling, "ids_sha256": fingerprint(sorted(selling_ids))},
                  "warehouse": {"count": warehouse}, "skus": {"count": snapshot.skus}, "sha256": expected}
        if ((selling, warehouse, snapshot.skus) != (observation.selling, observation.warehouse, observation.skus)
                or fingerprint(counts) != expected_snapshot):
            raise ValueError("BAPE_INVENTORY_CHANGED")
    return snapshot
