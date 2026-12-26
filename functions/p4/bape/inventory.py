"""Canonical inventory shared with the browser collector."""

from operator import itemgetter

from ..core_files import digest


def compute_inventory_sha256(
    products: list[tuple[str, str]], skus: list[tuple[str, str, str, int, bool]],
) -> str:
    return digest([sorted(products, key=itemgetter(0)), sorted(skus, key=itemgetter(0))])
