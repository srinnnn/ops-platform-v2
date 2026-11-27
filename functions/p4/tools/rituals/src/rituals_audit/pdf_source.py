"""Conservative, positional PDF candidate extraction. Never publishes a price standard."""
import hashlib
import re
from collections import defaultdict
from pathlib import Path

import pdfplumber
from pydantic import Field

from .models import Digest, Identifier, Model, Region, fingerprint, yuan_to_minor


CODE = re.compile(r"(?<![A-Za-z0-9])\d{6,12}(?![A-Za-z0-9])")
MONEY = re.compile(r"(?:[¥￥]|RMB\s*|CNY\s*)(\d+(?:\.\d{1,2})?)(?![\d.])|(\d+(?:\.\d{1,2})?)\s*元", re.I)
CODE_HEADER = re.compile(r"^(?:TU|SKU|款号|商品编码|货号|产品编码)$", re.I)
PRICE_HEADER = re.compile(r"^(?:价格|售价|零售价|零售价格|建议零售价|RRP|PRICE|RETAIL PRICE)(?:\s*[(（]?(?:元|RMB|CNY)[)）]?)?$", re.I)


class Candidate(Model):
    candidate_id: Digest
    code: Identifier
    name_hint: str = Field(max_length=2000)
    suggested_name: str = Field(default="", max_length=500)
    suggested_specification: str = Field(default="", max_length=500)
    suggested_price_minor: int | None = None
    suggested_currency: str = "CNY"
    relation: str
    reasons: list[str]
    regions: list[Region]


class PageReview(Model):
    page: int
    text_characters: int
    embedded_images: int
    requires_visual_review: bool = True
    reasons: list[str]


class Extraction(Model):
    schema_version: str = "pdf-candidates-1"
    document_sha256: Digest
    page_count: int
    candidates: list[Candidate]
    page_reviews: list[PageReview]
    warnings: list[str]
    # An extraction is an unconfirmed suggestion, including when every line is readable.
    approved: bool = False


def parse_page_ranges(value: str, page_count: int) -> list[int]:
    """Parse an explicit, bounded operator scope; never infer pages from the document."""
    if not isinstance(value, str) or not value.strip() or len(value) > 1000:
        raise ValueError("PAGE_SELECTION_REQUIRED")
    selected: set[int] = set()
    for part in re.split(r"[,，;；]", value):
        match = re.fullmatch(r"\s*(\d{1,4})(?:\s*[-–—]\s*(\d{1,4}))?\s*", part)
        if not match:
            raise ValueError("INVALID_PAGE_RANGE")
        first = int(match.group(1))
        last = int(match.group(2) or first)
        if first < 1 or last < first or last > page_count:
            raise ValueError("PAGE_OUT_OF_RANGE")
        selected.update(range(first, last + 1))
    return sorted(selected)


def page_markdown(path: Path, page_number: int) -> str:
    """Readable text draft from the original PDF page, never an approved price standard."""
    with pdfplumber.open(path) as pdf:
        if not 1 <= page_number <= len(pdf.pages):
            raise ValueError("PAGE_OUT_OF_RANGE")
        page = pdf.pages[page_number - 1]
        lines = (page.extract_text(layout=False) or "").splitlines()
    return f"## 原始 PDF 第 {page_number} 页\n\n" + "\n".join(
        line.replace("|", "\\|") for line in lines
    ) + "\n"


def region(digest, page, bbox, text, width, height):
    x0, top, x1, bottom = bbox
    return Region(document_sha256=digest, page=page,
                  bbox=(max(0, x0 / width), max(0, top / height), min(1, x1 / width), min(1, bottom / height)),
                  text=text[:10000], method="text")


def price_suggestion(text, allow_bare=False):
    # Slash, ranges and old/new wording are never collapsed to a single amount.
    if re.search(r"[/&→>]|旧|原价|调整|\b(?:old|current|future|was|now)\b|\d\s*[-—–]\s*\d", text, re.I):
        return None, ["AMBIGUOUS_PRICE_EXPRESSION"]
    values = [a or b for a, b in MONEY.findall(text)]
    if not values and allow_bare and re.fullmatch(r"\s*\d+(?:\.\d{1,2})?\s*", text):
        values = [text.strip()]
    if len(values) != 1:
        return None, ["PRICE_MISSING" if not values else "MULTIPLE_PRICES"]
    try:
        return yuan_to_minor(values[0]), []
    except ValueError:
        return None, ["INVALID_AMOUNT"]


def extract_pdf(path: Path, *, max_pages=300, max_bytes=50 * 1024 * 1024) -> Extraction:
    path = Path(path)
    if path.stat().st_size > max_bytes:
        raise ValueError("PDF_TOO_LARGE")
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    candidates, reviews, warnings = [], [], []
    with pdfplumber.open(path) as pdf:
        if len(pdf.pages) > max_pages:
            raise ValueError("PDF_PAGE_LIMIT_EXCEEDED")
        for page_no, page in enumerate(pdf.pages, 1):
            text = page.extract_text() or ""
            reasons = ["EVERY_PAGE_REQUIRES_OPERATOR_REVIEW"]
            if len(text.strip()) < 20: reasons.append("TEXT_UNAVAILABLE_MANUAL_REVIEW_REQUIRED")
            if page.images: reasons.append("IMAGE_CONTENT_REQUIRES_VISUAL_REVIEW")
            reviews.append(PageReview(page=page_no, text_characters=len(text), embedded_images=len(page.images), reasons=reasons))
            page_candidates = []
            # Only explicit, separate code and price table columns qualify for a suggestion.
            for table in page.find_tables():
                rows = table.extract()
                header_index, code_col, price_col = None, None, None
                for index, row in enumerate(rows[:5]):
                    normalized = [re.sub(r"\s+", " ", cell or "").strip() for cell in row]
                    code_cols = [i for i, cell in enumerate(normalized) if CODE_HEADER.fullmatch(cell)]
                    price_cols = [i for i, cell in enumerate(normalized) if PRICE_HEADER.fullmatch(cell)]
                    if len(code_cols) == len(price_cols) == 1:
                        header_index, code_col, price_col = index, code_cols[0], price_cols[0]
                        break
                if header_index is None: continue
                for index in range(header_index + 1, len(rows)):
                    row = rows[index]
                    if max(code_col, price_col) >= len(row): continue
                    codes = CODE.findall(row[code_col] or "")
                    if len(codes) != 1: continue
                    amount, problems = price_suggestion(row[price_col] or "", allow_bare=True)
                    cells = [c for c in table.rows[index].cells if c]
                    if not cells: continue
                    bbox = (min(c[0] for c in cells), min(c[1] for c in cells), max(c[2] for c in cells), max(c[3] for c in cells))
                    raw = " | ".join(cell or "" for cell in row)
                    headers = [re.sub(r"\s+", "", c or "") for c in rows[header_index]]
                    name_cols = [i for i,h in enumerate(headers) if h in ("产品中文名","商品名称","产品名称","中文名称","名称")]
                    english_cols = [i for i,h in enumerate(headers) if h in ("产品英文名","英文名称","英文名")]
                    name = re.sub(r"\s+", " ", row[name_cols[0]] or "").strip()[:500] if name_cols else ""
                    spec = re.sub(r"\s+", " ", row[english_cols[0]] or "").strip()[:500] if english_cols else ""
                    source = region(digest, page_no, bbox, raw, page.width, page.height)
                    page_candidates.append(Candidate(candidate_id=fingerprint([digest, page_no, bbox, codes[0], "table"]),
                        code=codes[0], name_hint=raw[:2000], suggested_name=name, suggested_specification=spec, suggested_price_minor=amount,
                        relation="explicit_table_columns", reasons=problems + ["OPERATOR_CONFIRMATION_REQUIRED", "CURRENCY_CNY_REQUIRES_CONFIRMATION"], regions=[source]))
            # Keep all code occurrences, including old codes; scope decisions belong to the operator.
            lines = defaultdict(list)
            for word in page.extract_words(x_tolerance=2, y_tolerance=3):
                lines[round(word["top"] / 3) * 3].append(word)
            for words in lines.values():
                words.sort(key=lambda w: w["x0"])
                raw = " ".join(w["text"] for w in words)
                codes = list(dict.fromkeys(CODE.findall(raw)))
                if not codes: continue
                bbox = (min(w["x0"] for w in words), min(w["top"] for w in words), max(w["x1"] for w in words), max(w["bottom"] for w in words))
                amount, problems = price_suggestion(raw)
                if len(codes) != 1:
                    amount, problems = None, ["MULTIPLE_CODES_REQUIRE_MAPPING"]
                for code in codes:
                    # The table candidate has stronger positional evidence; avoid a duplicate line suggestion.
                    if any(c.code == code and c.relation == "explicit_table_columns" and
                           c.regions[0].bbox[1] <= bbox[1] / page.height <= c.regions[0].bbox[3] for c in page_candidates):
                        continue
                    source = region(digest, page_no, bbox, raw, page.width, page.height)
                    page_candidates.append(Candidate(candidate_id=fingerprint([digest, page_no, bbox, code, "line"]),
                        code=code, name_hint=raw[:2000], suggested_price_minor=amount,
                        relation="same_text_line" if amount is not None else "unresolved",
                        reasons=problems + ["OPERATOR_CONFIRMATION_REQUIRED"], regions=[source]))
            candidates.extend(page_candidates)
        grouped = defaultdict(list)
        for c in candidates: grouped[c.code].append(c)
        for code, group in grouped.items():
            prices = {c.suggested_price_minor for c in group if c.suggested_price_minor is not None}
            if len(prices) > 1:
                for c in group: c.reasons.append("CONFLICTING_PRICE_SUGGESTIONS")
                warnings.append("CONFLICTING_PRICE:" + code)
        if not candidates: warnings.append("NO_CODES_RECOGNIZED_MANUAL_REVIEW_REQUIRED")
        if any("TEXT_UNAVAILABLE_MANUAL_REVIEW_REQUIRED" in r.reasons for r in reviews): warnings.append("TEXT_UNAVAILABLE_MANUAL_REVIEW_REQUIRED")
        return Extraction(document_sha256=digest, page_count=len(pdf.pages), candidates=candidates,
                          page_reviews=reviews, warnings=warnings)


def render_page(path: Path, page_number: int, destination: Path):
    """Render local original evidence, capped to prevent excessive native messages."""
    import pypdfium2 as pdfium
    with pdfium.PdfDocument(str(path)) as document:
        if not 1 <= page_number <= len(document): raise ValueError("PAGE_OUT_OF_RANGE")
        page = document[page_number - 1]
        try:
            scale = min(1.5, 1600 / max(page.get_width(), page.get_height()))
            bitmap = page.render(scale=scale)
            try: bitmap.to_pil().save(destination, format="PNG")
            finally: bitmap.close()
        finally: page.close()


