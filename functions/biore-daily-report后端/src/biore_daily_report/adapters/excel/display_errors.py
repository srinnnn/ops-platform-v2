"""Defer explicitly registered, unchanged display formulas with no consumers."""

from pathlib import Path

import yaml
from openpyxl import load_workbook
from openpyxl.formula.tokenizer import Tokenizer
from openpyxl.utils.cell import range_boundaries

from biore_daily_report.core.models import Issue, Severity

from .formula_cache import formula_identity
from .template_guard import FORMULA_ERROR_VALUES


def _has_consumers(workbook: object, sheet_name: str, coordinate: str) -> bool:
    # Fail closed for names, structured references, dynamic references and 3D ranges.
    from openpyxl.workbook.workbook import Workbook

    assert isinstance(workbook, Workbook)
    if workbook.defined_names or any(sheet.defined_names for sheet in workbook):
        return True
    column, row, _, _ = range_boundaries(coordinate)
    assert column is not None and row is not None
    for sheet in workbook:
        for cells in sheet:
            for cell in cells:
                identity = formula_identity(cell.value)
                if identity is None:
                    continue
                try:
                    tokens = Tokenizer(identity.text).items
                except Exception:
                    return True
                for token in tokens:
                    if token.type == "FUNC" and token.value.upper().split(".")[-1] in {
                        "INDIRECT(",
                        "OFFSET(",
                    }:
                        return True
                    if token.subtype != "RANGE":
                        continue
                    ref = token.value
                    target_sheet = sheet.title
                    if "!" in ref:
                        target_sheet, ref = ref.rsplit("!", 1)
                        target_sheet = target_sheet.strip("'").replace("''", "'")
                        if "[" in target_sheet:
                            continue  # External workbook, not a local consumer.
                        if ":" in target_sheet:
                            return True
                    try:
                        left, top, right, bottom = range_boundaries(ref)
                    except ValueError:
                        return True
                    if target_sheet.casefold() != sheet_name.casefold():
                        continue
                    if (left or 1) <= column <= (right or 16384) and (top or 1) <= row <= (
                        bottom or 1048576
                    ):
                        return True
    return False


def defer_display_errors(
    path: Path,
    template: Path,
    issues: list[Issue],
    config: Path,
) -> list[Issue]:
    """Keep original error/formula visible; never invent a replacement or suppress consumers."""
    policy = yaml.safe_load(config.read_text(encoding="utf-8"))
    output = load_workbook(path, data_only=False)
    baseline = load_workbook(template, data_only=False)
    values = load_workbook(path, data_only=True)
    deferred: dict[str, Issue] = {}
    try:
        for rule in policy["independent_display_formulas"]:
            name = rule["sheet"]
            if name not in output or name not in baseline:
                continue
            sheet, original = output[name], baseline[name]

            def normalize(value: object) -> str:
                return "".join(str(value).split())

            if any(
                normalize(book[rule["header_cell"]].value) != normalize(rule["header"])
                for book in (sheet, original)
            ):
                continue
            for cells in sheet[rule["range"]]:
                for cell in cells:
                    identity = formula_identity(cell.value)
                    if identity is None or identity != formula_identity(
                        original[cell.coordinate].value
                    ):
                        continue
                    cached = values[name][cell.coordinate].value
                    if "#REF!" not in identity.text and cached not in FORMULA_ERROR_VALUES:
                        continue
                    if _has_consumers(output, name, cell.coordinate):
                        continue
                    location = f"{name}!{cell.coordinate}"
                    deferred[location] = Issue(
                        code="TEMPLATE_DISPLAY_FORMULA_ERROR",
                        severity=Severity.WARNING,
                        location=location,
                        message=f"模板原有展示公式待核对：{identity.text}；结果 {cached}。"
                        "已核验工作簿内无其他公式引用该格，保留原公式和错误，其他日报数据可用。",
                        pending={
                            "kind": "template_display_error",
                            "key": location,
                            "label": "模板展示公式待核对",
                            "required_before_next": False,
                            "affected_outputs": (
                                f"{location}（{rule['header']}）显示错误，不可作为有效指标使用"
                            ),
                            "next_report_basis": "工作簿内无后续公式引用；本期及后续日期可继续生成",
                            "action": (
                                "核对业务模板公式及来源后修正并重算；当前保留原式，不猜测引用"
                            ),
                            "sources": [{"file": template.name, "sheet": name, "row": cell.row}],
                        },
                    )
        result = [
            issue
            for issue in issues
            if not (
                issue.location in deferred
                and issue.code in {"FORMULA_REF_ERROR", "FORMULA_CALCULATION_ERROR"}
            )
        ]
        return result + list(deferred.values())
    finally:
        output.close()
        baseline.close()
        values.close()
