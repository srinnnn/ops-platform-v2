"""Exercise P1 workbook I/O and cache protection without requiring desktop software."""

import sys
from pathlib import Path
from xml.etree import ElementTree as ET
from zipfile import ZipFile

import pytest
import yaml
from openpyxl import Workbook, load_workbook

from p1_platform.excel.engine import SpreadsheetEngineError
from p1_platform.excel.excel_recalculator import load_engine_configuration, recalculate_workbook
from p1_platform.excel.formula_cache import (
    NS,
    merge_formula_caches,
    validate_formula_caches,
    worksheet_parts,
)


def _original(tmp_path: Path) -> Path:
    original = tmp_path / "report.xlsx"
    workbook = Workbook()
    try:
        sheet = workbook.active
        sheet.title = "汇总"
        sheet["A1"] = 7
        sheet["B1"] = "=A1*6"
        sheet["B1"].number_format = "0.00"
        workbook.create_sheet("说明")["A1"] = "保留原表"
        workbook.save(original)
    finally:
        workbook.close()
    return original


def _cache_fixture(original, *, formula="A1*6", kind="n", value="42"):
    """Write controlled XML inputs for the merger. The runtime smoke tests the engine."""
    calculated = original.with_name("calculated.xlsx")
    with ZipFile(original) as source, ZipFile(calculated, "w") as target:
        part = worksheet_parts(source)["汇总"]
        for name in source.namelist():
            content = source.read(name)
            if name == part:
                tree = ET.fromstring(content)
                cell = tree.find(".//m:c[@r='B1']", NS)
                cell.set("t", kind)
                cell.find("m:f", NS).text = formula
                cache = cell.find("m:v", NS)
                if value is None:
                    cell.remove(cache)
                else:
                    cache.text = value
                content = ET.tostring(tree, encoding="utf-8")
            target.writestr(name, content)
    return calculated


def test_cache_merge_preserves_original_formula_format_and_unrelated_parts(tmp_path):
    original = _original(tmp_path)
    with ZipFile(original) as archive:
        changed_part = worksheet_parts(archive)["汇总"]
        unchanged = {name: archive.read(name) for name in archive.namelist() if name != changed_part}
    assert merge_formula_caches(original, _cache_fixture(original)) == 1
    assert validate_formula_caches(original) == 1
    with ZipFile(original) as archive:
        assert {name: archive.read(name) for name in archive.namelist() if name != changed_part} == unchanged
    for data_only, expected in ((True, 42), (False, "=A1*6")):
        workbook = load_workbook(original, data_only=data_only, read_only=True)
        try:
            assert workbook["汇总"]["B1"].value == expected
            assert workbook["汇总"]["B1"].number_format == "0.00"
        finally:
            workbook.close()


@pytest.mark.parametrize(("changes", "reason"), [
    ({"formula": "A1*7"}, "改变了公式语义"),
    ({"value": None}, "公式缓存缺失"),
    ({"value": "NaN"}, "无效数字公式缓存"),
    ({"kind": "b", "value": "2"}, "无效布尔公式缓存"),
])
def test_invalid_cache_never_replaces_original(tmp_path, changes, reason):
    original = _original(tmp_path)
    previous = original.read_bytes()
    calculated = _cache_fixture(original, **changes)
    with pytest.raises(SpreadsheetEngineError, match=reason):
        merge_formula_caches(original, calculated)
    assert original.read_bytes() == previous
    assert set(tmp_path.iterdir()) == {original, calculated}


def test_config_precedence_and_missing_program_leave_workbook_intact(tmp_path, monkeypatch):
    original = _original(tmp_path)
    previous = original.read_bytes()
    programs = {"python": sys.executable, "executable": sys.executable}
    default = tmp_path / "spreadsheet_engine.yaml"
    default.write_text(yaml.safe_dump(programs), encoding="utf-8")
    monkeypatch.setenv("P1_CONFIG_ROOT", str(tmp_path))
    monkeypatch.delenv("P1_SPREADSHEET_CONFIG", raising=False)
    assert load_engine_configuration().python == Path(sys.executable).resolve()
    missing = tmp_path / "missing.yaml"
    missing.write_text(yaml.safe_dump({**programs, "executable": str(tmp_path / "missing")}), encoding="utf-8")
    monkeypatch.setenv("P1_SPREADSHEET_CONFIG", str(missing))
    assert load_engine_configuration(default).backend == "libreoffice"
    with pytest.raises(SpreadsheetEngineError, match="未找到重算程序"):
        recalculate_workbook(original)
    assert original.read_bytes() == previous
