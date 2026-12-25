"""Run the configured spreadsheet engine and read back a freshly calculated workbook."""
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from openpyxl import Workbook, load_workbook

from p1_platform.excel.excel_recalculator import recalculate_workbook

if sys.version_info[:2] != (3, 12):
    raise RuntimeError("The P1 worker requires Python 3.12")

with TemporaryDirectory(prefix="p1-runtime-") as temporary:
    path = Path(temporary) / "synthetic.xlsx"
    wb = Workbook()
    sheet = wb.active
    sheet["A1"] = 7
    sheet["B1"] = "=A1*6"
    wb.save(path)
    wb.close()
    engine = recalculate_workbook(path)
    if engine.cached_formulas != 1:
        raise RuntimeError("Expected exactly one recalculated formula")
    for data_only, expected in ((True, 42), (False, "=A1*6")):
        checked = load_workbook(path, data_only=data_only, read_only=True)
        try:
            if len(checked.sheetnames) != 1 or checked.active["B1"].value != expected:
                raise RuntimeError("Workbook formula or cache readback failed")
        finally:
            checked.close()
    if any(name == "playwright" or name.startswith("playwright.") for name in sys.modules):
        raise RuntimeError("File mode imported the browser runtime")
    print(f"python={sys.version.split()[0]} engine={engine.kind} version={engine.version} formula=42")
