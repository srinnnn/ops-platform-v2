from __future__ import annotations

import hashlib
import shutil
from datetime import date, datetime
from pathlib import Path

import yaml
from openpyxl import load_workbook
from openpyxl.utils.datetime import from_excel

from ...core.models import Issue, Severity
from .formula_cache import formula_identity
from .formula_repair import (
    MAIL_REPORT_DATE_FORMULA,
    guarded_inventory_turnover_formula,
)
from .legacy_formula_repair import (
    expected_legacy_replacement,
    legacy_formula_policy,
    member_missing_formula,
)

FORMULA_ERROR_VALUES = {
    "#REF!",
    "#DIV/0!",
    "#VALUE!",
    "#NAME?",
    "#N/A",
    "#NUM!",
    "#NULL!",
    "#SPILL!",
    "#CALC!",
}


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def copy_template(source: Path, output: Path) -> tuple[str, str]:
    source_hash = sha256_file(source)
    output.parent.mkdir(parents=True, exist_ok=True)
    if output.exists():
        raise FileExistsError(f"输出文件已存在：{output}")
    shutil.copy2(source, output)
    copied_hash = sha256_file(output)
    if copied_hash != source_hash:
        output.unlink(missing_ok=True)
        raise OSError("模板副本校验失败")
    return source_hash, copied_hash


def validate_template(path: Path, contract_path: Path) -> list[Issue]:
    contract = yaml.safe_load(contract_path.read_text(encoding="utf-8"))
    workbook = load_workbook(path, read_only=True, data_only=False)
    try:
        issues: list[Issue] = []
        required = set(contract["required_sheets"]["visible"]) | set(
            contract["required_sheets"]["hidden"]
        )
        missing = sorted(required - set(workbook.sheetnames))
        if missing:
            issues.append(
                Issue(
                    code="TEMPLATE_SHEET_MISSING",
                    severity=Severity.ERROR,
                    message=f"模板缺少 Sheet：{', '.join(missing)}",
                )
            )
        for sheet in contract["required_sheets"]["hidden"]:
            if sheet in workbook.sheetnames and workbook[sheet].sheet_state != "hidden":
                issues.append(
                    Issue(
                        code="TEMPLATE_HIDDEN_SHEET_VISIBLE",
                        severity=Severity.WARNING,
                        message=f"{sheet} 不是隐藏状态",
                        location=sheet,
                    )
                )
        return issues
    finally:
        workbook.close()


def _cell_date(value: object, epoch: datetime) -> date | None:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    if isinstance(value, (int, float)):
        try:
            converted = from_excel(value, epoch)
            return converted.date() if isinstance(converted, datetime) else converted
        except (ValueError, OverflowError):
            return None
    return None


def audit_formula_references(path: Path) -> list[Issue]:
    workbook = load_workbook(path, read_only=True, data_only=False)
    try:
        issues: list[Issue] = []
        for worksheet in workbook.worksheets:
            for row in worksheet.iter_rows():
                for cell in row:
                    identity = formula_identity(cell.value)
                    value = identity.text if identity else cell.value
                    if (
                        not isinstance(value, str)
                        or not value.startswith("=")
                        or "#REF!" not in value
                    ):
                        continue
                    issues.append(
                        Issue(
                            code="FORMULA_REF_ERROR",
                            severity=Severity.ERROR,
                            message=f"公式包含 #REF!：{value}",
                            location=f"{worksheet.title}!{cell.coordinate}",
                        )
                    )
        return issues
    finally:
        workbook.close()


def _calculated_formula_errors(path: Path) -> dict[str, tuple[str, str]]:
    formulas = load_workbook(path, read_only=False, data_only=False)
    values = load_workbook(path, read_only=False, data_only=True)
    try:
        errors: dict[str, tuple[str, str]] = {}
        for formula_sheet in formulas.worksheets:
            value_sheet = values[formula_sheet.title]
            for formula_row in formula_sheet.iter_rows():
                for formula_cell in formula_row:
                    identity = formula_identity(formula_cell.value)
                    if identity is None:
                        continue
                    formula = identity.text
                    calculated = value_sheet[formula_cell.coordinate].value
                    if calculated not in FORMULA_ERROR_VALUES:
                        continue
                    location = f"{formula_sheet.title}!{formula_cell.coordinate}"
                    errors[location] = (str(calculated), formula)
        return errors
    finally:
        formulas.close()
        values.close()


def audit_calculated_formula_errors(
    path: Path, baseline_path: Path | None = None
) -> list[Issue]:
    output_errors = _calculated_formula_errors(path)
    baseline_errors = (
        _calculated_formula_errors(baseline_path) if baseline_path is not None else {}
    )
    issues: list[Issue] = []
    for location, (calculated, formula) in output_errors.items():
        if location == "SKU销售明细!AU91" and calculated == "#REF!":
            issues.append(Issue(
                code="FORMULA_CALCULATION_ERROR", severity=Severity.ERROR,
                message="已授权修复的历史断链公式仍存在#REF!", location=location,
            ))
            continue
        if baseline_errors.get(location, (None, None))[0] == calculated:
            continue
        issues.append(
            Issue(
                code="FORMULA_CALCULATION_ERROR",
                severity=Severity.ERROR,
                message=f"表格重算新增错误 {calculated}；公式 {formula}",
                location=location,
            )
        )
    return issues


def verify_ap_formulas(path: Path) -> list[Issue]:
    workbook = load_workbook(path, read_only=True, data_only=False)
    try:
        worksheet = workbook["防晒"]
        issues: list[Issue] = []
        for row in range(4, worksheet.max_row + 1):
            e_formula = worksheet.cell(row, 5).value
            is_business_row = (
                row == 4
                or _cell_date(worksheet.cell(row, 1).value, workbook.epoch) is not None
                or (isinstance(e_formula, str) and e_formula.upper().startswith("=SUM(H"))
            )
            if not is_business_row:
                continue
            expected = f'=IFERROR(H{row}/Y{row},"")'
            actual = worksheet.cell(row, 42).value
            if actual != expected:
                issues.append(
                    Issue(
                        code="SUNSCREEN_AP_FORMULA_INVALID",
                        severity=Severity.ERROR,
                        message=f"应为 {expected}，实际 {actual!r}",
                        location=f"防晒!AP{row}",
                    )
                )
        return issues
    finally:
        workbook.close()


def audit_formula_preservation(
    source_path: Path, output_path: Path, report_date: date, *,
    require_missing_member_repairs: bool = False,
) -> list[Issue]:
    # Formula comparison needs random cell lookup. Normal mode keeps an in-memory
    # cell index; read-only mode would rescan worksheet XML for every lookup.
    source = load_workbook(source_path, read_only=False, data_only=False)
    output = load_workbook(output_path, read_only=False, data_only=False)
    try:
        issues: list[Issue] = []
        legacy_policy = legacy_formula_policy()
        member_target_row: int | None = None
        if "粉丝&会员" in source.sheetnames:
            member_sheet = source["粉丝&会员"]
            for row in range(1, member_sheet.max_row + 1):
                if _cell_date(member_sheet.cell(row, 1).value, source.epoch) == report_date:
                    member_target_row = row
                    break
        member_policy = legacy_policy["member"]
        if (require_missing_member_repairs and member_policy["sheet"] in source
                and member_policy["source_sheet"] in source):
            member_sheet = source[member_policy["sheet"]]
            for row in range(member_policy["first_row"],
                             member_policy["first_row"] + member_policy["slots"]):
                address = f'{member_policy["output_column"]}{row}'
                if (row != member_target_row and member_sheet[address].value is None
                        and _cell_date(member_sheet[f'{member_policy["date_column"]}{row}'].value,
                                       source.epoch) is not None):
                    expected = member_missing_formula(source, row, member_policy)
                    if output[member_sheet.title][address].value != expected:
                        issues.append(Issue(
                            code="AUTHORIZED_FORMULA_REPAIR_INVALID", severity=Severity.ERROR,
                            message="历史缺失会员R公式未按同日分母恢复",
                            location=f"{member_sheet.title}!{address}",
                        ))
        for source_sheet in source.worksheets:
            output_sheet = output[source_sheet.title]
            for source_row in source_sheet.iter_rows():
                for source_cell in source_row:
                    identity = formula_identity(source_cell.value)
                    if identity is None:
                        continue
                    formula = identity.text
                    replacement = expected_legacy_replacement(
                        source, source_sheet.title, source_cell.coordinate, legacy_policy
                    )
                    if replacement:
                        expected_identity = formula_identity(source_cell.value)
                        output_identity = formula_identity(
                            output_sheet[source_cell.coordinate].value
                        )
                        if (output_identity is None or output_identity.text != replacement
                                or expected_identity is None
                                or output_identity.array_range != expected_identity.array_range):
                            issues.append(Issue(
                                code="AUTHORIZED_FORMULA_REPAIR_INVALID", severity=Severity.ERROR,
                                message=f"历史公式修复应为{replacement!r}",
                                location=f"{source_sheet.title}!{source_cell.coordinate}",
                            ))
                        continue
                    if source_sheet.title == "防晒" and source_cell.column == 42:
                        continue
                    if source_sheet.title == "数据源-订单" and source_cell.column in (36, 37):
                        # AJ is regenerated only for valid source rows. AK is a
                        # legacy manual lookup helper that is cleared together
                        # with the replaced source area; it is not consumed by
                        # downstream calculations.
                        continue
                    if source_sheet.title == "数据源-邮件" and source_cell.coordinate == "C4":
                        output_value = output_sheet[source_cell.coordinate].value
                        if output_value != MAIL_REPORT_DATE_FORMULA:
                            issues.append(
                                Issue(
                                    code="AUTHORIZED_FORMULA_REPAIR_INVALID",
                                    severity=Severity.ERROR,
                                    message=(
                                        f"应为 {MAIL_REPORT_DATE_FORMULA!r}，"
                                        f"实际 {output_value!r}"
                                    ),
                                    location="数据源-邮件!C4",
                                )
                            )
                        continue
                    if source_sheet.title == "SKU销售明细" and source_cell.column == 47:
                        cell_row = source_cell.row
                        if cell_row is None:
                            continue
                        standard = f"=(AT{cell_row}+AR{cell_row})/AS{cell_row}"
                        if formula.replace(" ", "").upper() == standard.upper():
                            output_value = output_sheet[source_cell.coordinate].value
                            expected = guarded_inventory_turnover_formula(cell_row)
                            if output_value != expected:
                                issues.append(
                                    Issue(
                                        code="AUTHORIZED_FORMULA_REPAIR_INVALID",
                                        severity=Severity.ERROR,
                                        message=f"应为 {expected!r}，实际 {output_value!r}",
                                        location=f"SKU销售明细!AU{cell_row}",
                                    )
                                )
                            continue
                    if (
                        source_sheet.title == "粉丝&会员"
                        and source_cell.column == 18
                        and source_cell.row == member_target_row
                    ):
                        continue
                    output_value = output_sheet[source_cell.coordinate].value
                    if formula_identity(output_value) != identity:
                        issues.append(
                            Issue(
                                code="TEMPLATE_FORMULA_CHANGED",
                                severity=Severity.ERROR,
                                message=f"原公式 {formula!r}，输出为 {output_value!r}",
                                location=f"{source_sheet.title}!{source_cell.coordinate}",
                            )
                        )
        return issues
    finally:
        source.close()
        output.close()
