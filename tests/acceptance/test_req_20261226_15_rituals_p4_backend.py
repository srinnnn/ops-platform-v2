"""Locked acceptance tests for REQ-20261226-15: Rituals P4 price audit backend module."""
from __future__ import annotations

import hashlib
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
FUNCTIONS_DIR = REPO_ROOT / "functions"
RITUALS_DIR = FUNCTIONS_DIR / "p4" / "rituals"
REQUIREMENTS_CI = FUNCTIONS_DIR / "requirements-ci.txt"

OTHER_BRAND_TOKENS = (
    "af",
    "anf",
    "hco",
    "abercrombie",
    "hollister",
    "bape",
    "aape",
    "rapido",
    "biore",
)

REQUIRED_FILES = (
    RITUALS_DIR / "__init__.py",
    RITUALS_DIR / "domain.py",
    RITUALS_DIR / "pdf_source.py",
    RITUALS_DIR / "verifier.py",
    RITUALS_DIR / "engine.py",
    RITUALS_DIR / "reports.py",
    RITUALS_DIR / "service.py",
    RITUALS_DIR / "sit_runtime.py",
    FUNCTIONS_DIR / "Dockerfile.rituals",
    FUNCTIONS_DIR / "Dockerfile.rituals.dockerignore",
)

PYTEST_ACCEPTANCE_SCRIPT = r'''
from __future__ import annotations

from base64 import urlsafe_b64encode
from copy import deepcopy
import csv
import hashlib
from io import BytesIO, StringIO
import json
import time
import zipfile

from fastapi import HTTPException
from fastapi.testclient import TestClient
import pytest

from p4.core_files import FileArchiveError, digest
from p4.core_service_files import FILE_RETENTION_EXPIRED_CODE
from p4.runtime_base import ReviewServiceConfig, create_review_service_app
from p4.workspace_store import RETENTION_STATE_DETAIL_PRUNED

from p4.rituals.domain import (
    APPLICATION_ID,
    EXECUTION_CONTRACT,
    RITUALS_BRAND_ID,
    SHOP_ID,
    StandardRow,
    parse_page_range,
    validate_channel_shops,
    yuan_to_minor,
)
from p4.rituals.pdf_source import inspect_pdf_bytes, render_pdf_page_png
from p4.rituals.reports import build_audit_zip, render_rituals_reports
from p4.rituals.service import RitualsReviewModule
from p4.rituals.sit_runtime import load_sit_config


CHANNEL_SHOPS = {"mini_program": "118", "wechat_shop": "wx1234567890abcdef"}


def _make_minimal_pdf(pages_text: list[list[str]]) -> bytes:
    objs: list[bytes] = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    page_ids: list[int] = []
    for text_lines in pages_text:
        content_parts: list[str] = []
        if text_lines:
            content_parts.append("BT /F1 12 Tf 72 720 Td 16 TL")
            for idx, line in enumerate(text_lines):
                esc = line.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
                content_parts.append(f"({esc}) Tj" if idx == 0 else f"T* ({esc}) Tj")
            content_parts.append("ET")
        stream = "\n".join(content_parts).encode("latin-1")
        content_id = len(objs) + 1
        objs.append(b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"\nendstream")
        page_id = len(objs) + 1
        page_ids.append(page_id)
        objs.append(
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents {content_id} 0 R >>".encode("ascii")
        )
    kids = " ".join(f"{pid} 0 R" for pid in page_ids)
    objs[1] = f"<< /Type /Pages /Kids [{kids}] /Count {len(page_ids)} >>".encode("ascii")
    out = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for i, body in enumerate(objs, 1):
        offsets.append(len(out))
        out.extend(f"{i} 0 obj\n".encode("ascii"))
        out.extend(body)
        out.extend(b"\nendobj\n")
    xref_pos = len(out)
    out.extend(f"xref\n0 {len(objs)+1}\n0000000000 65535 f \n".encode("ascii"))
    for off in offsets[1:]:
        out.extend(f"{off:010d} 00000 n \n".encode("ascii"))
    out.extend(f"trailer\n<< /Size {len(objs)+1} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode("ascii"))
    return bytes(out)


class _FakeAuthorizer:
    def __init__(self, allowed_owners: dict[str, set[str]]):
        self.allowed_owners = allowed_owners

    def authenticate(self, request, *, brand_id: str, application_id: str, actions):
        emp = request.headers.get("X-Test-Employee", "emp-rituals-1")
        grants = self.allowed_owners.get(emp, set())
        if not set(actions).issubset(grants):
            raise HTTPException(403, "PERMISSION_DENIED")
        return emp


class _MemoryTaskStore:
    def __init__(self):
        self.tasks: dict[str, dict] = {}
        self.idempotency: dict[tuple[str, str, str, str], tuple[str, str]] = {}
        self.counter = 0

    def create(self, *, scope, owner: str, idempotency_key: str, fields: dict, projector=None) -> dict:
        fp = digest(fields)
        key = (scope[0], scope[1], owner, idempotency_key)
        if key in self.idempotency:
            existing_id, existing_fp = self.idempotency[key]
            if existing_fp != fp:
                raise HTTPException(409, "IDEMPOTENCY_CONFLICT")
            return deepcopy(self.tasks[existing_id])
        self.counter += 1
        task_id = f"{self.counter:032x}"
        task = {
            **deepcopy(fields),
            "task_id": task_id,
            "employee_id": owner,
            "brand_id": scope[0],
            "application_id": scope[1],
            "state": fields.get("state", "PREPARED"),
            "created_at": "2026-12-26T10:00:00+00:00",
            "updated_at": None,
            "revision": 1,
            "_pilot_archive": {},
        }
        self.tasks[task_id] = deepcopy(task)
        self.idempotency[key] = (task_id, fp)
        return deepcopy(task)

    def get(self, task_id: str, *, scope) -> dict:
        task = self.tasks.get(task_id)
        if not task or (task["brand_id"], task["application_id"]) != scope:
            raise HTTPException(404, "TASK_NOT_FOUND")
        return deepcopy(task)

    def list(self, *, scope, owner: str, cursor: str = "0", idempotency_key: str | None = None) -> dict:
        if idempotency_key is not None:
            hit = self.idempotency.get((scope[0], scope[1], owner, idempotency_key))
            items = [deepcopy(self.tasks[hit[0]])] if hit else []
            return {"items": items, "next_cursor": None}
        items = [
            deepcopy(t)
            for t in self.tasks.values()
            if (t["brand_id"], t["application_id"]) == scope and t["employee_id"] == owner
        ]
        return {"items": items, "next_cursor": None}

    def mutate(self, task_id: str, *, scope, updater, projector=None) -> dict:
        current = self.get(task_id, scope=scope)
        updated = deepcopy(current)
        updater(updated)
        updated["revision"] = current["revision"] + 1
        updated["updated_at"] = "2026-12-26T10:05:00+00:00"
        self.tasks[task_id] = deepcopy(updated)
        return deepcopy(updated)


class _MemoryFileGateway:
    def __init__(self):
        self.blobs: dict[str, bytes] = {}
        self.meta: dict[str, dict] = {}
        self.upload_count = 0
        self.expired_ids: set[str] = set()

    def _put(self, prefix: str, filename: str, media_type: str, content: bytes, role: str) -> dict:
        self.upload_count += 1
        file_id = f"{prefix}-{self.upload_count}"
        sha = hashlib.sha256(content).hexdigest()
        item = {
            "file_id": file_id,
            "name": filename,
            "role": role,
            "media_type": media_type,
            "size": len(content),
            "sha256": sha,
            "operation_id": f"op-{self.upload_count}",
        }
        self.blobs[file_id] = content
        self.meta[file_id] = item
        return deepcopy(item)

    def upload_original(self, task: dict, *, filename: str, media_type: str, content: bytes, role: str = "standard_pdf", **kwargs) -> dict:
        return self._put("in", filename, media_type, content, role)

    def upload_output(self, task: dict, *, filename: str, media_type: str, content: bytes, role: str = "audit_package", **kwargs) -> dict:
        return self._put("out", filename, media_type, content, role)

    def upload_file(self, task: dict, *, filename: str, media_type: str, content: bytes, role: str = "standard_pdf", phase: str = "inputs", **kwargs) -> dict:
        return self._put("in" if phase == "inputs" else "out", filename, media_type, content, role)

    def download_archived(self, request, task: dict, item: dict, *, original: bool = True) -> bytes:
        fid = item["file_id"]
        if fid in self.expired_ids:
            raise FileArchiveError(FILE_RETENTION_EXPIRED_CODE)
        data = self.blobs[fid]
        if len(data) != item["size"] or hashlib.sha256(data).hexdigest() != item["sha256"]:
            raise FileArchiveError("FILE_DOWNLOAD_INTEGRITY_MISMATCH")
        return data

    def download_original(self, task: dict, *, operation_id: str, expected_size: int, expected_sha256: str) -> bytes:
        for fid, m in self.meta.items():
            if m.get("operation_id") == operation_id:
                if fid in self.expired_ids:
                    raise FileArchiveError(FILE_RETENTION_EXPIRED_CODE)
                return self.blobs[fid]
        raise FileArchiveError("FILE_NOT_FOUND")


def _make_client():
    store = _MemoryTaskStore()
    files = _MemoryFileGateway()
    auth = _FakeAuthorizer({
        "emp-rituals-1": {"view", "execute", "file.upload"},
        "emp-rituals-2": {"view", "execute", "file.upload"},
        "emp-denied": set(),
    })
    cfg = ReviewServiceConfig(
        public_origin="https://rscsiyu-sit.baozun.com",
        core_origin="https://rscsiyu-sit.baozun.com",
        allowed_scopes=frozenset({(RITUALS_BRAND_ID, APPLICATION_ID)}),
    )
    app = create_review_service_app(
        cfg,
        modules=(RitualsReviewModule(channel_shops=CHANNEL_SHOPS),),
        authorizer=auth,
        store=store,
        files=files,
    )
    return TestClient(app), store, files


def _valid_captures(codes: list[str], *, mini_prices: dict[str, str], wechat_prices: dict[str, int], wechat_shop_id: str | None = None, drift_mini: bool = False, truncate_wechat: bool = False):
    now = time.time()
    w_shop = wechat_shop_id or CHANNEL_SHOPS["wechat_shop"]
    mini_rows = [{"id": 5000 + i, "code": c, "status": 3, "sku_ids": [6000 + i]} for i, c in enumerate(codes)]
    mini_after = list(mini_rows)
    if drift_mini:
        mini_after = mini_rows[:-1]
    mini_queries = [
        {
            "code": c,
            "pages": [
                {
                    "page": 1,
                    "total": 1,
                    "pages": 1,
                    "rows": [
                        {
                            "item_id": 5000 + i,
                            "item_code": c,
                            "sku_id": 6000 + i,
                            "sku_code": c,
                            "sku_status": 1,
                            "name": f"Product {c}",
                            "store_sale_price": mini_prices[c],
                        }
                    ],
                }
            ],
        }
        for i, c in enumerate(codes)
    ]
    mini_cap = {
        "channel": "mini_program",
        "captured_at": now,
        "requested_codes": list(codes),
        "shop_before": {"id": CHANNEL_SHOPS["mini_program"], "name": "Rituals官方商城", "status": 1},
        "shop_after": {"id": CHANNEL_SHOPS["mini_program"], "name": "Rituals官方商城", "status": 1},
        "before": [{"page": 1, "total": len(mini_rows), "pages": 1, "rows": mini_rows}],
        "after": [{"page": 1, "total": len(mini_after), "pages": 1, "rows": mini_after}],
        "queries": mini_queries,
        "queries_after": deepcopy(mini_queries),
    }

    groups = [codes[i : i + 2] for i in range(0, len(codes), 2)]
    batches = []
    w_products = []
    w_details = []
    for g_idx, grp in enumerate(groups):
        ids = [str(80000 + codes.index(c)) for c in grp]
        page_entry = {"page": 1, "total": len(ids) + (1 if truncate_wechat else 0), "ids": ids}
        batches.append({"codes": grp, "before": [page_entry], "after": [deepcopy(page_entry)]})
    for idx, c in enumerate(codes):
        pid = str(80000 + idx)
        sid = str(90000 + idx)
        price = wechat_prices[c]
        w_products.append(
            {
                "id": pid,
                "name": f"WeChat {c}",
                "status": 5,
                "sku_ids": [sid],
                "quotes": [{"sku_id": sid, "snapshot": f"snap-{idx}", "list_price": price}],
            }
        )
        w_details.append(
            {
                "requested_id": pid,
                "rows": [
                    {
                        "product_id": pid,
                        "sku_id": sid,
                        "snapshot": f"snap-{idx}",
                        "sku_code": c,
                        "status": 5,
                        "detail_price": price,
                    }
                ],
            }
        )
    w_pages = [{"page": 1, "total": len(w_products), "rows": w_products}]
    wechat_cap = {
        "channel": "wechat_shop",
        "identity_source": "account-shop-id-v1",
        "captured_at": now,
        "requested_codes": list(codes),
        "shop_before": [{"id": w_shop, "name": "Rituals 微信小店"}],
        "shop_after": [{"id": w_shop, "name": "Rituals 微信小店"}],
        "search_batches": batches,
        "before": w_pages,
        "after": deepcopy(w_pages),
        "details": w_details,
    }
    return [mini_cap, wechat_cap]


def test_domain_helpers_and_pdf_in_memory():
    assert yuan_to_minor("185") == 18500
    assert yuan_to_minor("185.50") == 18550
    with pytest.raises(ValueError):
        yuan_to_minor("185.555")
    assert parse_page_range("1-2,4", 5) == [1, 2, 4]
    with pytest.raises(ValueError, match="PAGE_OUT_OF_RANGE"):
        parse_page_range("1-6", 5)
    assert validate_channel_shops(CHANNEL_SHOPS) == CHANNEL_SHOPS
    with pytest.raises(ValueError):
        validate_channel_shops({"mini_program": "abc", "wechat_shop": "wx1234567890abcdef"})
    with pytest.raises(ValueError):
        validate_channel_shops({"mini_program": "118", "wechat_shop": "bad"})

    pdf = _make_minimal_pdf([["1105678 Sakura Body Cream 200ml RMB 185.00", "1105679 Jing Shower Foam 200ml RMB 95.00"], []])
    inspected = inspect_pdf_bytes(pdf, filename="launch.pdf", page_range="1-2")
    assert inspected["page_count"] == 2
    assert inspected["selected_pages"] == [1, 2]
    codes = {c["code"]: c for c in inspected["candidates"]}
    assert "1105678" in codes and codes["1105678"]["suggested_price_minor"] == 18500
    assert "1105679" in codes and codes["1105679"]["suggested_price_minor"] == 9500
    p2 = next(r for r in inspected["page_reviews"] if r["page"] == 2)
    assert "TEXT_UNAVAILABLE_MANUAL_REVIEW_REQUIRED" in p2["reasons"]

    png = render_pdf_page_png(pdf, 1)
    assert png.startswith(b"\x89PNG\r\n\x1a\n")
    with pytest.raises(ValueError, match="PAGE_OUT_OF_RANGE"):
        render_pdf_page_png(pdf, 3)


def test_full_http_lifecycle_l001_l007_and_independent_audit():
    client, store, files = _make_client()
    headers = {"Origin": "https://rscsiyu-sit.baozun.com", "X-Test-Employee": "emp-rituals-1"}

    # Config & permission boundary
    denied = client.get("/api/p4/v1/rituals/price-audit/config", headers={**headers, "X-Test-Employee": "emp-denied"})
    assert denied.status_code == 403
    cfg_resp = client.get("/api/p4/v1/rituals/price-audit/config", headers=headers)
    assert cfg_resp.status_code == 200
    assert cfg_resp.json()["channel_shops"] == CHANNEL_SHOPS

    pdf = _make_minimal_pdf([["1105678 Sakura Body Cream RMB 185.00", "1105679 =SUM(A1) Foam RMB 95.00"], []])
    pdf_sha = hashlib.sha256(pdf).hexdigest()

    # Non-PDF rejected
    bad_pdf = client.post(
        "/api/p4/v1/rituals/price-audit/pdf-inspections",
        headers=headers,
        files=[("files", ("bad.pdf", b"NOT_A_PDF", "application/pdf"))],
    )
    assert bad_pdf.status_code == 422

    # In-memory PDF inspection & page render MUST NOT write to Core NAS
    ins_resp = client.post(
        "/api/p4/v1/rituals/price-audit/pdf-inspections",
        headers=headers,
        files=[("files", ("launch.pdf", pdf, "application/pdf"))],
        data={"page_ranges": json.dumps({"0": "1-2"})},
    )
    assert ins_resp.status_code == 200
    doc_info = ins_resp.json()["documents"][0]
    assert doc_info["sha256"] == pdf_sha

    render_resp = client.post(
        "/api/p4/v1/rituals/price-audit/pdf-page-render",
        headers=headers,
        files={"file": ("launch.pdf", pdf, "application/pdf")},
        data={"page": "1"},
    )
    assert render_resp.status_code == 200
    assert render_resp.content.startswith(b"\x89PNG\r\n\x1a\n")
    assert files.upload_count == 0

    cand_by_code = {c["code"]: c for c in doc_info["candidates"]}
    base_review = {
        "batch_id": "20261226-LAUNCH",
        "documents": [pdf_sha],
        "selected_pages": {pdf_sha: [1, 2]},
        "scope_attested": {pdf_sha: True},
        "page_reviews": {pdf_sha: [1, 2]},
        "page_notes": {pdf_sha: {"1": "已查看第1页", "2": "第2页无文字，已人工核对无新增款号"}},
        "rows": [
            {
                "code": "1105678",
                "name": "Sakura Body Cream",
                "specification": "200ml",
                "price_minor": 18500,
                "currency": "CNY",
                "price_field": "base_sale_price",
                "channels": ["mini_program", "wechat_shop"],
                "source_regions": cand_by_code["1105678"]["regions"],
                "confirmation_note": "已核对",
            },
            {
                "code": "1105679",
                "name": "=SUM(A1) Jing Foam",
                "specification": "200ml",
                "price_minor": 9500,
                "currency": "CNY",
                "price_field": "base_sale_price",
                "channels": ["mini_program", "wechat_shop"],
                "source_regions": cand_by_code["1105679"]["regions"],
                "confirmation_note": "已核对",
            },
        ],
        "excluded_codes": {},
    }

    # Missing image page note -> 422 IMAGE_PAGE_REVIEW_NOTE_REQUIRED
    bad_note = deepcopy(base_review)
    bad_note["page_notes"][pdf_sha]["2"] = ""
    r_bad_note = client.post(
        "/api/p4/v1/rituals/price-audit/preparations",
        headers={**headers, "Idempotency-Key": "idem-bad-note"},
        files=[("files", ("launch.pdf", pdf, "application/pdf"))],
        data={"review": json.dumps(bad_note)},
    )
    assert r_bad_note.status_code == 422
    assert r_bad_note.json()["detail"] == "IMAGE_PAGE_REVIEW_NOTE_REQUIRED"

    # Missing candidate coverage -> 422 CANDIDATE_COVERAGE_NOT_CONFIRMED
    bad_cov = deepcopy(base_review)
    bad_cov["rows"] = [base_review["rows"][0]]
    r_bad_cov = client.post(
        "/api/p4/v1/rituals/price-audit/preparations",
        headers={**headers, "Idempotency-Key": "idem-bad-cov"},
        files=[("files", ("launch.pdf", pdf, "application/pdf"))],
        data={"review": json.dumps(bad_cov)},
    )
    assert r_bad_cov.status_code == 422
    assert r_bad_cov.json()["detail"] == "CANDIDATE_COVERAGE_NOT_CONFIRMED"

    # Valid preparation + idempotent replay + conflict + lookup (L-001)
    r_prep = client.post(
        "/api/p4/v1/rituals/price-audit/preparations",
        headers={**headers, "Idempotency-Key": "idem-ok-1"},
        files=[("files", ("launch.pdf", pdf, "application/pdf"))],
        data={"review": json.dumps(base_review)},
    )
    assert r_prep.status_code == 200
    body = r_prep.json()
    assert body["approved"] is True
    task = body["task"]
    tid = task["task_id"]
    assert task["execution_contract"] == EXECUTION_CONTRACT
    assert task["state"] == "PREPARED"
    assert files.upload_count >= 2  # confirmed-standard.json + source pdf

    r_replay = client.post(
        "/api/p4/v1/rituals/price-audit/preparations",
        headers={**headers, "Idempotency-Key": "idem-ok-1"},
        files=[("files", ("launch.pdf", pdf, "application/pdf"))],
        data={"review": json.dumps(base_review)},
    )
    assert r_replay.status_code == 200
    assert r_replay.json()["task"]["task_id"] == tid

    diff_review = deepcopy(base_review)
    diff_review["batch_id"] = "20261226-OTHER"
    r_conflict = client.post(
        "/api/p4/v1/rituals/price-audit/preparations",
        headers={**headers, "Idempotency-Key": "idem-ok-1"},
        files=[("files", ("launch.pdf", pdf, "application/pdf"))],
        data={"review": json.dumps(diff_review)},
    )
    assert r_conflict.status_code == 409

    r_lookup = client.get(
        "/api/p4/v1/rituals/price-audit/preparations",
        params={"idempotency_key": "idem-ok-1"},
        headers=headers,
    )
    assert r_lookup.status_code == 200
    assert r_lookup.json()["found"] is True
    assert r_lookup.json()["task"]["task_id"] == tid

    # Cross-employee isolation
    r_other = client.get(
        f"/api/p4/v1/rituals/price-audit/tasks/{tid}",
        headers={**headers, "X-Test-Employee": "emp-rituals-2"},
    )
    assert r_other.status_code == 404

    # Collection state & L-001 cancel lock during COLLECTING
    assert client.post(
        f"/api/p4/v1/rituals/price-audit/tasks/{tid}/collection-state",
        headers=headers,
        json={"phase": "COLLECTING"},
    ).status_code == 200
    r_cancel_busy = client.post(f"/api/p4/v1/rituals/price-audit/tasks/{tid}/cancel", headers=headers)
    assert r_cancel_busy.status_code == 409

    assert client.post(
        f"/api/p4/v1/rituals/price-audit/tasks/{tid}/collection-state",
        headers=headers,
        json={"phase": "PAUSED", "channel": "wechat_shop", "reason": "ACCESS", "stage": "products", "issue": "FORBIDDEN"},
    ).status_code == 200

    # Bad captures (wrong wechat shop / drifted mini / truncated wechat) rejected
    for kwargs in (
        {"wechat_shop_id": "wx9999999999999999"},
        {"drift_mini": True},
        {"truncate_wechat": True},
    ):
        bad_caps = _valid_captures(
            ["1105678", "1105679"],
            mini_prices={"1105678": "185.00", "1105679": "95.00"},
            wechat_prices={"1105678": 18500, "1105679": 9500},
            **kwargs,
        )
        r_bad_cap = client.post(
            f"/api/p4/v1/rituals/price-audit/tasks/{tid}/captures",
            headers=headers,
            json={"standard_sha256": task["standard_sha256"], "captures": bad_caps},
        )
        assert r_bad_cap.status_code == 422

    # Valid dual-channel capture: 1105678 PASS on both, 1105679 FAIL on wechat (99.00 vs 95.00)
    good_caps = _valid_captures(
        ["1105678", "1105679"],
        mini_prices={"1105678": "185.00", "1105679": "95.00"},
        wechat_prices={"1105678": 18500, "1105679": 9900},
    )
    r_cap = client.post(
        f"/api/p4/v1/rituals/price-audit/tasks/{tid}/captures",
        headers=headers,
        json={"standard_sha256": task["standard_sha256"], "captures": good_caps},
    )
    assert r_cap.status_code == 200
    done_task = r_cap.json()["task"]
    assert done_task["state"] == "COMPLETED"
    assert done_task["review_outcome"] == "FAIL"
    assert done_task["result"]["counts"]["PASS"] == 1
    assert done_task["result"]["counts"]["FAIL"] == 1

    # Output ZIP report has formula-safe CSV & HTML
    out_files = done_task["file_archive"]["output"]["files"]
    assert len(out_files) == 1
    report_zip_id = out_files[0]["file_id"]
    dl_resp = client.get(f"/api/p4/v1/rituals/price-audit/tasks/{tid}/files/{report_zip_id}", headers=headers)
    assert dl_resp.status_code == 200
    with zipfile.ZipFile(BytesIO(dl_resp.content)) as zf:
        csv_text = zf.read("review-report.csv").decode("utf-8-sig")
        rows_csv = list(csv.reader(StringIO(csv_text)))
        assert any(r[1].startswith("'=SUM(A1)") for r in rows_csv[1:])
        html_text = zf.read("review-report.html").decode("utf-8")
        assert "20261226-LAUNCH" in html_text

    # Idempotent capture replay succeeds; different capture on finalized task -> 409
    r_cap_replay = client.post(
        f"/api/p4/v1/rituals/price-audit/tasks/{tid}/captures",
        headers=headers,
        json={"standard_sha256": task["standard_sha256"], "captures": good_caps},
    )
    assert r_cap_replay.status_code == 200

    alt_caps = _valid_captures(
        ["1105678", "1105679"],
        mini_prices={"1105678": "185.00", "1105679": "95.00"},
        wechat_prices={"1105678": 18500, "1105679": 9500},
    )
    r_cap_conflict = client.post(
        f"/api/p4/v1/rituals/price-audit/tasks/{tid}/captures",
        headers=headers,
        json={"standard_sha256": task["standard_sha256"], "captures": alt_caps},
    )
    assert r_cap_conflict.status_code == 409

    # 180-day retention expired file -> 410 FILE_RETENTION_EXPIRED (L-007)
    files.expired_ids.add(report_zip_id)
    r_expired = client.get(f"/api/p4/v1/rituals/price-audit/tasks/{tid}/files/{report_zip_id}", headers=headers)
    assert r_expired.status_code == 410

    # Separate prepared task can be cancelled cleanly
    r_prep2 = client.post(
        "/api/p4/v1/rituals/price-audit/preparations",
        headers={**headers, "Idempotency-Key": "idem-cancel-1"},
        files=[("files", ("launch.pdf", pdf, "application/pdf"))],
        data={"review": json.dumps(base_review)},
    )
    tid2 = r_prep2.json()["task"]["task_id"]
    r_cancel_ok = client.post(f"/api/p4/v1/rituals/price-audit/tasks/{tid2}/cancel", headers=headers)
    assert r_cancel_ok.status_code == 200
    assert r_cancel_ok.json()["task"]["state"] == "CANCELLED"


def test_sit_config_validation():
    good_env = {
        "ENV_ORIGIN": "sit",
        "OPS_RITUALS_REVIEW_CONFIG_JSON": json.dumps({
            "public_origin": "https://rscsiyu-sit.baozun.com",
            "core_origin": "https://rscsiyu-sit.baozun.com",
            "brand_id": RITUALS_BRAND_ID,
            "application_id": APPLICATION_ID,
            "shop_id": SHOP_ID,
            "workspace_secret_env": "OPS_P4_RITUALS_WORKSPACE_SECRET",
            "channel_shops": CHANNEL_SHOPS,
        }),
    }
    cfg = load_sit_config(good_env)
    assert cfg["channel_shops"] == CHANNEL_SHOPS

    with pytest.raises(ValueError):
        load_sit_config({**good_env, "ENV_ORIGIN": "production"})
    bad_shops = json.loads(good_env["OPS_RITUALS_REVIEW_CONFIG_JSON"])
    bad_shops["channel_shops"] = {"mini_program": "118", "wechat_shop": "invalid"}
    with pytest.raises(ValueError):
        load_sit_config({**good_env, "OPS_RITUALS_REVIEW_CONFIG_JSON": json.dumps(bad_shops)})
'''


def _has_p4_runtime_deps(python_exe: str) -> bool:
    code = "import fastapi, pydantic, pdfplumber, pypdfium2, httpx, pytest, multipart"
    proc = subprocess.run([python_exe, "-c", code], capture_output=True)
    return proc.returncode == 0


def _ensure_acceptance_python() -> str:
    override = os.environ.get("P4_ACCEPTANCE_PYTHON")
    if override and Path(override).is_file() and _has_p4_runtime_deps(override):
        return override
    if _has_p4_runtime_deps(sys.executable):
        return sys.executable
    req_hash = hashlib.sha256(REQUIREMENTS_CI.read_bytes()).hexdigest()[:12]
    venv_dir = Path(tempfile.gettempdir()) / f"ops-p4-acceptance-venv-{req_hash}"
    venv_python = venv_dir / ("Scripts" if os.name == "nt" else "bin") / ("python.exe" if os.name == "nt" else "python")
    if not (venv_python.is_file() and _has_p4_runtime_deps(str(venv_python))):
        subprocess.run([sys.executable, "-m", "venv", str(venv_dir)], check=True)
        subprocess.run(
            [str(venv_python), "-m", "pip", "install", "--disable-pip-version-check", "--quiet", "-r", str(REQUIREMENTS_CI)],
            check=True,
        )
    return str(venv_python)


class TestREQ2026122615RitualsP4Backend(unittest.TestCase):
    def test_required_files_isolation_dockerfile_and_entrypoint(self) -> None:
        other_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.IGNORECASE)
        for path in REQUIRED_FILES:
            self.assertTrue(path.is_file(), f"Missing Rituals backend file: {path.relative_to(REPO_ROOT).as_posix()}")
            text = path.read_text(encoding="utf-8")
            match = other_re.search(text)
            self.assertIsNone(
                match,
                f"Cross-brand token {match.group(0) if match else ''} leaked into {path.relative_to(REPO_ROOT).as_posix()}",
            )

        dockerfile = (FUNCTIONS_DIR / "Dockerfile.rituals").read_text(encoding="utf-8")
        self.assertIn("p4.rituals.sit_runtime", dockerfile)
        self.assertIn("pdfplumber", dockerfile)
        self.assertIn("pypdfium2", dockerfile)
        self.assertIn("sha256:1c609a6aef501553804ae2c2f84e91f82025839b49faeb820314cbd327c85b73", dockerfile)

        entrypoint = (FUNCTIONS_DIR / "delivery" / "p4" / "container-entrypoint.sh").read_text(encoding="utf-8")
        self.assertIn("rituals-review-shanghai-sit", entrypoint)
        self.assertIn("p4.rituals.sit_runtime", entrypoint)

    def test_locked_pytest_acceptance_suite(self) -> None:
        py = _ensure_acceptance_python()
        with tempfile.TemporaryDirectory(prefix="req_20261226_15_") as tmp:
            test_file = Path(tmp) / "test_rituals_acceptance.py"
            test_file.write_text(PYTEST_ACCEPTANCE_SCRIPT, encoding="utf-8")
            env = {**os.environ, "PYTHONPATH": str(FUNCTIONS_DIR)}
            proc = subprocess.run(
                [py, "-m", "pytest", "-v", str(test_file)],
                cwd=str(FUNCTIONS_DIR),
                env=env,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=180,
            )
            if proc.returncode != 0:
                self.fail(
                    f"Locked REQ-20261226-15 pytest acceptance failed (exit {proc.returncode}):\n"
                    f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
                )


if __name__ == "__main__":
    unittest.main()
