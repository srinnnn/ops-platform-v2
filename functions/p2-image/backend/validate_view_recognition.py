"""Evaluate automatic VIEW labels against a small, manually reviewed sample.

The reference CSV is only a validation set. It is never used to name images or
to fill the production manifest.
"""

from __future__ import annotations

import argparse
import csv
import json
import sys
from pathlib import Path

from dam_auto_matcher import auto_assign
from dam_vector_store import LocalImageTextEncoder

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE / "image_naming_ui"))
from server import read_products, scan_images  # noqa: E402


def main() -> None:
    parser = argparse.ArgumentParser(description="独立验证图片视角识别，不改命名或向量库")
    parser.add_argument("--images", type=Path, default=HERE / "图片")
    parser.add_argument("--products", type=Path, default=HERE / "columbia_image_naming_rules.xlsx")
    parser.add_argument("--model", type=Path, default=HERE / "models" / "chinese-clip-vit-base-patch16")
    parser.add_argument("--reference", type=Path, default=HERE / "view_validation_reference.csv")
    parser.add_argument("--output", type=Path, default=HERE / "image_naming_ui" / "data" / "view_validation_20260920.csv")
    args = parser.parse_args()

    with args.reference.open("r", encoding="utf-8-sig", newline="") as handle:
        expected = {row["source_path"]: row for row in csv.DictReader(handle)}
    sources = scan_images(args.images)
    missing = set(expected) - set(sources)
    if missing:
        raise ValueError(f"基准图片不在目录中：{', '.join(sorted(missing))}")

    products = read_products(args.products)
    encoder = LocalImageTextEncoder(args.model)
    predictions = auto_assign(args.images, sources, products, encoder=encoder)
    rows = []
    for prediction in predictions:
        source = str(prediction["source_path"])
        reference = expected.get(source, {})
        truth = reference.get("expected_view", "")
        view = str(prediction["view"])
        result = "未纳入基准" if not truth else ("正确" if view == truth else "待识别" if not view else "误标")
        rows.append({
            "source_path": source,
            "expected_view": truth,
            "auto_view": view,
            "result": result,
            "matched_product_sku": prediction["sku"],
            "auto_image_type": prediction["image_type"],
            "reference_note": reference.get("reference_note", ""),
        })

    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("w", encoding="utf-8-sig", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)
    summary = {
        "images": len(rows),
        "product_matched": sum(bool(row["matched_product_sku"]) for row in rows),
        "image_type_filled": sum(bool(row["auto_image_type"]) for row in rows),
        "view_filled": sum(bool(row["auto_view"]) for row in rows),
        "reference_cases": sum(bool(row["expected_view"]) for row in rows),
        "correct": sum(row["result"] == "正确" for row in rows),
        "missing": sum(row["result"] == "待识别" for row in rows),
        "wrong": sum(row["result"] == "误标" for row in rows),
        "report": str(args.output),
    }
    print(json.dumps(summary, ensure_ascii=False))


if __name__ == "__main__":
    main()
