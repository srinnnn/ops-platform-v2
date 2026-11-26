"""Opt-in loopback archive endpoints for a selected workbook and review."""
import hmac
import re
from hashlib import sha256
import json

from fastapi import APIRouter, Depends, Header, HTTPException
from fastapi.responses import FileResponse, Response

from .domain import store_for_brand
from .pioneer import PRODUCT_STORE_CODES
from .records import TERMINAL_STATES
from .service import hash_file
from .stop_receipts import StopReceiptScope


XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


def require_archive_token(authorization, token):
    if not token or not hmac.compare_digest(authorization.encode(), f"Bearer {token}".encode()):
        raise HTTPException(401, "ARCHIVE_TOKEN_REQUIRED")


def register_archive_routes(app, service, token):
    def authorize(authorization: str = Header(default="")):
        require_archive_token(authorization, token)

    @app.get("/api/p4-stop-receipts/capabilities", dependencies=[Depends(authorize)])
    def stop_receipt_capabilities():
        return {"scopes": [
            {"brand_id": signer[0], "store_id": PRODUCT_STORE_CODES[brand.upper()]}
            for brand, signer in service.stop_signers.items()
        ]}

    @app.post("/api/p4-stop-receipts", dependencies=[Depends(authorize)])
    def stop_receipt(scope: StopReceiptScope):
        try:
            return service.stop_receipt(scope)
        except KeyError:
            raise HTTPException(404, "STOP_RUN_BINDING_NOT_FOUND") from None

    router = APIRouter(prefix="/api/p4-archive", dependencies=[Depends(authorize)])

    def missing():
        return HTTPException(404, "ARCHIVE_ARTIFACT_NOT_FOUND")

    def safe_leaf(path, root):
        if not path.is_relative_to(root):
            raise missing()
        for part in [path, *(p for p in path.parents if p.is_relative_to(root))]:
            if part.is_symlink() or part.is_junction():
                raise missing()
        if not path.is_file():
            raise missing()
        return path

    def workbook(workbook_id):
        if not re.fullmatch(r"[a-f0-9]{32}", workbook_id):
            raise missing()
        with service.lock:
            record = service.workbooks.get(workbook_id)
        if record is None:
            raise missing()
        root = service.settings.app_data / "uploads"
        path = safe_leaf(root / f"{workbook_id}.xlsx", root)
        if hash_file(path) != record["sha256"]:
            raise HTTPException(409, "ARCHIVE_STANDARD_CHANGED")
        return record, path

    @router.get("/workbooks/{workbook_id}")
    def source_files(workbook_id: str):
        record, path = workbook(workbook_id)
        return {"workbook_id": workbook_id, "files": [{
            "id": "workbook", "name": record["file_name"], "role": "standard_workbook",
            "media_type": XLSX, "size": path.stat().st_size, "sha256": record["sha256"],
        }]}

    @router.get("/workbooks/{workbook_id}/workbook")
    def source_content(workbook_id: str):
        _, path = workbook(workbook_id)
        return FileResponse(path, media_type=XLSX)

    def review(review_id, workbook_id, brand, activity_id, standard_sha256):
        try:
            job = service.records.read(review_id)
            path = service.records.result_path(review_id)
        except KeyError:
            raise missing()
        request = job["request"]
        expected = (workbook_id, brand, activity_id, standard_sha256, store_for_brand(brand))
        actual = (request["workbook_id"], job["brand"], request["activity_id"], job["file_sha256"], job["store"])
        if actual != expected:
            raise missing()
        if job["state"] not in TERMINAL_STATES or not job["finished_at"] or job["archive_status"] != "SAVED":
            raise HTTPException(409, "ARCHIVE_LOCAL_RUN_NOT_FINAL")
        root = service.records.root
        saved = json.loads(safe_leaf(path, root).read_bytes())
        saved["result"].pop("evidence_path", None)
        result = json.dumps(saved, ensure_ascii=False, sort_keys=True).encode()
        pages = {}
        progress = job["product_progress"]
        if progress["total"] is not None:
            for number in range(1, progress["page"] + 1):
                identifier = f"{number:06d}"
                page_path = safe_leaf(path.parent / "products" / "pages" / f"{identifier}.json", root)
                page = json.loads(page_path.read_bytes())
                if (page["page"], page["activity_id"], page["store"], page["source"]) != (
                    number, activity_id, job["store"], progress["source"],
                ):
                    raise HTTPException(409, "ARCHIVE_PAGE_BINDING_MISMATCH")
                pages[identifier] = page_path
        elif job["product_check"]["status"] != "UNKNOWN":
            raise HTTPException(409, "ARCHIVE_REQUIRED_FILES_MISSING")
        return result, pages

    @router.get("/runs/{review_id}")
    def result_files(review_id: str, workbook_id: str, brand: str, activity_id: str, standard_sha256: str):
        result, pages = review(review_id, workbook_id, brand, activity_id, standard_sha256)
        return {"review_id": review_id, "files": [{
            "id": "result", "name": "result.json", "role": "review_result", "media_type": "application/json",
            "size": len(result), "sha256": sha256(result).hexdigest(),
        }, *({
            "id": identifier, "name": path.name, "role": "product_page", "media_type": "application/json",
            "size": path.stat().st_size, "sha256": hash_file(path),
        } for identifier, path in pages.items())]}

    @router.get("/runs/{review_id}/{file_id}")
    def result_content(review_id: str, file_id: str, workbook_id: str, brand: str, activity_id: str, standard_sha256: str):
        result, pages = review(review_id, workbook_id, brand, activity_id, standard_sha256)
        if file_id == "result":
            return Response(result, media_type="application/json")
        if file_id not in pages:
            raise missing()
        return FileResponse(pages[file_id], media_type="application/json")

    app.include_router(router)
