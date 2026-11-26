"""Common context for ordinary local operation logs; no login or protected service."""
import math
from .models import canonical

FIELDS = ("session_id", "batch_id", "standard_id", "run_id", "document_sha256", "documents",
          "selected_pages", "page", "code", "channel", "shop_id", "sku_id", "client_at", "work_id")


def context_for(raw, device_id, operation_id):
    if raw is None: raw = {}
    if not isinstance(raw, dict) or set(raw) - set(FIELDS) or len(canonical(raw)) > 20000:
        raise ValueError("INVALID_AUDIT_CONTEXT")
    for key, value in raw.items():
        if value is None: continue
        if key == "client_at":
            if type(value) not in (float, int) or not math.isfinite(value): raise ValueError("INVALID_AUDIT_CONTEXT")
        elif key == "page":
            if type(value) is not int or not 1 <= value <= 10000: raise ValueError("INVALID_AUDIT_CONTEXT")
        elif key == "documents":
            if not isinstance(value, list) or len(value) > 100 or any(not isinstance(v, str) or len(v) > 160 for v in value):
                raise ValueError("INVALID_AUDIT_CONTEXT")
        elif key == "selected_pages":
            if not isinstance(value, dict) or any(not isinstance(k, str) or not isinstance(v, list) or
                len(v) > 10000 or any(type(p) is not int or not 1 <= p <= 10000 for p in v) for k, v in value.items()):
                raise ValueError("INVALID_AUDIT_CONTEXT")
        elif not isinstance(value, str) or len(value) > 500:
            raise ValueError("INVALID_AUDIT_CONTEXT")
    return {"schema_version": 2, "device_id": device_id, "operation_id": operation_id,
            **{key: raw.get(key) for key in FIELDS}}


OPERATIONS = {
    "p4_standard_digest":"standard.read_platform_digest",
    "pdf_begin": "source.import", "pdf_finish": "source.parse", "pdf_cancel": "source.import_cancel",
    "pdf_select_pages": "source.select_pages", "pdf_page": "source.open_page",
    "confirm_standard": "standard.submit", "confirm_batch_standard": "standard.submit_table",
    "confirm_binding": "binding.submit", "inspect_batch": "verification.compare",
    "preflight": "verification.single_legacy", "export_batch": "audit.export_result",
    "export_run": "audit.export_legacy", "workspace": "standard.restore_read",
    "audit_query": "audit.timeline_read", "audit_run": "audit.history_read",
    "audit_export": "audit.timeline_export", "pdf_candidates": "source.read_candidates",
    "pdf_markdown": "source.read_draft",
    "audit_business": "audit.business_read", "export_audit_csv": "audit.business_export",
    "open_audit_file": "audit.open_file",
    "work_load":"workspace.resume", "work_new":"workspace.start", "open_audit_folder":"audit.open_folder",
}


def operation_summary(payload):
    return {key: payload[key] for key in ("batch_id", "standard_id", "run_id", "document_sha256", "page", "range", "size")
            if key in payload}


def result_summary(result):
    if not isinstance(result, dict): return {}
    summary = {k: result[k] for k in ("standard_id", "run_id", "document_sha256", "pages", "selected_pages", "cancelled", "import_id") if k in result}
    if isinstance(result.get("result"), dict):
        summary.update({k: result["result"][k] for k in ("status", "counts") if k in result["result"]})
    if isinstance(result.get("standard"), dict):
        summary["standard_id"] = result["standard"]["standard_id"]
    return summary
