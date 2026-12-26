"""Extract unconfirmed, position-bound suggestions and render originals in memory."""

from collections import defaultdict
from contextlib import closing
from hashlib import sha256
from io import BytesIO
from math import nextafter
import re
from threading import Lock

import pdfplumber
import pypdfium2 as pdfium

from .domain import MAX_PDF_FILE_BYTES, MAX_PDF_PAGES, Region, parse_page_range, yuan_to_minor


NO_TEXT = "TEXT_UNAVAILABLE_MANUAL_REVIEW_REQUIRED"
HAS_IMAGE = "IMAGE_CONTENT_REQUIRES_VISUAL_REVIEW"
INVALID_PDF = "RITUALS_PDF_FORMAT_INVALID"
_CODE = re.compile(r"(?<![A-Za-z0-9])([0-9]{6,12})(?![A-Za-z0-9])")
_CODE_HEADERS = {"TU", "SKU", "款号", "商品编码", "货号", "产品编码"}
_AMOUNT = r"[0-9]+(?:\.[0-9]+)?"
_MONEY = re.compile(rf"(?:[¥￥]|RMB|CNY)\s*({_AMOUNT})(?![0-9.])|(?<![0-9.])({_AMOUNT})\s*元", re.I)
_PRICE_HEADER = re.compile(r"(价格|售价|零售价|零售价格|建议零售价|RRP|PRICE|RETAILPRICE)(?:[（(]?(?:元|RMB|CNY)[）)]?)?", re.I)
_PDFIUM_LOCK = Lock()


class PdfError(ValueError):
    pass


def _check_bytes(data):
    if len(data) > MAX_PDF_FILE_BYTES:
        raise PdfError("FILE_TOO_LARGE")
    if not data.startswith(b"%PDF-"):
        raise PdfError(INVALID_PDF)


def _amount(text, *, column=False):
    values = [a or b for a, b in _MONEY.findall(text)]
    if column and re.fullmatch(_AMOUNT, text):
        values = [text]
    if len(values) != 1:
        return None
    try:
        return yuan_to_minor(values[0])
    except ValueError:
        return None


def _candidate(sha, page, box, text, code, name, spec, price):
    left, top, right, bottom = page.bbox
    x0, y0, x1, y1 = box
    bbox = (
        (max(x0, left) - left) / page.width, (max(y0, top) - top) / page.height,
        (min(x1, right) - left) / page.width, (min(y1, bottom) - top) / page.height,
    )
    region = Region(document_sha256=sha, page=page.page_number, bbox=bbox, text=text, method="text")
    return {
        "code": code, "suggested_name": name, "suggested_specification": spec,
        "suggested_price_minor": price, "regions": [region.model_dump(mode="json")],
    }


def _table_candidates(sha, page):
    for table in page.find_tables():
        columns = {}
        for row, cells in zip(table.rows, table.extract(), strict=True):
            values = [" ".join((cell or "").split()) for cell in cells]
            headers = [value.replace(" ", "").upper() for value in values]
            if _CODE_HEADERS.intersection(headers):
                columns = {}
                for index, header in enumerate(headers):
                    if header in _CODE_HEADERS:
                        columns["code"] = index
                    elif _PRICE_HEADER.fullmatch(header):
                        columns["price"] = index
                    elif header in {"产品中文名", "中文品名", "品名", "商品名称", "产品名称", "中文名称", "名称", "NAME"}:
                        columns["name"] = index
                    elif header in {"产品英文名", "英文名称", "英文名", "规格", "英文规格", "SPECIFICATION"}:
                        columns["spec"] = index
                continue
            if not columns:
                continue
            fields = {key: values[index] for key, index in columns.items() if index < len(values)}
            codes = _CODE.findall(fields.get("code", ""))
            if len(codes) != 1:
                continue
            text = " | ".join(values)
            price = _amount(fields.get("price", text), column="price" in fields)
            yield _candidate(sha, page, row.bbox, text, codes[0], fields.get("name", ""),
                             fields.get("spec", ""), price)


def _line_candidates(sha, page, lines, tables):
    for line in lines:
        text = line["text"]
        codes = list(dict.fromkeys(_CODE.findall(text)))
        if not codes:
            continue
        box = tuple(line[key] for key in ("x0", "top", "x1", "bottom"))
        mid = ((box[1] + box[3]) / 2 - page.bbox[1]) / page.height
        description = _MONEY.sub("", _CODE.sub("", text)).strip()
        name = " ".join(re.findall(r"[\u3400-\u9fff]+", description))
        spec = re.sub(r"[\u3400-\u9fff]+", " ", description).strip(" |,，")
        for code in codes:
            if any(y0 <= mid <= y1 for y0, y1 in tables[code]):
                continue
            # A line containing multiple codes does not establish a code-to-price mapping.
            single = len(codes) == 1
            yield _candidate(sha, page, box, text, code, name if single else "",
                             spec if single else "", _amount(text) if single else None)


def _inspect_page(sha, page):
    lines = page.extract_text_lines(return_chars=False)
    text_chars = sum(len(line["text"].strip()) for line in lines)
    image_count = len(page.images)
    reasons = []
    if not text_chars:
        reasons.append(NO_TEXT)
    if image_count:
        reasons.append(HAS_IMAGE)
    candidates = list(_table_candidates(sha, page))
    tables = defaultdict(list)
    for item in candidates:
        _, top, _, bottom = item["regions"][0]["bbox"]
        tables[item["code"]].append((top, bottom))
    candidates.extend(_line_candidates(sha, page, lines, tables))
    return candidates, {
        "page": page.page_number, "text_chars": text_chars, "image_count": image_count,
        "candidate_count": len(candidates), "reasons": reasons,
    }


def mark_price_conflicts(documents: list[dict]) -> None:
    prices = defaultdict(set)
    for document in documents:
        for item in document["candidates"]:
            if item["suggested_price_minor"] is not None:
                prices[item["code"]].add(item["suggested_price_minor"])
            else:
                # Keep an ambiguous row unpriced, but flag multiple quoted amounts.
                text = item["regions"][0]["text"]
                if set(_CODE.findall(text)) == {item["code"]}:
                    for match in _MONEY.finditer(text):
                        amount = _amount(match[0])
                        if amount is not None:
                            prices[item["code"]].add(amount)
    for document in documents:
        pages = {review["page"]: review["reasons"] for review in document["page_reviews"]}
        for item in document["candidates"]:
            if len(prices[item["code"]]) > 1:
                reason = "CONFLICTING_PRICE:" + item["code"]
                reasons = pages[item["regions"][0]["page"]]
                if reason not in reasons:
                    reasons.append(reason)


def inspect_pdf_bytes(data: bytes, *, filename: str = "source.pdf", page_range: str | None = None) -> dict:
    _check_bytes(data)
    sha = sha256(data).hexdigest()
    candidates, reviews = [], []
    try:
        with pdfplumber.open(BytesIO(data)) as pdf:
            count = len(pdf.pages)
            if not count:
                raise PdfError(INVALID_PDF)
            if count > MAX_PDF_PAGES:
                raise PdfError("PDF_PAGE_LIMIT_EXCEEDED")
            try:
                selected = list(range(1, count + 1)) if page_range is None else parse_page_range(page_range, count)
            except ValueError as exc:
                raise PdfError(str(exc)) from exc
            for number in selected:
                page = pdf.pages[number - 1]
                items, review = _inspect_page(sha, page)
                candidates.extend(items)
                reviews.append(review)
                page.close()
    except PdfError:
        raise
    except Exception as exc:
        # Malformed PDF objects can fail during lazy font, table or page decoding.
        raise PdfError(INVALID_PDF) from exc
    document = {
        "name": filename, "sha256": sha, "page_count": count, "selected_pages": selected,
        "candidates": candidates, "page_reviews": reviews,
    }
    mark_price_conflicts([document])
    return document


def render_pdf_page_png(data: bytes, page_number: int) -> bytes:
    _check_bytes(data)
    try:
        # PDFium uses process-wide state. Keep native handles inside the same lock.
        with _PDFIUM_LOCK, pdfium.PdfDocument(data) as pdf:
            if not len(pdf):
                raise PdfError(INVALID_PDF)
            if len(pdf) > MAX_PDF_PAGES:
                raise PdfError("PDF_PAGE_LIMIT_EXCEEDED")
            if type(page_number) is not int or not 1 <= page_number <= len(pdf):
                raise PdfError("PAGE_OUT_OF_RANGE")
            with closing(pdf[page_number - 1]) as page:
                # PDFium rounds dimensions up to the next pixel.
                scale = min(2, nextafter(1600 / max(page.get_size()), 0))
                with closing(page.render(scale=scale)) as bitmap, bitmap.to_pil() as image:
                    output = BytesIO()
                    image.save(output, format="PNG")
                    return output.getvalue()
    except PdfError:
        raise
    except Exception as exc:
        raise PdfError(INVALID_PDF) from exc
