from hashlib import sha256
from io import BytesIO
from tempfile import SpooledTemporaryFile

from PIL import Image
import pypdfium2 as pdfium
import pytest

from p4.rituals.domain import MAX_PDF_FILE_BYTES, MAX_PDF_PAGES, MAX_TOTAL_PDF_BYTES
from p4.rituals.pdf_source import inspect_pdf_bytes, render_pdf_page_png
from p4.rituals.uploads import Source, inspect_sources
from .test_core_lifecycle import ROOT, service


def _table_pdf():
    # Grid with a bare amount in the PRICE column, then two plain text lines.
    stream = b"""0.5 w
40 720 400 60 re S 40 750 m 440 750 l S
150 720 m 150 780 l S 340 720 m 340 780 l S
BT /F1 12 Tf 50 760 Td (SKU) Tj 110 0 Td (NAME) Tj 190 0 Td (PRICE) Tj ET
BT /F1 12 Tf 50 730 Td (456789) Tj 110 0 Td (Foam) Tj 190 0 Td (10.15) Tj ET
BT /F1 12 Tf 50 690 Td (456789 Shower Foam CNY 12) Tj ET
BT /F1 12 Tf 50 660 Td (654321 Cream 15ml RMB 1.235) Tj ET"""
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R "
        b"/Resources << /Font << /F1 5 0 R >> >> >>",
        b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"\nendstream",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    body = b"%PDF-1.4\n"
    offsets = []
    for index, obj in enumerate(objects, 1):
        offsets.append(len(body))
        body += b"%d 0 obj\n" % index + obj + b"\nendobj\n"
    table = b"xref\n0 6\n0000000000 65535 f \n" + b"".join(b"%010d 00000 n \n" % n for n in offsets)
    return body + table + b"trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % len(body)


def _blank_pdf(pages):
    stream = BytesIO()
    with pdfium.PdfDocument.new() as pdf:
        for _ in range(pages):
            pdf.new_page(800, 900).close()
        pdf.save(stream)
    return stream.getvalue()


def test_table_and_text_with_conflicting_suggestions():
    doc = inspect_pdf_bytes(_table_pdf())
    assert doc["page_reviews"][0]["candidate_count"] == 3
    assert doc["page_reviews"][0]["reasons"] == ["CONFLICTING_PRICE:456789"]
    table, line, invalid = doc["candidates"]
    assert (table["suggested_price_minor"], table["suggested_name"]) == (1015, "Foam")
    assert (line["suggested_price_minor"], line["suggested_specification"]) == (1200, "Shower Foam")
    assert invalid["suggested_price_minor"] is None
    for item in doc["candidates"]:
        region = item["regions"][0]
        assert region["document_sha256"] == doc["sha256"]
        x, y, right, bottom = region["bbox"]
        assert 0 <= x < right <= 1 and 0 <= y < bottom <= 1
    ambiguous = inspect_pdf_bytes(_table_pdf().replace(b"Cream 15ml RMB 1.235", b"RMB 12.00 RMB 3.00  "))
    assert "CONFLICTING_PRICE:654321" in ambiguous["page_reviews"][0]["reasons"]
    assert ambiguous["candidates"][-1]["suggested_price_minor"] is None


def test_page_selection_and_malformed_document():
    pdf = _blank_pdf(3)
    source = Source("launch.pdf", pdf, sha256(pdf).hexdigest())
    for key in ("0", source.name, source.sha):
        doc, = inspect_sources([source], {key: "1,3"})
        assert [review["page"] for review in doc["page_reviews"]] == [1, 3]
    assert max(Image.open(BytesIO(render_pdf_page_png(pdf, 3))).size) <= 1600
    with pytest.raises(ValueError, match="PDF_PAGE_LIMIT_EXCEEDED"):
        inspect_pdf_bytes(_blank_pdf(MAX_PDF_PAGES + 1))
    for data in (b"not a PDF", b"%PDF-broken"):
        with pytest.raises(ValueError, match="RITUALS_PDF_FORMAT_INVALID"):
            inspect_pdf_bytes(data)
        with pytest.raises(ValueError, match="RITUALS_PDF_FORMAT_INVALID"):
            render_pdf_page_png(data, 1)


def test_oversize_multipart_never_spools_or_archives(service, monkeypatch):
    client, peer = service
    monkeypatch.setattr(SpooledTemporaryFile, "rollover", lambda self: pytest.fail("disk spool"))
    url = ROOT + "/pdf-inspections"

    def part(size):
        return ("files", ("one.pdf", b"%PDF-".ljust(size, b" "), "application/pdf"))

    for sizes in ([MAX_PDF_FILE_BYTES + 1], [MAX_PDF_FILE_BYTES, MAX_TOTAL_PDF_BYTES - MAX_PDF_FILE_BYTES + 1]):
        response = client.post(url, files=[part(size) for size in sizes])
        assert response.status_code == 413 and response.json()["detail"] == "FILE_TOO_LARGE"
    assert client.post(url, files=[part(10)] * 11).status_code == 422
    assert peer.document is None and not peer.files
