from io import BytesIO

import pytest
from reportlab.pdfgen.canvas import Canvas
from reportlab.platypus import Table, TableStyle

from rituals_audit.pdf_source import extract_pdf, page_markdown, parse_page_ranges, price_suggestion, render_page


def make_pdf(tmp_path, lines):
    path = tmp_path / "source.pdf"
    canvas = Canvas(str(path))
    for page in lines:
        for i, line in enumerate(page): canvas.drawString(50, 780 - 30 * i, line)
        canvas.showPage()
    canvas.save()
    return path


def test_pdf_reordered_new_codes_and_price_keep_provenance(tmp_path):
    path = make_pdf(tmp_path, [["SKU 00981234 CNY 280.50"], ["SKU 00765432 CNY 19.90"]])
    result = extract_pdf(path)
    by_code = {c.code: c for c in result.candidates}
    assert set(by_code) == {"00981234", "00765432"}
    assert by_code["00981234"].suggested_price_minor == 28050
    assert by_code["00765432"].regions[0].page == 2
    assert all(c.regions[0].document_sha256 == result.document_sha256 for c in result.candidates)
    assert not result.approved and all(p.requires_visual_review for p in result.page_reviews)
    target = tmp_path / "page.png"
    render_page(path, 2, target)
    assert target.read_bytes().startswith(b"\x89PNG")


def test_cross_page_price_not_guessed_and_blank_requires_review(tmp_path):
    path = make_pdf(tmp_path, [["CNY 280"], ["TU 00981234 New Product"], []])
    result = extract_pdf(path)
    assert result.candidates[0].suggested_price_minor is None
    assert "PRICE_MISSING" in result.candidates[0].reasons
    assert "TEXT_UNAVAILABLE_MANUAL_REVIEW_REQUIRED" in result.page_reviews[2].reasons


def test_explicit_table_price_column_not_stock_or_volume(tmp_path):
    path = tmp_path / "table.pdf"
    canvas = Canvas(str(path))
    table = Table([["TU", "Product", "Stock", "PRICE"], ["00981234", "Cream 200ml", "900", "280.50"]], colWidths=[100, 200, 80, 80])
    table.setStyle(TableStyle([("GRID", (0, 0), (-1, -1), 1, "black")]))
    table.wrapOn(canvas, 500, 500)
    table.drawOn(canvas, 20, 700)
    canvas.save()
    result = extract_pdf(path)
    assert len(result.candidates) == 1
    assert result.candidates[0].suggested_price_minor == 28050
    assert result.candidates[0].relation == "explicit_table_columns"


def test_conflicting_suggestions_both_retained(tmp_path):
    result = extract_pdf(make_pdf(tmp_path, [["TU 00981234 CNY 280", "TU 00981234 CNY 290"]]))
    assert len(result.candidates) == 2
    assert all("CONFLICTING_PRICE_SUGGESTIONS" in c.reasons for c in result.candidates)


@pytest.mark.parametrize("value", ["CNY 280/290", "old CNY 280 now CNY 290", "CNY 280 & 290", "CNY 280.001", "CNY 280 CNY 290"])
def test_ambiguous_prices_never_collapsed(value):
    assert price_suggestion(value)[0] is None


def test_limits_do_not_silently_skip_pages(tmp_path):
    path = make_pdf(tmp_path, [["TU 00981234"], ["TU 00765432"]])
    with pytest.raises(ValueError, match="PAGE_LIMIT"): extract_pdf(path, max_pages=1)


def test_explicit_selection_and_markdown_draft(tmp_path):
    path = make_pdf(tmp_path, [["TU 00981234 CNY 280"], ["TU 00765432 CNY 19.90"]])
    assert parse_page_ranges("2,1-1", 2) == [1, 2]
    assert "00765432" in page_markdown(path, 2)
    for value in ["", "0", "3", "2-1", "1,,2", "all"]:
        with pytest.raises(ValueError): parse_page_ranges(value, 2)
