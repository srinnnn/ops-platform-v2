"""Prepare the approved BAPE current-account ZIP and Core NAS catalogue."""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
from shutil import copyfile


SHA256 = "26fff65a2e88da4a984c1afc34a14e21a0caeb76bb06ec1e9c4c99fb67099435"
VERSION = "bape-lite-current-account-20261208"
APP = "p4-bape-price-verification"


def digest(path: Path) -> str:
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def prepare(package: Path, brand_id: str, output: Path) -> None:
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", brand_id):
        raise ValueError("INVALID_BAPE_BRAND_ID")
    if not package.is_file() or digest(package) != SHA256:
        raise ValueError("BAPE_V24_PACKAGE_HASH_MISMATCH")
    output.mkdir(parents=True, exist_ok=False)
    destination = output / (SHA256 + ".zip")
    copyfile(package, destination)
    if digest(destination) != SHA256:
        raise OSError("BAPE_V24_PREPARED_PACKAGE_HASH_MISMATCH")
    catalog = {
        "brand_id": brand_id,
        "application_id": APP,
        "items": [{
            "id": "bape-v24", "version": VERSION,
            "size": destination.stat().st_size, "sha256": SHA256,
        }],
    }
    catalog_path = output / "catalog.json"
    catalog_path.write_text(
        json.dumps(catalog, ensure_ascii=False, indent=2) + "\n", encoding="utf-8",
    )
    (output / "SHA256SUMS").write_text(
        f"{SHA256}  {destination.name}\n{digest(catalog_path)}  {catalog_path.name}\n",
        encoding="ascii",
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--package", type=Path, required=True)
    parser.add_argument("--brand-id", required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    prepare(args.package, args.brand_id, args.output)
