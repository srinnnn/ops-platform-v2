import base64
import json
from io import BytesIO
from pathlib import Path

import pytest
from reportlab.pdfgen.canvas import Canvas

from rituals_audit.native import NativeService
from rituals_audit.verify_export import verify_export


ORIGIN = "chrome-extension://" + "a" * 32 + "/"


@pytest.fixture
def native(tmp_path):
    (tmp_path / "client.json").write_text(json.dumps({"allowed_origins": [ORIGIN], "device_id": "device-test"}))
    service = NativeService(tmp_path, ORIGIN)
    yield service
    service.close()


def call(service, op, payload=None):
    return service.handle({"id": "request", "op": op, "payload": payload or {}})


def imported_pdf(native, code="00981234", name=None):
    stream = BytesIO()
    canvas = Canvas(stream)
    canvas.drawString(40, 700, f"TU {code} CNY 280")
    canvas.showPage()
    canvas.drawString(40, 700, "TU 00765432 CNY 19.90")
    canvas.showPage()
    canvas.save()
    data = stream.getvalue()
    token = call(native, "pdf_begin", {"size": len(data), **({"filename": name} if name else {})})["import_id"]
    for offset in range(0, len(data), 1000):
        call(native, "pdf_chunk", {"import_id": token, "offset": offset,
                                   "base64": base64.b64encode(data[offset:offset + 1000]).decode()})
    return call(native, "pdf_finish", {"import_id": token})["document_sha256"]


def test_selected_pdf_pages_markdown_and_local_audit(native):
    digest = imported_pdf(native)
    selected = call(native, "pdf_select_pages", {"document_sha256": digest, "range": "2"})
    assert selected["selected_pages"] == [2]
    assert [c["code"] for c in selected["candidates"]] == ["00765432"]
    draft = call(native, "pdf_markdown", {"document_sha256": digest, "page": 2})["markdown"]
    assert "00765432 CNY 19.90" in draft
    candidate = selected["candidates"][0]
    row = {"code": "00765432", "name": "Test gift", "specification": "single", "price_minor": 1990,
           "channels": ["mini_program", "wechat_shop"], "source_regions": candidate["regions"],
           "confirmation_note": "Checked against original PDF"}
    with pytest.raises(ValueError, match="SELECTED_PAGES_REQUIRE_CONFIRMATION"):
        call(native, "confirm_standard", {"batch_id": "batch", "documents": [digest],
            "selected_pages": {digest: [2]}, "scope_attested": {digest: True}, "page_reviews": {digest: []}, "page_notes": {digest: {}},
            "rows": [row], "excluded_codes": {}})
    standard = call(native, "confirm_standard", {"batch_id": "batch", "documents": [digest],
        "selected_pages": {digest: [2]}, "scope_attested": {digest: True}, "page_reviews": {digest: [2]}, "page_notes": {digest: {}},
        "rows": [row], "excluded_codes": {}})
    binding = call(native, "confirm_binding", {"batch_id": "batch", "standard_id": standard["standard_id"],
        "channel": "mini_program", "shop_id": "shop", "product_id": "product", "expected_codes": ["00765432"]})
    snapshot = {"channel": "mini_program", "shop_id": "shop", "product_id": "product", "stage": "live",
        "page_url": "https://weisas-admin.baozun.com/newframe/#/commodity/price", "adapter_version": "test-1",
        "complete": True, "page_supported": True, "declared_sku_count": 1,
        "skus": [{"sku_id": "sku", "sku_code": "00765432", "specification": "single", "price_minor": 1990}]}
    request = {"request_id": "one", "binding_id": binding["binding_id"], "standard_id": standard["standard_id"],
               "action": "inspect", "control_level": "read_only", "snapshot": snapshot}
    run = call(native, "preflight", request)
    assert run["verification"]["status"] == "PASS"
    assert run["storage"] == "local" and not run["allow_submit"]
    saved = call(native, "export_run", {"run_id": run["run_id"]})
    export = json.loads(Path(saved["path"]).read_text(encoding="utf-8"))
    assert saved["storage"] == "local" and saved["chain_valid"]
    assert export["chain"]["valid"] and export["evidence"][0]["intact"]
    assert verify_export(export)["valid"]
    export["runs"][0]["result"] = "{}"
    assert verify_export(export)["reason"] == "RUN_MISMATCH"
    assert '"selected_pages"' in export["standards"][0]["manifest"]


def test_no_remote_or_merchant_mutation_ops(native):
    health = call(native, "health")
    assert health["storage"] == "local" and health["audit"]["valid"]
    for op in ["login", "archive_pdf", "consume", "record_outcome", "set_server", "pdf_ocr_page"]:
        with pytest.raises(ValueError, match="UNSUPPORTED_OPERATION"):
            call(native, op)


def test_missing_audit_database_detected(native):
    home = native.home
    native.close()
    (home / "audit.sqlite3").unlink()
    with pytest.raises(ValueError, match="LOCAL_AUDIT_DATABASE_MISSING"):
        NativeService(home, ORIGIN)


def test_local_audit_rows_cannot_be_updated_or_deleted(native):
    call(native, "queue_event", {"event_id": "session-start-1", "event_type": "session.started"})
    with pytest.raises(Exception, match="APPEND_ONLY"):
        native.audit.db.execute("DELETE FROM events")
    assert native.audit.check()["valid"]
