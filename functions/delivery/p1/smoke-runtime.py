"""Exercise the same Calc/UNO subprocess and formula-cache readback as a file report."""
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from openpyxl import Workbook, load_workbook

from biore_daily_report.adapters.excel.excel_recalculator import recalculate_workbook
from biore_daily_report.web.app import create_app
from p1_platform import CoreBoundary

if sys.version_info[:2] != (3, 12):
    raise RuntimeError("The P1 worker requires Python 3.12")

with TemporaryDirectory(prefix="biore-runtime-") as temporary:
    path = Path(temporary) / "synthetic.xlsx"
    wb = Workbook()
    sheet = wb.active
    sheet["A1"] = 7
    sheet["B1"] = "=A1*6"
    wb.save(path)
    wb.close()
    engine = recalculate_workbook(path)
    checked = load_workbook(path, data_only=True, read_only=True)
    try:
        if checked.active["B1"].value != 42:
            raise RuntimeError("Calc formula readback failed")
    finally:
        checked.close()
    if "playwright" in sys.modules:
        raise RuntimeError("File mode imported the browser runtime")
    print(f"python={sys.version.split()[0]} engine={engine.kind} version={engine.version} formula=42")
