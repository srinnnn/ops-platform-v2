"""Create the isolated P2 workbench registry and two synthetic local boards."""

import json
import os
from pathlib import Path

from brand_registry import Registry
from openpyxl import Workbook


def main() -> None:
    data = Path(os.environ["DAM_DATA_DIR"])
    data.mkdir(mode=0o700)
    brand = os.environ["P2_CORE_BRAND_CODE"]
    registry = Registry(data)
    registry.add("Synthetic project brand", brand)
    registry.add("Unrelated synthetic brand", "OTHER")
    brand_root = registry.data_dir(brand)
    boards = []
    for letter in ("A", "B"):
        filename = brand_root / f"board-{letter}.xlsx"
        workbook = Workbook()
        with filename.open("xb") as output:
            sheet = workbook.active
            sheet.title = "SyntheticSKUs"
            sheet.append(["Product code"])
            sheet.append([f"FIXTURE{letter}001"])
            workbook.save(output)
        workbook.close()
        boards.append({
            "id": f"fixture-board-{letter.lower()}",
            "name": f"Synthetic board {letter}",
            "file": filename.as_posix(),
            "sheets": [{"sheet": "SyntheticSKUs", "label": "Fixture", "kuan_col": "A"}],
        })
    with (brand_root / "huopan_config.json").open("x", encoding="utf-8") as config:
        json.dump({"active_id": "fixture-board-a", "boards": boards}, config, ensure_ascii=False)


if __name__ == "__main__":
    main()
