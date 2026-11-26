from __future__ import annotations

import hashlib
import logging
import os
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import TYPE_CHECKING, Any

import yaml
from openpyxl import load_workbook

if TYPE_CHECKING:
    from ..adapters.browser.session import BrowserAccess

from ..adapters.audit.exception_writer import write_exception_workbook
from ..adapters.audit.manifest_writer import write_manifest
from ..adapters.excel.catalog import sku_active
from ..adapters.excel.excel_recalculator import recalculate_workbook
from ..adapters.excel.formula_cache import validate_formula_caches
from ..adapters.excel.formula_repair import excel_value_to_date
from ..adapters.excel.sku_duplicates import duplicate_sku_rows, template_duplicate_skus
from ..adapters.excel.template_guard import (
    audit_calculated_formula_errors,
    audit_formula_preservation,
    audit_formula_references,
    copy_template,
    sha256_file,
    validate_template,
    verify_ap_formulas,
)
from ..adapters.excel.workbook_writer import (
    _sales_row,
    category_output_columns,
    category_ttl_columns,
    page_store_columns,
    write_workbook,
)
from ..adapters.readers.child_order_reader import read_child_orders
from ..adapters.readers.core_daily_reader import read_core_daily
from ..adapters.readers.item_rank_reader import read_item_rank
from ..adapters.readers.page_input_reader import read_page_input
from ..adapters.readers.parent_order_reader import read_parent_orders
from ..adapters.readers.sku_mapping_reader import (
    read_excluded_product_ids,
    read_sku_mappings,
)
from ..core.category_engine import (
    CategoryResult,
    aggregate_categories,
    aggregate_category_groups,
)
from ..core.member_engine import member_buyer_share
from ..core.models import (
    ChildOrderRecord,
    CoreDailyRecord,
    InputBundle,
    Issue,
    PageData,
    ParentOrderRecord,
    ProductRecord,
    RunManifest,
    RunStatus,
    Severity,
    SkuMapping,
)
from ..core.shopping_card_engine import ShoppingCardResult, calculate_shopping_card
from ..core.sku_engine import SkuResult, amount_share_totals, calculate_skus
from ..core.validations import validate_amount_balance, validate_unique_ids
from .business_treatments import approved_treatments
from .input_discovery import discover_inputs
from .pending_issues import business_issue_policy, reconciliation_issue, unmapped_issues
from .result_service import RunResult, status_from_issues
from .run_context import create_run_context

PACKAGE_ROOT = Path(__file__).resolve().parents[3]
CONFIG_ROOT = Path(os.environ.get("BIORE_CONFIG_ROOT", str(PACKAGE_ROOT / "config")))


@dataclass(frozen=True)
class PreflightResult:
    bundle: InputBundle
    core: CoreDailyRecord
    products: list[ProductRecord]
    children: list[ChildOrderRecord]
    parents: list[ParentOrderRecord]
    shopping: ShoppingCardResult
    category_results: dict[str, CategoryResult]
    category_details: dict[str, CategoryResult]
    category_groups: dict[str, set[str]]
    sku_rows: list[SkuResult]
    sku_mappings: list[SkuMapping]
    business_records: list[dict[str, Any]]
    quarantined_codes: set[str]
    quarantined_barcodes: set[str]
    issues: list[Issue]


def _configure_logging(path: Path) -> logging.Logger:
    logger = logging.getLogger(f"biore_daily_report.{path.parent.name}")
    logger.handlers.clear()
    logger.setLevel(logging.INFO)
    handler = logging.FileHandler(path, encoding="utf-8")
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
    logger.addHandler(handler)
    return logger


def _file_hash(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _known_warnings() -> list[Issue]:
    return [
        Issue(
            code="SUNSCREEN_SMALL_BLUE_SPRAY_UNIT_PRICE_COLUMN_MISSING",
            severity=Severity.WARNING,
            message="模板没有“小蓝喷（防水防汗）”单价列，保持模板结构",
            location="防晒单价区",
        ),
    ]


def _describe_unmapped_codes(children: list[ChildOrderRecord], unmapped: set[str]) -> str:
    descriptions: list[str] = []
    for code in sorted(unmapped):
        rows = [row for row in children if row.merchant_code == code]
        quantity = sum((row.quantity for row in rows), Decimal("0"))
        amount = sum((row.buyer_payable_amount for row in rows), Decimal("0"))
        title = next((row.product_title for row in rows if row.product_title), "")
        product_ids = sorted({row.product_id for row in rows if row.product_id})
        source_rows = [row.source.row for row in rows if row.source.row is not None]
        row_range = f"源行{min(source_rows)}-{max(source_rows)}" if source_rows else "源行未知"
        descriptions.append(
            f"{code}（{len(rows)}行，购买数量{quantity}，买家应付{amount}，"
            f"商品ID{'/'.join(product_ids) or '未知'}，{row_range}，示例：{title}）"
        )
    return "；".join(descriptions)


def _fan_basis_issue(template: Path, report_date: date, pages: PageData) -> Issue | None:
    workbook = load_workbook(template, read_only=True, data_only=True)
    try:
        sheet = workbook["粉丝&会员"]
        row = _find_openpyxl_date_row(sheet, report_date - timedelta(days=1))
        saved = sheet.cell(row, 5).value
        if saved in (None, "") or Decimal(str(saved)) == Decimal(pages.previous_total_fans):
            return None
        return reconciliation_issue(
            "FAN_PREVIOUS_BASIS_DIFFERENCE",
            f"前日已发布粉丝数={saved}，页面按本日粉丝及净增反推前日={pages.previous_total_fans}；"
            f"保留前日已发布值，本日净增按前后累计之差计算，页面净增={pages.net_fans}，待核对。",
            "粉丝前日依据",
            [
                {"file": template.name, "sheet": "粉丝&会员", "row": row},
                {"file": "页面采集", "sheet": "P2"},
            ],
        )
    finally:
        workbook.close()


def _preflight(
    report_date: date, template: Path, input_dir: Path, page_input: Path | None
) -> PreflightResult:
    if os.getenv("P1_MODE") == "core":
        required_configs = {
            "sku_mapping_adjustments.yaml": ("approved", "overrides", "additions"),
            "approved_business_treatments.yaml": ("gift_rules", "combo_rules"),
            "legacy_formula_repairs.yaml": ("historical_live_source_guard", "sku", "member"),
        }
        for filename, sections in required_configs.items():
            path = CONFIG_ROOT / filename
            if not path.is_file():
                raise ValueError(f"缺少受控报表配置 {filename}，请维护人员核对 BIORE_CONFIG_ROOT")
            settings = yaml.safe_load(path.read_text(encoding="utf-8"))
            if not isinstance(settings, dict) or any(key not in settings for key in sections):
                raise ValueError(f"受控报表配置 {filename} 缺少已登记规则")
            if filename == "sku_mapping_adjustments.yaml" and settings["approved"] is not True:
                raise ValueError(f"受控报表配置 {filename} 的商品映射尚未批准")
    issues = validate_template(template, CONFIG_ROOT / "template_contract.yaml")
    bundle = discover_inputs(input_dir, template, CONFIG_ROOT / "input_contracts.yaml")
    core = read_core_daily(bundle.i1_core_daily, report_date)
    metric_policy = business_issue_policy().get("missing_daily_metric", {})
    for metric in ("加购人数", "加购件数", "商品收藏买家数", "支付转化率", "客单价"):
        if core.normalized_fields.get(metric) is None:
            issues.append(
                Issue(
                    code="DAILY_METRIC_MISSING",
                    severity=Severity.WARNING,
                    message=f"{metric}缺少来源数值，当日日报留空，待补录。",
                    source=core.source,
                    pending={
                        "kind": "missing_daily_metric",
                        "key": metric,
                        "label": metric_policy["label"],
                        "amount": "0",
                        "quantity": "0",
                        "sources": [core.source.model_dump(mode="json")],
                        "required_before_next": False,
                        "affected_outputs": metric_policy["affected_outputs"],
                        "next_report_basis": metric_policy["next_report_basis"],
                        "action": metric_policy["action"],
                    },
                )
            )
    products = read_item_rank(bundle.i2_item_rank, report_date)
    children = read_child_orders(bundle.i3_child_orders, report_date)
    parents = read_parent_orders(bundle.i4_parent_orders, report_date)
    adjustments_path = CONFIG_ROOT / "sku_mapping_adjustments.yaml"
    mappings = read_sku_mappings(template, adjustments_path)
    excluded_product_ids = read_excluded_product_ids(template, adjustments_path)
    issues.extend(validate_unique_ids((row.child_order_id for row in children), "I3"))
    issues.extend(validate_unique_ids((row.order_id for row in parents), "I4"))
    sku_rows, unmapped = calculate_skus(children, mappings, excluded_product_ids)
    in_scope_children = [row for row in children if row.product_id not in excluded_product_ids]
    business_conflicts: dict[str, str] = {}
    gifts, duplicate_amounts, business_records = approved_treatments(
        CONFIG_ROOT / "approved_business_treatments.yaml",
        report_date,
        in_scope_children,
        mappings,
        unmapped,
        conflicts=business_conflicts,
    )
    used_codes = {row.merchant_code for row in in_scope_children if row.merchant_code}
    split_errors = {
        code: share
        for code, share in amount_share_totals(mappings, used_codes).items()
        if code not in gifts and code not in duplicate_amounts and code not in unmapped
        if abs(share - Decimal("1")) > Decimal("0.000001")
    }
    quarantined_codes = set(split_errors) | set(business_conflicts)
    quarantined_barcodes = {
        mapping.barcode
        for mapping in mappings
        if quarantined_codes & {mapping.primary_code, mapping.fallback_code}
    }
    if quarantined_codes:
        sku_rows, _ = calculate_skus(
            [row for row in children if row.merchant_code not in quarantined_codes],
            mappings,
            excluded_product_ids,
        )
    reference_policy = business_issue_policy()["reference_difference"]
    reference_checks = (
        yaml.safe_load((CONFIG_ROOT / "reference_comparisons.yaml").read_text(encoding="utf-8"))
        or {}
    )
    for check in reference_checks.get("sku_daily", []):
        if str(check["date"]) != report_date.isoformat():
            continue
        barcode = str(check["barcode"])
        if barcode in quarantined_barcodes or any(
            mapping.category == check.get("category") and mapping.barcode in quarantined_barcodes
            for mapping in mappings
        ):
            continue  # The corresponding SKU is intentionally incomplete and already pending.
        total = sum((item.quantity for item in sku_rows if item.barcode == barcode), Decimal("0"))
        business = Decimal(str(check["business_quantity"]))
        amount_detail = ""
        if check.get("category") and check.get("business_amount") is not None:
            actual_amount = sum(
                (item.amount for item in sku_rows if item.category == check["category"]),
                Decimal("0"),
            )
            reference_amount = Decimal(str(check["business_amount"]))
            if abs(actual_amount - reference_amount) > Decimal("0.01"):
                amount_detail = (
                    f"品类{check['category']}业务表 {reference_amount} 元，"
                    f"归档订单计算 {actual_amount} 元。"
                )
        if total == business and not amount_detail:
            continue
        issues.append(
            Issue(
                code="BUSINESS_REFERENCE_DIFFERENCE",
                severity=Severity.WARNING,
                message=(
                    f"SKU {barcode}：业务表 {business} 件，归档订单计算 {total} 件；"
                    f"{amount_detail}当前按归档订单输出。依据：{check['source']}，"
                    f"SHA256 {check['source_sha256']}。"
                ),
                pending={
                    "kind": "reference_difference",
                    "key": barcode,
                    "label": reference_policy["label"],
                    "amount": "0",
                    "quantity": str(total),
                    "sources": [],
                    "required_before_next": False,
                    "affected_outputs": reference_policy["affected_outputs"],
                    "next_report_basis": reference_policy["next_report_basis"],
                    "action": reference_policy["action"],
                },
            )
        )
    unresolved = (unmapped | quarantined_codes) - gifts
    source_sku_amount = sum((row.buyer_payable_amount for row in in_scope_children), Decimal("0"))
    calculated_sku_amount = sum((row.amount for row in sku_rows), Decimal("0"))
    # Reconcile every source yuan: allocated + explicitly pending = source.
    # Unrelated rounding, duplication or bad configured shares remain errors.
    allow_unmapped = business_issue_policy()["unmapped_sku"].get("enabled") is True
    pending_amount = (
        sum(
            (
                row.buyer_payable_amount
                for row in in_scope_children
                if row.merchant_code in unresolved
            ),
            Decimal("0"),
        )
        if allow_unmapped
        else Decimal("0")
    )
    issues.extend(
        validate_amount_balance(
            source_sku_amount,
            calculated_sku_amount
            - sum(duplicate_amounts.values(), Decimal("0"))
            + pending_amount
            + sum(
                (
                    row.buyer_payable_amount
                    for row in in_scope_children
                    if row.merchant_code in gifts
                ),
                Decimal("0"),
            ),
            code="SKU_SPLIT_AMOUNT_MISMATCH",
        )
    )
    issues.extend(unmapped_issues(in_scope_children, unresolved, split_errors, business_conflicts))
    for record in business_records:
        issues.append(
            Issue(
                code="APPROVED_BUSINESS_TREATMENT",
                severity=Severity.INFO,
                message=(
                    f"商家编码 {record['code']}：{record['explanation']}；"
                    f"买家应付去重金额 {record['payable']} 元，"
                    f"展示金额 {record['display']} 元。依据：{record['evidence']}"
                ),
            )
        )
    product_amount = sum((row.payment_amount for row in products), Decimal("0"))
    if abs(core.payment_amount - product_amount) > Decimal("0.01"):
        issues.append(
            reconciliation_issue(
                "I1_I2_PAYMENT_AMOUNT_MISMATCH",
                f"店铺支付金额={core.payment_amount}元，商品明细合计={product_amount}元，"
                f"差额={core.payment_amount - product_amount}元；日报和明细保留各自来源，待核对。",
                "支付金额",
                [{"file": bundle.i1_core_daily.name}, {"file": bundle.i2_item_rank.name}],
            )
        )
    product_items = sum(row.payment_items for row in products)
    if product_items != core.payment_items:
        issues.append(
            reconciliation_issue(
                "I1_I2_PAYMENT_ITEMS_MISMATCH",
                f"店铺支付件数={core.payment_items}，商品明细合计={product_items}，"
                f"差额={core.payment_items - product_items}；日报和明细保留各自来源，待核对。",
                "支付件数",
                [{"file": bundle.i1_core_daily.name}, {"file": bundle.i2_item_rank.name}],
            )
        )
    business_rules = yaml.safe_load(
        (CONFIG_ROOT / "business_rules.yaml").read_text(encoding="utf-8")
    )
    groups = {name: set(values) for name, values in business_rules["category_groups"].items()}
    raw_details = aggregate_categories(sku_rows)
    category_details = {
        category: raw_details.get(category, CategoryResult(category, Decimal("0"), Decimal("0")))
        for categories in groups.values()
        for category in categories
    }
    category_results, _ = aggregate_category_groups(sku_rows, groups)
    patterns = business_rules["shopping_card"]["amount_patterns"]
    shopping = calculate_shopping_card(parents, patterns)
    pages = read_page_input(page_input, report_date) if page_input else None
    if pages is not None:
        if fan_issue := _fan_basis_issue(template, report_date, pages):
            issues.append(fan_issue)
        issues.extend(
            Issue(
                code="PAGE_METRIC_PENDING",
                severity=Severity.WARNING,
                message=(
                    f"{item['label']}来源缺失或数值异常"
                    f"（{item.get('reason', '待核实')}），本期留空，待补录"
                ),
                location=f"{report_date.isoformat()} {item['field']}",
            )
            for item in pages.pending_metrics
        )
        if pages.all_pv is not None and pages.pc_pv + pages.wireless_pv != pages.all_pv:
            issues.append(
                reconciliation_issue(
                    "TRAFFIC_PV_RECONCILIATION_FAILED",
                    f"PC浏览量={pages.pc_pv}，无线浏览量={pages.wireless_pv}，"
                    f"所有终端浏览量={pages.all_pv}；日报按PC与无线相加，来源差异待核对。",
                    "浏览量",
                    [{"file": page_input.name if page_input else "页面采集", "sheet": "P1"}],
                )
            )
        member_pairs = {
            "会员规模": (core.member_total, pages.member_total),
            "新增会员": (core.new_members, pages.new_members),
            "活跃会员": (core.active_members, pages.active_members),
            "会员成交人数": (core.member_buyers, pages.member_buyers),
        }
        for name, (file_value, page_value) in member_pairs.items():
            if file_value is not None and file_value != page_value:
                issues.append(
                    reconciliation_issue(
                        "MEMBER_SOURCE_DIFFERENCE",
                        f"{name}：I1={file_value}，页面={page_value}；日报按I1写入，待核对。",
                        name,
                        [
                            {"file": bundle.i1_core_daily.name},
                            {"file": page_input.name if page_input else "页面采集"},
                        ],
                    )
                )
    for code, positions in template_duplicate_skus(template).items():
        quantity = sum((r.quantity for r in sku_rows if r.barcode == code), Decimal("0"))
        policy = business_issue_policy()["duplicate_sku"]
        issues.append(
            Issue(
                code="DUPLICATE_SKU_DISPLAY_ROWS",
                severity=Severity.WARNING,
                message=(
                    f"SKU编码 {code} 在模板第 {positions} 行重复。"
                    + (
                        "本日无该SKU销量，各行记0，不影响本日汇总。"
                        if quantity == 0
                        else f"本日该SKU数量 {quantity}，重复行销量暂留空，"
                        "避免重复计入累计；其他数据继续生成。"
                    )
                ),
                pending={
                    "kind": "duplicate_sku",
                    "key": code,
                    "label": policy["label"],
                    "required_before_next": False,
                    "affected_outputs": policy["affected_outputs"],
                    "next_report_basis": policy["next_report_basis"],
                    "action": policy["action"],
                    "sources": [
                        {"file": template.name, "sheet": "SKU销售明细", "row": r} for r in positions
                    ],
                },
            )
        )
    return PreflightResult(
        bundle=bundle,
        core=core,
        products=products,
        children=children,
        parents=parents,
        shopping=shopping,
        category_results=category_results,
        category_details=category_details,
        category_groups=groups,
        sku_rows=sku_rows,
        sku_mappings=mappings,
        business_records=business_records,
        quarantined_codes=quarantined_codes,
        quarantined_barcodes=quarantined_barcodes,
        issues=issues,
    )


def validate_run(
    report_date: date, template: Path, input_dir: Path, page_input: Path | None = None
) -> list[Issue]:
    return _preflight(report_date, template, input_dir, page_input).issues


def _find_openpyxl_date_row(worksheet: object, report_date: date) -> int:
    for row in range(1, worksheet.max_row + 1):  # type: ignore[attr-defined]
        value = worksheet.cell(row, 1).value  # type: ignore[attr-defined]
        if excel_value_to_date(value) == report_date:
            return row
    raise ValueError(f"{worksheet.title} 未找到 {report_date.isoformat()}")  # type: ignore[attr-defined]


def _validate_sku_calculation(workbook: Any, expected: list[SkuResult]) -> list[Issue]:
    totals: dict[str, list[Decimal]] = {}
    actual: dict[str, list[Decimal]] = {}
    for item in expected:
        target = totals.setdefault(item.barcode, [Decimal("0"), Decimal("0")])
        target[0] += item.quantity
        target[1] += item.amount
    for cells in workbook["数据源-单品计算"].iter_rows(min_row=7, values_only=True):
        barcode = str(cells[10] or "").strip()
        if barcode not in totals:
            continue
        target = actual.setdefault(barcode, [Decimal("0"), Decimal("0")])
        for index, column in enumerate((16, 17)):
            value = cells[column]
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                target[index] += Decimal(str(value))
    problems = []
    for barcode, values in totals.items():
        observed = actual.get(barcode, [Decimal("0"), Decimal("0")])
        if any(
            abs(left - right) > Decimal("0.01")
            for left, right in zip(values, observed, strict=True)
        ):
            problems.append(
                Issue(
                    code="SKU_WORKBOOK_CALCULATION_MISMATCH",
                    severity=Severity.ERROR,
                    message=(
                        f"条码{barcode}的数量/金额与订单映射计算不一致："
                        f"应为{values[0]}/{values[1]}，实际{observed[0]}/{observed[1]}"
                    ),
                    location="数据源-单品计算!Q:R",
                )
            )
    return problems


def _validate_store_page_values(
    worksheet: Any,
    report_date: date,
    pages: PageData,
) -> list[Issue]:
    row = _find_openpyxl_date_row(worksheet, report_date)
    headers = [
        str(worksheet.cell(1, col).value or "").strip()
        for col in range(1, worksheet.max_column + 1)
    ]
    issues = []
    for field, column in page_store_columns(headers).items():
        expected = getattr(pages, field)
        if expected is None:  # Legacy XLSX supplementation may omit these new fields.
            continue
        cell = worksheet.cell(row, column)
        try:
            matches = cell.value is not None and Decimal(str(cell.value)) == Decimal(expected)
        except Exception:
            matches = False
        if not matches:
            issues.append(
                Issue(
                    code="STORE_PAGE_VALUE_MISMATCH",
                    severity=Severity.ERROR,
                    message=f"{headers[column - 1]}期望 {expected}，实际 {cell.value}",
                    location=f"数据源-店铺!{cell.coordinate}",
                )
            )
    return issues


def _validate_output(
    path: Path,
    template: Path,
    report_date: date,
    core: CoreDailyRecord,
    pages: PageData,
    products: list[ProductRecord],
    children: list[ChildOrderRecord],
    shopping: ShoppingCardResult,
    category_results: dict[str, CategoryResult],
    category_details: dict[str, CategoryResult],
    category_groups: dict[str, set[str]],
    *,
    sku_rows: list[SkuResult] | None = None,
    quarantined_codes: set[str] | None = None,
    quarantined_barcodes: set[str] | None = None,
) -> list[Issue]:
    issues = (
        audit_formula_references(path)
        + audit_calculated_formula_errors(path, template)
        + verify_ap_formulas(path)
        + audit_formula_preservation(
            template, path, report_date, require_missing_member_repairs=True
        )
    )
    from biore_daily_report.adapters.excel.display_errors import defer_display_errors

    issues = defer_display_errors(
        path, template, issues, CONFIG_ROOT / "deferred_template_formulas.yaml"
    )
    try:
        validate_formula_caches(path)
    except Exception as exc:
        issues.append(
            Issue(
                code="FORMULA_CACHE_INVALID",
                severity=Severity.ERROR,
                message=f"公式结果缓存未通过校验：{exc}",
            )
        )
    workbook = load_workbook(path, read_only=True, data_only=True)
    try:
        issues.extend(_validate_store_page_values(workbook["数据源-店铺"], report_date, pages))
        daily = workbook["日報"]
        daily_row = _find_openpyxl_date_row(daily, report_date)
        expectations = {
            4: pages.pc_uv + pages.wireless_uv,
            5: pages.pc_uv,
            6: pages.wireless_uv,
            7: pages.pc_pv + pages.wireless_pv,
            8: pages.pc_pv,
            9: pages.wireless_pv,
            14: core.payment_parent_orders,
            15: core.payment_items,
            16: core.payment_amount,
            17: shopping.principal_amount,
            18: shopping.item_quantity,
            19: core.followers,
            46: core.payment_buyers,
        }
        for column, name in {
            47: "加购人数",
            48: "加购件数",
            49: "商品收藏买家数",
            50: "支付转化率",
            51: "客单价",
        }.items():
            value = core.normalized_fields.get(name)
            if value is not None:
                expectations[column] = value
        if core.payment_parent_orders:
            expectations[21] = core.payment_amount / core.payment_parent_orders
        for column, expected in expectations.items():
            actual = daily.cell(daily_row, column).value
            try:
                matches = abs(Decimal(str(actual)) - Decimal(str(expected))) <= Decimal("0.01")
            except Exception:
                matches = False
            if not matches:
                issues.append(
                    Issue(
                        code="OUTPUT_VALUE_MISMATCH",
                        severity=Severity.ERROR,
                        message=f"期望 {expected}，实际 {actual}",
                        location=f"日報!{daily.cell(daily_row, column).coordinate}",
                    )
                )
        member = workbook["粉丝&会员"]
        member_row = _find_openpyxl_date_row(member, report_date)
        member_expectations = {
            4: core.payment_amount,
            5: pages.total_fans,
            6: pages.new_fans,
            7: pages.total_fans
            - Decimal(
                str(
                    member.cell(
                        _find_openpyxl_date_row(member, report_date - timedelta(days=1)), 5
                    ).value
                )
            ),
            10: core.member_total,
            11: core.new_members,
            12: core.active_members,
            13: core.member_gmv,
            14: core.member_buyers,
            15: pages.member_aov,
            19: pages.old_coupon_claims,
            20: pages.old_coupon_gmv,
            21: pages.new_coupon_claims,
            22: pages.new_coupon_gmv,
        }
        for column, expected in member_expectations.items():
            actual = member.cell(member_row, column).value
            try:
                matches = (
                    actual in (None, "")
                    if expected is None
                    else (abs(Decimal(str(actual)) - Decimal(str(expected))) <= Decimal("0.01"))
                )
            except Exception:
                matches = False
            if not matches:
                issues.append(
                    Issue(
                        code="OUTPUT_VALUE_MISMATCH",
                        severity=Severity.ERROR,
                        message=f"期望 {expected}，实际 {actual}",
                        location=f"粉丝&会员!{member.cell(member_row, column).coordinate}",
                    )
                )
        expected_share = member_buyer_share(core.member_buyers or 0, core.payment_buyers)
        actual_share = member.cell(member_row, 18).value
        share_matches = (
            actual_share in (None, "")
            if expected_share is None
            else (
                isinstance(actual_share, (int, float))
                and abs(Decimal(str(actual_share)) - expected_share) <= Decimal("0.00000001")
            )
        )
        if not share_matches:
            issues.append(
                Issue(
                    code="MEMBER_BUYER_SHARE_MISMATCH",
                    severity=Severity.ERROR,
                    message=f"R列应为会员成交人数/全店支付买家数：{expected_share}，实际{actual_share}",
                    location=f"粉丝&会员!R{member_row}",
                )
            )
        sales = workbook["销售明细"]
        populated_sales_rows = [
            row
            for row in sales.iter_rows(min_row=2, values_only=True)
            if any(value not in (None, "") for value in row[:12])
        ]
        sales_rows = [
            row for row in populated_sales_rows if excel_value_to_date(row[0]) == report_date
        ]
        sales_headers = [sales.cell(1, col).value for col in range(1, 39)]
        if not products or sales_headers != products[0].raw_headers:
            issues.append(
                Issue(
                    code="SALES_DETAIL_HEADER_MISMATCH",
                    severity=Severity.ERROR,
                    message="销售明细表头与原始38字段不一致",
                    location="销售明细!1:1",
                )
            )
        if len(sales_rows) != len(products):
            issues.append(
                Issue(
                    code="SALES_DETAIL_ROW_COUNT_MISMATCH",
                    severity=Severity.ERROR,
                    message=f"期望 {len(products)} 行，实际 {len(sales_rows)} 行",
                    location="销售明细",
                )
            )
        amount_index = sales_headers.index("支付金额") if "支付金额" in sales_headers else 21
        sales_amount = sum(
            (Decimal(str(row[amount_index] or 0)) for row in sales_rows), Decimal("0")
        )
        expected_sales_amount = sum((row.payment_amount for row in products), Decimal("0"))
        if abs(sales_amount - expected_sales_amount) > Decimal("0.01"):
            issues.append(
                Issue(
                    code="SALES_DETAIL_AMOUNT_MISMATCH",
                    severity=Severity.ERROR,
                    message=f"期望 {expected_sales_amount}，实际 {sales_amount}",
                    location="销售明细!支付金额",
                )
            )
        for actual_row, product in zip(sales_rows, products, strict=False):
            expected_row = _sales_row(product)
            for index, expected_value in enumerate(expected_row):
                value = actual_row[index] if index < len(actual_row) else None
                if index == 0:
                    matches = excel_value_to_date(value) == report_date
                elif isinstance(expected_value, (int, float)) and not isinstance(
                    expected_value, bool
                ):
                    try:
                        matches = abs(
                            Decimal(str(value)) - Decimal(str(expected_value))
                        ) <= Decimal("0.000001")
                    except Exception:
                        matches = False
                else:
                    matches = value == expected_value or (value is None and expected_value == "")
                if not matches:
                    issues.append(
                        Issue(
                            code="SALES_DETAIL_FIELD_MISMATCH",
                            severity=Severity.ERROR,
                            message=(
                                f"商品 {product.product_id} 字段 "
                                f"{sales_headers[index]} 与来源不一致"
                            ),
                            location=f"销售明细 第{index + 1}列",
                        )
                    )
                    break
        orders = workbook["数据源-订单"]
        if sku_rows is not None:
            issues.extend(_validate_sku_calculation(workbook, sku_rows))
            sku_sheet = workbook["SKU销售明细"]
            dates = [
                index
                for index, cell in enumerate(sku_sheet[1], start=1)
                if excel_value_to_date(cell.value) == report_date
            ]
            if len(dates) != 1:
                issues.append(
                    Issue(
                        code="SKU_DATE_MISSING", severity=Severity.ERROR, message="SKU日期列不唯一"
                    )
                )
            else:
                expected_skus: dict[str, Decimal] = {}
                for item in sku_rows:
                    expected_skus[item.barcode] = (
                        expected_skus.get(item.barcode, Decimal("0")) + item.quantity
                    )
                duplicate_codes = duplicate_sku_rows(workbook)
                for sku_values in sku_sheet.iter_rows(min_row=2, values_only=True):
                    if len(sku_values) < dates[0] or sku_values[5] in (None, ""):
                        continue
                    code = str(sku_values[5]).strip()
                    if (
                        not sku_active(workbook, code, report_date)
                        or code in (quarantined_barcodes or set())
                        or (code in duplicate_codes and expected_skus.get(code, Decimal("0")) != 0)
                    ):
                        valid = sku_values[dates[0] - 1] in (None, "")
                    else:
                        try:
                            valid = Decimal(str(sku_values[dates[0] - 1])) == expected_skus.get(
                                code, Decimal("0")
                            )
                        except Exception:
                            valid = False
                    if not valid:
                        issues.append(
                            Issue(
                                code="SKU_DAY_VALUE_MISMATCH",
                                severity=Severity.ERROR,
                                message=f"SKU {code} 当日销量与订单计算不一致",
                            )
                        )
        populated_order_rows = [
            row
            for row in orders.iter_rows(min_row=2, values_only=True)
            if any(value not in (None, "") for value in row[:35])
        ]
        stale_order_rows = [
            row for row in populated_order_rows if excel_value_to_date(row[17]) != report_date
        ]
        if stale_order_rows:
            issues.append(
                Issue(
                    code="ORDER_SOURCE_STALE_DATE",
                    severity=Severity.ERROR,
                    message=f"存在 {len(stale_order_rows)} 行非报告日订单源数据",
                    location="数据源-订单!R:R",
                )
            )
        order_rows = [
            row for row in populated_order_rows if excel_value_to_date(row[17]) == report_date
        ]
        if len(order_rows) != len(children):
            issues.append(
                Issue(
                    code="ORDER_SOURCE_ROW_COUNT_MISMATCH",
                    severity=Severity.ERROR,
                    message=f"期望 {len(children)} 行，实际 {len(order_rows)} 行",
                    location="数据源-订单",
                )
            )
        identifier_mismatches: list[str] = []
        for row_number, (output_row, child) in enumerate(
            zip(order_rows, children, strict=False), start=2
        ):
            identifier_expectations = (
                (0, "子订单编号", child.child_order_id),
                (1, "主订单编号", child.parent_order_id),
                (10, "商家编码", child.merchant_code),
                (19, "商品ID", child.product_id),
            )
            for column, label, expected in identifier_expectations:
                actual = output_row[column]
                if not isinstance(actual, str) or actual != expected:
                    identifier_mismatches.append(
                        f"{label}{row_number}: 期望 {expected!r}，实际 {actual!r}"
                    )
        if identifier_mismatches:
            issues.append(
                Issue(
                    code="ORDER_SOURCE_IDENTIFIER_MISMATCH",
                    severity=Severity.ERROR,
                    message=(
                        f"存在 {len(identifier_mismatches)} 个非文本或逐位不一致的标识；"
                        f"首项 {identifier_mismatches[0]}"
                    ),
                    location="数据源-订单!A:B,K:K,T:T",
                )
            )
        order_quantity = sum((Decimal(str(row[4] or 0)) for row in order_rows), Decimal("0"))
        expected_order_quantity = sum((child.quantity for child in children), Decimal("0"))
        if order_quantity != expected_order_quantity:
            issues.append(
                Issue(
                    code="ORDER_SOURCE_QUANTITY_MISMATCH",
                    severity=Severity.ERROR,
                    message=f"期望 {expected_order_quantity}，实际 {order_quantity}",
                    location="数据源-订单!E:E",
                )
            )
        order_amount = sum((Decimal(str(row[12] or 0)) for row in order_rows), Decimal("0"))
        expected_order_amount = sum(
            (child.buyer_payable_amount for child in children), Decimal("0")
        )
        if abs(order_amount - expected_order_amount) > Decimal("0.01"):
            issues.append(
                Issue(
                    code="ORDER_SOURCE_AMOUNT_MISMATCH",
                    severity=Severity.ERROR,
                    message=f"期望 {expected_order_amount}，实际 {order_amount}",
                    location="数据源-订单!M:M",
                )
            )
        invalid_helper_rows = [
            index
            for index, row in enumerate(order_rows, start=1)
            if (row[10] in (quarantined_codes or set()) and row[35] not in (None, ""))
            or (
                row[10] not in (quarantined_codes or set())
                and excel_value_to_date(row[35]) != report_date
            )
        ]
        if invalid_helper_rows:
            issues.append(
                Issue(
                    code="ORDER_HELPER_DATE_INVALID",
                    severity=Severity.ERROR,
                    message=f"AJ辅助日期存在 {len(invalid_helper_rows)} 行空值或错日期",
                    location="数据源-订单!AJ:AJ",
                )
            )
        for sheet_name in ("防晒", "卸妆", "洁面"):
            worksheet = workbook[sheet_name]
            row = _find_openpyxl_date_row(worksheet, report_date)
            actual = Decimal(str(worksheet.cell(row, 5).value))
            category_result = category_results[sheet_name]
            expected = category_result.amount
            if abs(actual - expected) > Decimal("0.01"):
                issues.append(
                    Issue(
                        code="CATEGORY_AMOUNT_MISMATCH",
                        severity=Severity.ERROR,
                        message=f"期望 {expected}，实际 {actual}",
                        location=f"{sheet_name}!E{row}",
                    )
                )
            header_values = [
                str(worksheet.cell(3, column).value or "").strip()
                for column in range(1, worksheet.max_column + 1)
            ]
            ttl_header_values = [
                str(worksheet.cell(2, column).value or "").strip()
                for column in range(1, worksheet.max_column + 1)
            ]
            ttl_quantity_column, ttl_aov_column = category_ttl_columns(ttl_header_values)
            ttl_quantity_actual = worksheet.cell(row, ttl_quantity_column).value
            try:
                ttl_quantity_matches = abs(
                    Decimal(str(ttl_quantity_actual)) - category_result.quantity
                ) <= Decimal("0.01")
            except Exception:
                ttl_quantity_matches = False
            if not ttl_quantity_matches:
                issues.append(
                    Issue(
                        code="CATEGORY_TTL_QUANTITY_MISMATCH",
                        severity=Severity.ERROR,
                        message=(
                            f"销售只数TTL期望 {category_result.quantity}，"
                            f"实际 {ttl_quantity_actual}"
                        ),
                        location=(
                            f"{sheet_name}!{worksheet.cell(row, ttl_quantity_column).coordinate}"
                        ),
                    )
                )
            ttl_aov_actual = worksheet.cell(row, ttl_aov_column).value
            if category_result.quantity == 0:
                ttl_aov_matches = ttl_aov_actual in (None, "")
                ttl_aov_expected: Decimal | str = "空白"
            else:
                ttl_aov_expected = category_result.amount / category_result.quantity
                try:
                    ttl_aov_matches = abs(
                        Decimal(str(ttl_aov_actual)) - ttl_aov_expected
                    ) <= Decimal("0.01")
                except Exception:
                    ttl_aov_matches = False
            if not ttl_aov_matches:
                issues.append(
                    Issue(
                        code="CATEGORY_TTL_AOV_MISMATCH",
                        severity=Severity.ERROR,
                        message=f"客单价TTL期望 {ttl_aov_expected}，实际 {ttl_aov_actual}",
                        location=(f"{sheet_name}!{worksheet.cell(row, ttl_aov_column).coordinate}"),
                    )
                )
            column_pairs = category_output_columns(header_values, category_groups[sheet_name])
            for category in category_groups[sheet_name]:
                detail = category_details[category]
                amount_column, quantity_column = column_pairs[category]
                checks = (
                    ("金额", amount_column, detail.amount),
                    ("数量", quantity_column, detail.quantity),
                )
                for metric, column, detail_expected in checks:
                    detail_actual = Decimal(str(worksheet.cell(row, column).value or 0))
                    if abs(detail_actual - detail_expected) > Decimal("0.01"):
                        issues.append(
                            Issue(
                                code="CATEGORY_DETAIL_MISMATCH",
                                severity=Severity.ERROR,
                                message=(
                                    f"{category}{metric}期望 {detail_expected}，"
                                    f"实际 {detail_actual}"
                                ),
                                location=f"{sheet_name}!{worksheet.cell(row, column).coordinate}",
                            )
                        )
    finally:
        workbook.close()
    return issues


def run_pipeline(
    report_date: date,
    template: Path,
    input_dir: Path,
    output_root: Path,
    page_input: Path | None = None,
    *,
    browser_access: BrowserAccess | None = None,
    acquisition_manifest: Path | None = None,
) -> RunResult:
    context = create_run_context(report_date, output_root)
    logger = _configure_logging(context.log_path)
    manifest = RunManifest(
        run_id=context.run_id,
        report_date=report_date,
        started_at=context.started_at,
        status=RunStatus.FAILED,
        inputs={},
    )
    issues: list[Issue] = []
    try:
        logger.info("开始输入校验")
        preflight = _preflight(report_date, template, input_dir, page_input)
        issues = preflight.issues
        bundle = preflight.bundle
        core = preflight.core
        products = preflight.products
        children = preflight.children
        parents = preflight.parents
        shopping = preflight.shopping
        category_results = preflight.category_results
        category_details = preflight.category_details
        category_groups = preflight.category_groups
        manifest.inputs = {
            "template": str(bundle.template),
            "I1": str(bundle.i1_core_daily),
            "I2": str(bundle.i2_item_rank),
            "I3": str(bundle.i3_child_orders),
            "I4": str(bundle.i4_parent_orders),
            "sku_mapping_adjustments": str(
                (CONFIG_ROOT / "sku_mapping_adjustments.yaml").resolve()
            ),
            "approved_business_treatments": str(
                (CONFIG_ROOT / "approved_business_treatments.yaml").resolve()
            ),
            "reference_comparisons": str((CONFIG_ROOT / "reference_comparisons.yaml").resolve()),
            "deferred_template_formulas": str(
                (CONFIG_ROOT / "deferred_template_formulas.yaml").resolve()
            ),
            "deferred_business_issues": str(
                (CONFIG_ROOT / "deferred_business_issues.yaml").resolve()
            ),
        }
        if page_input is not None:
            manifest.inputs["page_input"] = str(page_input.resolve())
        if acquisition_manifest is not None:
            manifest.inputs["acquisition_manifest"] = str(acquisition_manifest.resolve())
        manifest.input_hashes = {
            key: _file_hash(Path(value)) for key, value in manifest.inputs.items()
        }
        if any(issue.severity == Severity.ERROR for issue in issues):
            raise ValueError("输入门禁失败")
        if page_input:
            pages = read_page_input(page_input, report_date)
        else:
            from ..adapters.browser.collector import collect_page_data
            pages = collect_page_data(
                report_date, CONFIG_ROOT / "browser_selectors.yaml", context.evidence_dir,
                browser_access=browser_access,
            )
        if page_input is None and (fan_issue := _fan_basis_issue(template, report_date, pages)):
            issues.append(fan_issue)
        manifest.browser_snapshots = {
            snapshot.page_code: snapshot.screenshot or "" for snapshot in pages.snapshots
        }
        logger.info("复制模板")
        source_hash, _ = copy_template(template, context.report_path)
        logger.info("写入隐藏数据源与目标值")
        write_result = write_workbook(
            context.report_path,
            report_date,
            core,
            products,
            children,
            parents,
            pages,
            shopping,
            category_details,
            category_groups,
            pending_issues=[issue for issue in issues if issue.pending],
            sku_rows=preflight.sku_rows,
            business_records=preflight.business_records,
            quarantined_codes=preflight.quarantined_codes,
            quarantined_barcodes=preflight.quarantined_barcodes,
            sku_mappings=preflight.sku_mappings,
            sku_adjustments=CONFIG_ROOT / "sku_mapping_adjustments.yaml",
        )
        logger.info("AP修复数量=%s", len(write_result.repaired_formulas))
        logger.info("隔离进程全量重算并验证公式缓存")
        recalculation_engine = recalculate_workbook(context.report_path)
        manifest.spreadsheet_engine = {
            "kind": recalculation_engine.kind,
            "version": recalculation_engine.version,
            "executable": str(recalculation_engine.executable),
            "writer_kind": write_result.engine.kind,
            "writer_version": write_result.engine.version,
            "cached_formulas": str(recalculation_engine.cached_formulas),
        }
        if sha256_file(template) != source_hash:
            issues.append(
                Issue(
                    code="SOURCE_TEMPLATE_CHANGED",
                    severity=Severity.ERROR,
                    message="运行过程中源模板发生变化",
                )
            )
        issues.extend(
            _validate_output(
                context.report_path,
                template,
                report_date,
                core,
                pages,
                products,
                children,
                shopping,
                category_results,
                category_details,
                category_groups,
                sku_rows=preflight.sku_rows,
                quarantined_codes=preflight.quarantined_codes,
                quarantined_barcodes=preflight.quarantined_barcodes,
            )
        )
        issues.extend(_known_warnings())
    except Exception as exc:
        logger.exception("运行失败")
        issues.append(Issue(code="PIPELINE_FAILED", severity=Severity.ERROR, message=str(exc)))
    status = status_from_issues(issues)
    if status == RunStatus.FAILED and context.report_path.exists():
        failed_path = context.report_path.with_name(f"FAILED_{context.report_path.name}")
        context.report_path.replace(failed_path)
        report_path: Path | None = None
        manifest.output_files["failed_workbook"] = str(failed_path)
    else:
        report_path = context.report_path if context.report_path.exists() else None
        if report_path:
            manifest.output_files["report"] = str(report_path)
    manifest.status = status
    manifest.finished_at = datetime.now().astimezone()
    manifest.issues = issues
    try:
        write_exception_workbook(issues, context.exception_path)
        manifest.output_files["exceptions"] = str(context.exception_path)
        manifest.output_files["log"] = str(context.log_path)
        write_manifest(manifest, context.manifest_path)
    finally:
        for handler in logger.handlers[:]:
            logger.removeHandler(handler)
            handler.close()
    return RunResult(
        status=status,
        report_path=report_path,
        exception_path=context.exception_path,
        manifest_path=context.manifest_path,
        issues=tuple(issues),
    )
