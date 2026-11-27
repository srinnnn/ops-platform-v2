from __future__ import annotations

from decimal import Decimal
from pathlib import Path
from typing import Any

import yaml
from openpyxl import load_workbook

from ...core.models import SkuMapping, SourceRef
from .common import as_decimal, normalized_text


def _read_adjustment_config(config_path: Path) -> dict[str, Any]:
    if not config_path.exists():
        raise FileNotFoundError(f"SKU 映射调整文件不存在：{config_path}")
    config = yaml.safe_load(config_path.read_text(encoding="utf-8")) or {}
    if not isinstance(config, dict):
        raise ValueError(f"{config_path.name} 顶层必须是对象")
    return config


def _configured_excluded_product_ids(config_path: Path) -> set[str]:
    config = _read_adjustment_config(config_path)
    if config.get("approved", True) is not True:
        return set()
    product_ids: set[str] = set()
    for index, rule in enumerate(config.get("excluded_product_ids", [])):
        if not isinstance(rule, dict):
            raise ValueError(
                f"{config_path.name} excluded_product_ids[{index}] 必须是对象"
            )
        product_id = normalized_text(rule.get("product_id"))
        evidence = normalized_text(rule.get("evidence"))
        if not product_id or not evidence:
            raise ValueError(
                f"{config_path.name} excluded_product_ids[{index}] "
                "缺少 product_id 或 evidence"
            )
        product_ids.add(product_id)
    return product_ids


def read_excluded_product_ids(
    template: Path, adjustments_path: Path | None = None
) -> set[str]:
    workbook = load_workbook(template, read_only=True, data_only=True)
    try:
        worksheet = workbook["数据源-单品计算"]
        product_ids = {
            normalized_text(worksheet.cell(row=row, column=3).value)
            for row in range(1, 5)
            if normalized_text(worksheet.cell(row=row, column=3).value)
        }
        if adjustments_path is not None:
            product_ids.update(_configured_excluded_product_ids(adjustments_path))
        return product_ids
    finally:
        workbook.close()


def _mapping_from_config(
    values: dict[str, Any], config_path: Path, section: str, index: int
) -> SkuMapping:
    quantity_multiplier = Decimal(str(values.get("quantity_multiplier", 1)))
    amount_divisor = Decimal(str(values.get("amount_divisor", 1)))
    if quantity_multiplier <= 0 or amount_divisor <= 0:
        raise ValueError(f"{config_path.name} {section}[{index}] 的倍数和拆分系数必须大于 0")
    primary_code = normalized_text(values.get("primary_code"))
    fallback_code = normalized_text(values.get("fallback_code"))
    barcode = normalized_text(values.get("barcode"))
    category = normalized_text(values.get("category"))
    if not primary_code or not barcode or not category:
        raise ValueError(
            f"{config_path.name} {section}[{index}] 缺少 primary_code、barcode 或 category"
        )
    return SkuMapping(
        primary_code=primary_code,
        fallback_code=fallback_code or None,
        category=category,
        quantity_multiplier=quantity_multiplier,
        amount_divisor=amount_divisor,
        barcode=barcode,
        source=SourceRef(
            file=str(config_path.resolve()),
            sheet=section,
            row=index + 1,
            business_key=f"{primary_code}|{fallback_code}|{barcode}",
        ),
    )


def _apply_mapping_adjustments(
    mappings: list[SkuMapping], config_path: Path
) -> list[SkuMapping]:
    config = _read_adjustment_config(config_path)
    if config.get("approved", True) is not True:
        return list(mappings)
    adjusted = list(mappings)
    for index, rule in enumerate(config.get("overrides", [])):
        match = rule.get("match", {})
        code = normalized_text(match.get("code"))
        barcode = normalized_text(match.get("barcode"))
        matches = [
            position
            for position, mapping in enumerate(adjusted)
            if (not code or code in {mapping.primary_code, mapping.fallback_code})
            and (not barcode or barcode == mapping.barcode)
        ]
        if len(matches) != 1:
            message = (
                f"{config_path.name} overrides[{index}] 应唯一命中 1 条模板映射，"
                f"实际 {len(matches)} 条"
            )
            raise ValueError(
                message
            )
        position = matches[0]
        mapping = adjusted[position]
        updates: dict[str, Any] = {
            "source": SourceRef(
                file=str(config_path.resolve()),
                sheet="overrides",
                row=index + 1,
                business_key=f"{code}|{barcode}|template-row-{mapping.source.row}",
            )
        }
        for field in ("category", "quantity_multiplier", "amount_divisor", "barcode"):
            if field not in rule:
                continue
            value = rule[field]
            updates[field] = (
                Decimal(str(value)) if field in {"quantity_multiplier", "amount_divisor"} else value
            )
        candidate = mapping.model_copy(update=updates)
        if candidate.quantity_multiplier <= 0 or candidate.amount_divisor <= 0:
            raise ValueError(
                f"{config_path.name} overrides[{index}] 的倍数和拆分系数必须大于 0"
            )
        adjusted[position] = candidate
    for index, values in enumerate(config.get("additions", [])):
        addition = _mapping_from_config(values, config_path, "additions", index)
        duplicate = [
            mapping for mapping in adjusted if
            addition.barcode == mapping.barcode
            and addition.primary_code == mapping.primary_code
            and addition.fallback_code == mapping.fallback_code
        ]
        if duplicate:
            # An earlier generated workbook may already contain this reviewed addition.
            if (len(duplicate) == 1 and duplicate[0].source.business_key.endswith("|biore-addition")
                and duplicate[0].category == addition.category
                and duplicate[0].quantity_multiplier == addition.quantity_multiplier
                and duplicate[0].amount_divisor == addition.amount_divisor):
                continue
            raise ValueError(
                f"{config_path.name} additions[{index}] 与现有映射重复：{addition.primary_code}"
            )
        adjusted.append(addition)
    return adjusted


def read_sku_mappings(
    template: Path, adjustments_path: Path | None = None
) -> list[SkuMapping]:
    workbook = load_workbook(template, read_only=True, data_only=True)
    try:
        worksheet = workbook["数据源-单品计算"]
        mappings: list[SkuMapping] = []
        for excel_row, values in enumerate(
            worksheet.iter_rows(min_row=7, min_col=3, max_col=22, values_only=True),
            start=7,
        ):
            primary, fallback, _, _, _, category, multiplier, divisor, barcode = values[:9]
            primary_text = normalized_text(primary)
            fallback_text = normalized_text(fallback)
            barcode_text = normalized_text(barcode)
            category_text = normalized_text(category)
            if not barcode_text or not category_text or not (primary_text or fallback_text):
                continue
            quantity_multiplier = as_decimal(
                multiplier, "数量倍数", excel_row, default=Decimal("1")
            )
            amount_divisor = as_decimal(divisor, "金额拆分系数", excel_row, default=Decimal("1"))
            if quantity_multiplier <= 0 or amount_divisor <= 0:
                raise ValueError(
                    f"数据源-单品计算第 {excel_row} 行数量倍数和金额拆分系数必须大于 0"
                )
            mappings.append(
                SkuMapping(
                    primary_code=primary_text,
                    fallback_code=fallback_text if fallback_text != primary_text else None,
                    category=category_text,
                    quantity_multiplier=quantity_multiplier,
                    amount_divisor=amount_divisor,
                    barcode=barcode_text,
                    source=SourceRef(
                        file=str(template.resolve()),
                        sheet="数据源-单品计算",
                        row=excel_row,
                        business_key=(f"{primary_text}|{fallback_text}|{barcode_text}" + (
                            "|biore-addition" if values[19] == "BIORE_ADDITION" else "")),
                    ),
                )
            )
        if not mappings:
            raise ValueError("模板的数据源-单品计算没有可用 SKU 映射")
        return (
            _apply_mapping_adjustments(mappings, adjustments_path)
            if adjustments_path is not None
            else mappings
        )
    finally:
        workbook.close()
