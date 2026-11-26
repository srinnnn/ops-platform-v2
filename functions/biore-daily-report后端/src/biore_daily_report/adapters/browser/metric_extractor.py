from __future__ import annotations

import re
from decimal import Decimal

from playwright.sync_api import Page

NUMBER_PATTERN = re.compile(r"[-+]?\d[\d,]*(?:\.\d+)?%?")


def parse_number(text: str) -> Decimal:
    match = NUMBER_PATTERN.search(text.replace("\u00a0", " "))
    if not match:
        raise ValueError(f"文本中没有数字：{text!r}")
    token = match.group(0)
    percent = token.endswith("%")
    value = Decimal(token.rstrip("%").replace(",", ""))
    return value / Decimal("100") if percent else value


def extract_metric(page: Page, label: str) -> Decimal:
    locator = page.get_by_text(label, exact=True)
    for index in range(locator.count()):
        target = locator.nth(index)
        if not target.is_visible():
            continue
        value = target.evaluate(
            r"""
            (node) => {
              for (let current = node.parentElement, depth = 0;
                   current && depth < 6;
                   current = current.parentElement, depth += 1) {
                const text = (current.innerText || '').replace(/\s+/g, ' ').trim();
                const numbers = text.match(/[-+]?\d[\d,]*(?:\.\d+)?%?/g) || [];
                if (numbers.length) return {text, numbers};
              }
              return null;
            }
            """
        )
        if not value:
            continue
        numbers = [str(number) for number in value["numbers"]]
        if numbers:
            return parse_number(numbers[0])
    raise ValueError(f"页面未找到指标或相邻数值：{label}")
