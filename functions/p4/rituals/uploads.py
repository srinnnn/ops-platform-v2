"""Bound multipart inputs before spooling and re-read original pages on confirmation."""

from dataclasses import dataclass
from hashlib import sha256
import json
import re

from fastapi import HTTPException, Request
from pydantic import ValidationError
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser

from .domain import (
    MAX_PDF_FILE_BYTES, MAX_PDF_FILES, MAX_TOTAL_PDF_BYTES, ConfirmReviewPayload,
)
from .pdf_source import HAS_IMAGE, INVALID_PDF, NO_TEXT, inspect_pdf_bytes, mark_price_conflicts


class _MemoryParser(MultiPartParser):
    # Starlette normally rolls a file over to disk at 1 MiB. Reject excess bytes
    # in the parser callback, before they are queued for the next write.
    spool_max_size = MAX_PDF_FILE_BYTES
    total_bytes = 0

    def on_part_begin(self):
        self.part_bytes = 0
        super().on_part_begin()

    def on_part_data(self, data, start, end):
        if self._current_part.file is not None:
            self.part_bytes += end - start
            self.total_bytes += end - start
            if self.part_bytes > MAX_PDF_FILE_BYTES or self.total_bytes > MAX_TOTAL_PDF_BYTES:
                raise HTTPException(413, "FILE_TOO_LARGE")
        super().on_part_data(data, start, end)


@dataclass(frozen=True)
class Source:
    name: str
    content: bytes
    sha: str


async def _multipart(request: Request, file_key: str, field: str) -> tuple[list[Source], str | None]:
    if request.headers.get("content-type", "").split(";")[0].strip().lower() != "multipart/form-data":
        raise HTTPException(422, "MULTIPART_FORM_REQUIRED")
    parser = _MemoryParser(request.headers, request.stream(), max_files=1 if file_key == "file" else MAX_PDF_FILES,
                           max_fields=1, max_part_size=MAX_TOTAL_PDF_BYTES)
    try:
        form = await parser.parse()
    except (MultiPartException, ValueError) as exc:
        raise HTTPException(422, "INVALID_MULTIPART_FORM") from exc
    try:
        inputs = form.getlist(file_key)
        value = form.get(field)
        if (not inputs or form.keys() - {file_key, field}
                or not (isinstance(value, str) or (field == "page_ranges" and value is None))):
            raise HTTPException(422, "INVALID_MULTIPART_FORM")
        sources = []
        for upload in inputs:
            if not isinstance(upload, UploadFile):
                raise HTTPException(422, INVALID_PDF)
            content = await upload.read()
            if not content.startswith(b"%PDF-"):
                raise HTTPException(422, INVALID_PDF)
            name = upload.filename or "source.pdf"
            if name in (".", "..") or len(name) > 255 or re.search(r"[/\\\x00-\x1f]", name):
                raise HTTPException(422, "INVALID_PDF_FILENAME")
            sources.append(Source(name, content, sha256(content).hexdigest()))
        return sources, value
    finally:
        await form.close()


async def inspection_form(request: Request):
    sources, value = await _multipart(request, "files", "page_ranges")
    try:
        ranges = json.loads(value) if value is not None else {}
    except ValueError as exc:
        raise HTTPException(422, "INVALID_PAGE_RANGE") from exc
    if not isinstance(ranges, dict) or any(not isinstance(item, str) for item in ranges.values()):
        raise HTTPException(422, "INVALID_PAGE_RANGE")
    return sources, ranges


async def render_form(request: Request):
    sources, value = await _multipart(request, "file", "page")
    if not re.fullmatch(r"-?[0-9]{1,10}", value):
        raise HTTPException(422, "PAGE_OUT_OF_RANGE")
    return sources[0].content, int(value)


async def preparation_form(request: Request):
    sources, raw = await _multipart(request, "files", "review")
    try:
        review = ConfirmReviewPayload.model_validate_json(raw)
    except ValidationError as exc:
        first = exc.errors(include_input=False)[0]
        code = str(first.get("ctx", {}).get("error", "INVALID_CONFIRMATION"))
        raise HTTPException(422, code) from exc
    if review.documents != [source.sha for source in sources]:
        raise HTTPException(422, "DOCUMENT_SCOPE_MISMATCH")
    return sources, review


def inspect_sources(sources: list[Source], ranges: dict[str, str]) -> list[dict]:
    documents = []
    for index, source in enumerate(sources):
        selection = ranges.get(str(index), ranges.get(source.name, ranges.get(source.sha)))
        documents.append(inspect_pdf_bytes(source.content, filename=source.name, page_range=selection))
    if len(documents) > 1:
        mark_price_conflicts(documents)
    return documents


def recheck_confirmation(sources: list[Source], review: ConfirmReviewPayload) -> None:
    decisions = {row.code for row in review.rows} | review.excluded_codes.keys()
    for source in sources:
        selection = ",".join(map(str, review.selected_pages[source.sha]))
        document = inspect_pdf_bytes(source.content, filename=source.name, page_range=selection)
        notes = review.page_notes.get(source.sha, {})
        for page in document["page_reviews"]:
            if {NO_TEXT, HAS_IMAGE}.intersection(page["reasons"]) and not notes.get(str(page["page"]), "").strip():
                raise HTTPException(422, "IMAGE_PAGE_REVIEW_NOTE_REQUIRED")
        if any(item["code"] not in decisions for item in document["candidates"]):
            raise HTTPException(422, "CANDIDATE_COVERAGE_NOT_CONFIRMED")
