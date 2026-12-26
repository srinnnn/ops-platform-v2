"""Locked acceptance tests for REQ-20261226-07: BAPE P4 price verification backend module."""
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
BAPE_DIR = FUNCTIONS_DIR / "p4" / "bape"
REQUIREMENTS_CI = FUNCTIONS_DIR / "requirements-ci.txt"

OTHER_BRAND_TOKENS = (
    "af",
    "anf",
    "hco",
    "abercrombie",
    "hollister",
    "aape",
    "rapido",
    "rituals",
    "biore",
)

REQUIRED_FILES = (
    BAPE_DIR / "__init__.py",
    BAPE_DIR / "domain.py",
    BAPE_DIR / "workbooks.py",
    BAPE_DIR / "catalog_exports.py",
    BAPE_DIR / "inventory.py",
    BAPE_DIR / "engine.py",
    BAPE_DIR / "service.py",
    BAPE_DIR / "sit_runtime.py",
    FUNCTIONS_DIR / "Dockerfile.bape",
    FUNCTIONS_DIR / "Dockerfile.bape.dockerignore",
)

PYTEST_ACCEPTANCE_SCRIPT = r'''
from __future__ import annotations

import csv
import hashlib
from io import BytesIO
import json
import zipfile

from fastapi.testclient import TestClient
import openpyxl
import pytest

from p4.core_files import FileArchiveError
from p4.core_service_files import FILE_RETENTION_EXPIRED_CODE
from p4.runtime_base import ReviewServiceConfig, create_review_service_app
from p4.workspace_store import RETENTION_STATE_DETAIL_PRUNED

from p4.bape.domain import (
    APPLICATION_ID,
    BAPE_BRAND_ID,
    EXECUTION_CONTRACT,
    SHOP_ID,
    STORE_NAME,
    CaptureMetadata,
    PriceMapping,
)
from p4.bape.workbooks import inspect_workbook, parse_price_rows, validate_workbook_mapping
from p4.bape.inventory import compute_inventory_sha256
from p4.bape.engine import run_price_verification
from p4.bape.service import BapeReviewModule
from p4.bape.sit_runtime import load_sit_config


GOLDEN_INVENTORY_SHA256 = "c008373cbca1e2def4d0a15cfad75c5092f52b6cd9bd0fe459ab4fa53bf00720"


def _make_xlsx(sheets: dict[str, list[list[object]]]) -> bytes:
    wb = openpyxl.Workbook()
    first = True
    for name, rows in sheets.items():
        ws = wb.active if first else wb.create_sheet(title=name)
        ws.title = name
        first = False
        for r_idx, row in enumerate(rows, 1):
            for c_idx, val in enumerate(row, 1):
                cell = ws.cell(row=r_idx, column=c_idx, value=val)
                if isinstance(val, str) and not val.startswith("="):
                    cell.number_format = "@"
    buf = BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _make_catalog_zip(spu_rows: list[list[object]], sku_rows: list[list[object]], member_name: str = "export-1.xlsx") -> bytes:
    spu_header = [""] * 24
    spu_header[0] = "商品编码"
    spu_header[1] = "商品ID"
    spu_header[13] = "价格类型"
    spu_header[23] = "状态"

    sku_header = [""] * 7
    sku_header[0] = "商品编码"
    sku_header[1] = "SKU编码"
    sku_header[2] = "SKU ID"
    sku_header[4] = "销售价"
    sku_header[5] = "吊牌价"
    sku_header[6] = "是否禁用"

    wb_bytes = _make_xlsx({
        "SPU信息": [spu_header, *spu_rows],
        "SKU信息": [sku_header, *sku_rows],
    })
    buf = BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(member_name, wb_bytes)
    return buf.getvalue()


def _spu_row(code: str, pid: str, status: str = "销售中", price_type: str = "SKU") -> list[object]:
    row = [""] * 24
    row[0] = code
    row[1] = pid
    row[13] = price_type
    row[23] = status
    return row


def _sku_row(code: str, sku: str, sid: str, sale: str, tag: str, disabled: str = "否") -> list[object]:
    return [code, sku, sid, "", sale, tag, disabled]


class _FakeAuthorizer:
    def __init__(self, allowed_owners: dict[str, set[str]]):
        self.allowed_owners = allowed_owners

    def authenticate(self, request, *, brand_id: str, application_id: str, actions):
        emp = request.headers.get("X-Test-Employee", "emp-bape-1")
        grants = self.allowed_owners.get(emp, set())
        if not set(actions).issubset(grants):
            from fastapi import HTTPException
            raise HTTPException(403, "PERMISSION_DENIED")
        return emp


class _MemoryTaskStore:
    def __init__(self):
        self.tasks: dict[str, dict] = {}
        self.idempotency: dict[tuple[str, str, str, str], tuple[str, str]] = {}
        self.counter = 0

    def create(self, *, scope, owner: str, idempotency_key: str, fields: dict, projector=None) -> dict:
        from copy import deepcopy
        from fastapi import HTTPException
        from p4.core_files import digest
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
            "revision": 1,
            "_pilot_archive": {},
        }
        self.tasks[task_id] = task
        self.idempotency[key] = (task_id, fp)
        return deepcopy(task)

    def get(self, task_id: str, *, scope) -> dict:
        from copy import deepcopy
        from fastapi import HTTPException
        row = self.tasks.get(task_id)
        if not row or (row["brand_id"], row["application_id"]) != scope:
            raise HTTPException(404, "TASK_NOT_FOUND")
        return deepcopy(row)

    def list(self, *, scope, owner: str, cursor: str = "0", idempotency_key: str | None = None) -> dict:
        from copy import deepcopy
        items = [
            deepcopy(t) for t in self.tasks.values()
            if (t["brand_id"], t["application_id"]) == scope and t["employee_id"] == owner
        ]
        if idempotency_key is not None:
            hit = self.idempotency.get((scope[0], scope[1], owner, idempotency_key))
            items = [deepcopy(self.tasks[hit[0]])] if hit else []
        return {"items": items, "next_cursor": None}

    def mutate(self, task_id: str, *, scope, transition, projector=None) -> dict:
        from copy import deepcopy
        from fastapi import HTTPException
        row = self.tasks.get(task_id)
        if not row or (row["brand_id"], row["application_id"]) != scope:
            raise HTTPException(404, "TASK_NOT_FOUND")
        updated = deepcopy(row)
        transition(updated)
        updated["revision"] = row.get("revision", 1) + 1
        self.tasks[task_id] = updated
        return deepcopy(updated)


class _MemoryFileGateway:
    """Implements the exact ReviewFileGateway interface from functions/p4/workspace_store.py."""

    def __init__(self):
        self.uploads: list[dict] = []
        self.by_op: dict[str, bytes] = {}
        self.file_ids_by_op: dict[str, str] = {}
        self.expired_ops: set[str] = set()
        self.counter = 0

    def upload_archived(self, task: dict, item: dict, content: bytes) -> str:
        op_id = str(item.get("operation_id") or f"op-{self.counter + 1}")
        if op_id in self.file_ids_by_op:
            return self.file_ids_by_op[op_id]
        self.counter += 1
        fid = f"file-{self.counter}"
        self.by_op[op_id] = content
        self.file_ids_by_op[op_id] = fid
        self.uploads.append({"file_id": fid, "operation_id": op_id, "item": dict(item), "size": len(content)})
        return fid

    def recover_receipt(self, task: dict, item: dict) -> str | None:
        op_id = str(item.get("operation_id") or "")
        return self.file_ids_by_op.get(op_id)

    def download_original(
        self, task: dict, *, operation_id: str, expected_size: int, expected_sha256: str,
    ) -> bytes:
        if operation_id in self.expired_ops:
            raise FileArchiveError(FILE_RETENTION_EXPIRED_CODE)
        data = self.by_op.get(operation_id)
        if data is None:
            raise FileArchiveError("ORIGINAL_NOT_FOUND")
        if len(data) != expected_size or hashlib.sha256(data).hexdigest() != expected_sha256:
            raise FileArchiveError("ORIGINAL_INTEGRITY_MISMATCH")
        return data


def test_cross_layer_golden_inventory_sha256():
    digest = compute_inventory_sha256(
        [("10", "0012345678901"), ("2", "0ZXSWM001151R")],
        [
            ("20", "001234567890101", "0012345678901", 129900, True),
            ("3", "0ZXSWM001151R01", "0ZXSWM001151R", 89950, False),
        ],
    )
    assert digest == GOLDEN_INVENTORY_SHA256


def test_workbook_inspection_mapping_and_formula_rejection():
    xlsx = _make_xlsx({
        "核价表": [
            ["商品编码", "到手价"],
            ["0012345678901", "1299.00"],
            ["0ZXSWM001151R", "=100*8.99"],
        ]
    })
    preview = inspect_workbook(xlsx, "target.xlsx")
    assert preview["mapping_confirmation_required"] is True
    assert preview["sha256"] == hashlib.sha256(xlsx).hexdigest()
    assert preview["sheets"][0]["name"] == "核价表"
    assert preview["sheets"][0]["rows"][1]["values"][0] == "0012345678901"

    mapping = PriceMapping(sheet="核价表", header_row=1, code_column=1, price_column=2, grain="PLU")
    validate_workbook_mapping(xlsx, mapping, require_target=True)
    rows = parse_price_rows(xlsx, mapping)
    assert rows[0].code == "0012345678901"
    assert rows[0].state == "VALID"
    assert rows[1].state == "INVALID"
    assert any("FORMULA" in issue for issue in rows[1].issues)

    # Product column forbidden for PLU grain
    with pytest.raises(Exception):
        PriceMapping(sheet="核价表", header_row=1, code_column=1, price_column=2, grain="PLU", product_column=3)


def test_end_to_end_verification_engine_diff_and_csv_escape():
    standard_xlsx = _make_xlsx({
        "核价表": [
            ["PLU", "目标价"],
            ["0012345678901", "1299.00"],
            ["0ZXSWM001151R", "799.00"],
        ]
    })
    capture_zip = _make_catalog_zip(
        [
            _spu_row("0012345678901", "10", "销售中"),
            _spu_row("0ZXSWM001151R", "2", "仓库中"),
        ],
        [
            _sku_row("0012345678901", "001234567890101", "20", "1299.00", "1599.00", "否"),
            _sku_row("0ZXSWM001151R", "0ZXSWM001151R01", "3", "899.50", "1299.00", "是"),
        ],
    )
    task = {
        "task_id": "a" * 32,
        "brand_id": BAPE_BRAND_ID,
        "application_id": APPLICATION_ID,
        "shop_id": SHOP_ID,
        "standard_sha256": hashlib.sha256(standard_xlsx).hexdigest(),
        "parameters": {"mapping": {"sheet": "核价表", "header_row": 1, "code_column": 1, "price_column": 2, "grain": "PLU"}},
        "inventory": {
            "operator_id": "123",
            "expected_products": 2,
            "expected_skus": 2,
            "expected_parts": 1,
            "inventory_sha256": GOLDEN_INVENTORY_SHA256,
        },
    }
    meta = CaptureMetadata(
        export_task_id="101",
        file_name="catalog.zip",
        sha256=hashlib.sha256(capture_zip).hexdigest(),
        size=len(capture_zip),
        created_at="2026-12-26T10:00:00+08:00",
        downloaded_at="2026-12-26T10:01:00+08:00",
        workbook_count=1,
        operator_id="123",
    )
    out = run_price_verification(task=task, standard_bytes=standard_xlsx, capture_bytes=capture_zip, metadata=meta)
    assert out["result"]["verification_result"] == "DIFFERENCES"
    assert out["result"]["matched_skus"] == 1
    assert out["result"]["different_skus"] == 1
    assert out["result"]["compared_skus"] == 2
    assert out["result"]["issues"] == 0
    assert len(out["differences_preview"]) == 1

    with zipfile.ZipFile(BytesIO(out["package_bytes"])) as zf:
        names = set(zf.namelist())
        assert {"summary.json", "details.csv", "differences.csv", "exceptions.csv", "capture.zip", "capture.json"}.issubset(names)

    # Tampering inventory_sha256 must raise BAPE_INVENTORY_CHANGED
    tampered_task = {**task, "inventory": {**task["inventory"], "inventory_sha256": "0" * 64}}
    with pytest.raises(Exception) as exc_info:
        run_price_verification(task=tampered_task, standard_bytes=standard_xlsx, capture_bytes=capture_zip, metadata=meta)
    assert "BAPE_INVENTORY_CHANGED" in str(exc_info.value)


def test_http_routes_l001_lifecycle_isolation_and_180d_retention():
    store = _MemoryTaskStore()
    files = _MemoryFileGateway()
    auth = _FakeAuthorizer({
        "emp-bape-1": {"view", "execute", "file.upload", "file.download"},
        "emp-other": {"view", "execute", "file.upload", "file.download"},
        "emp-denied": set(),
    })
    cfg = ReviewServiceConfig(
        public_origin="https://rscsiyu-sit.baozun.com",
        core_origin="https://rscsiyu-sit.baozun.com",
        allowed_scopes=frozenset({(BAPE_BRAND_ID, APPLICATION_ID)}),
    )
    app = create_review_service_app(
        cfg,
        modules=[BapeReviewModule()],
        authorizer=auth,
        store=store,
        files=files,
    )
    client = TestClient(app)
    headers = {"Origin": "https://rscsiyu-sit.baozun.com", "X-Test-Employee": "emp-bape-1"}

    # 1) Inspection MUST be in-memory only (zero Core NAS uploads)
    standard_xlsx = _make_xlsx({
        "核价表": [
            ["PLU", "目标价"],
            ["0012345678901", "1299.00"],
        ]
    })
    r_insp = client.post(
        "/api/p4/v1/bape/price-verifications/inspection",
        data={"brand_id": BAPE_BRAND_ID, "application_id": APPLICATION_ID, "shop_id": SHOP_ID},
        files={"file": ("bape.xlsx", standard_xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        headers=headers,
    )
    assert r_insp.status_code == 200, r_insp.text
    assert len(files.uploads) == 0, "Inspection must NEVER write to Core NAS"

    # 2) Preparation archives original once and is idempotent
    mapping_json = json.dumps({"sheet": "核价表", "header_row": 1, "code_column": 1, "price_column": 2, "grain": "PLU"})
    r_prep1 = client.post(
        "/api/p4/v1/bape/price-verifications/preparations",
        data={"brand_id": BAPE_BRAND_ID, "application_id": APPLICATION_ID, "shop_id": SHOP_ID, "mapping": mapping_json},
        files={"file": ("bape.xlsx", standard_xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        headers={**headers, "Idempotency-Key": "idem-bape-001"},
    )
    assert r_prep1.status_code in (200, 201), r_prep1.text
    task_id = r_prep1.json()["task_id"]
    assert r_prep1.json()["execution_contract"] == EXECUTION_CONTRACT
    assert r_prep1.json()["state"] == "PREPARED"
    assert len(files.uploads) == 1

    # Lookup by idempotency_key
    r_lookup = client.get(
        f"/api/p4/v1/bape/price-verifications/preparations?brand_id={BAPE_BRAND_ID}&application_id={APPLICATION_ID}&shop_id={SHOP_ID}&idempotency_key=idem-bape-001",
        headers=headers,
    )
    assert r_lookup.status_code == 200
    assert r_lookup.json()["status"] == "FOUND"
    assert r_lookup.json()["task"]["task_id"] == task_id

    # Cross-owner isolation
    r_other = client.get(
        f"/api/p4/v1/bape/price-verifications/tasks/{task_id}?brand_id={BAPE_BRAND_ID}&application_id={APPLICATION_ID}&shop_id={SHOP_ID}",
        headers={"Origin": "https://rscsiyu-sit.baozun.com", "X-Test-Employee": "emp-other"},
    )
    assert r_other.status_code in (403, 404)

    # Wrong shop rejected
    r_wrong_shop = client.get(
        f"/api/p4/v1/bape/price-verifications/tasks/{task_id}?brand_id={BAPE_BRAND_ID}&application_id={APPLICATION_ID}&shop_id=99",
        headers=headers,
    )
    assert r_wrong_shop.status_code == 404

    # 3) Inventory -> EXPORT_SUBMITTING -> cancel MUST BE BLOCKED (L-001)
    r_inv = client.post(
        f"/api/p4/v1/bape/price-verifications/tasks/{task_id}/inventory?brand_id={BAPE_BRAND_ID}&application_id={APPLICATION_ID}&shop_id={SHOP_ID}",
        json={
            "operator_id": "123",
            "submitted_after": "2026-12-26T10:00:00+08:00",
            "expected_products": 2,
            "expected_skus": 2,
            "expected_parts": 1,
            "selling_count": 1,
            "warehouse_count": 1,
            "selling_ids_sha256": "a" * 64,
            "baseline_ids": ["99"],
            "inventory_sha256": GOLDEN_INVENTORY_SHA256,
        },
        headers=headers,
    )
    assert r_inv.status_code == 200, r_inv.text
    assert r_inv.json()["state"] == "INVENTORY_READY"

    r_sub = client.post(
        f"/api/p4/v1/bape/price-verifications/tasks/{task_id}/export-state?brand_id={BAPE_BRAND_ID}&application_id={APPLICATION_ID}&shop_id={SHOP_ID}",
        json={"phase": "EXPORT_SUBMITTING"},
        headers=headers,
    )
    assert r_sub.status_code == 200, r_sub.text
    assert r_sub.json()["state"] == "EXPORT_SUBMITTING"

    # Attempt to cancel after export submitting MUST return 409 EXPORT_ALREADY_SUBMITTED
    r_cancel = client.post(
        f"/api/p4/v1/bape/price-verifications/tasks/{task_id}/export-state?brand_id={BAPE_BRAND_ID}&application_id={APPLICATION_ID}&shop_id={SHOP_ID}",
        json={"phase": "CANCELLED"},
        headers=headers,
    )
    assert r_cancel.status_code == 409
    assert "EXPORT_ALREADY_SUBMITTED" in r_cancel.text

    # 4) Capture upload completes verification and archives result zip
    capture_zip = _make_catalog_zip(
        [_spu_row("0012345678901", "10", "销售中"), _spu_row("0ZXSWM001151R", "2", "仓库中")],
        [_sku_row("0012345678901", "001234567890101", "20", "1299.00", "1599.00", "否"),
         _sku_row("0ZXSWM001151R", "0ZXSWM001151R01", "3", "899.50", "1299.00", "是")],
    )
    meta_json = json.dumps({
        "export_task_id": "101",
        "file_name": "catalog.zip",
        "sha256": hashlib.sha256(capture_zip).hexdigest(),
        "size": len(capture_zip),
        "created_at": "2026-12-26T10:00:05+08:00",
        "downloaded_at": "2026-12-26T10:00:30+08:00",
        "workbook_count": 1,
        "operator_id": "123",
    })
    r_cap = client.post(
        f"/api/p4/v1/bape/price-verifications/tasks/{task_id}/capture?brand_id={BAPE_BRAND_ID}&application_id={APPLICATION_ID}&shop_id={SHOP_ID}",
        data={"metadata": meta_json},
        files={"file": ("catalog.zip", capture_zip, "application/zip")},
        headers=headers,
    )
    assert r_cap.status_code == 200, r_cap.text
    body = r_cap.json()
    assert body["state"] == "COMPLETED"
    assert body["result"]["verification_result"] == "PASS"
    assert body["result"]["matched_skus"] == 1
    assert body["result_file"]["file_id"]

    # 5) 180-day pruned task & expired download returns 410 FILE_RETENTION_EXPIRED
    pruned_id = "f" * 32
    store.tasks[pruned_id] = {
        "task_id": pruned_id,
        "employee_id": "emp-bape-1",
        "brand_id": BAPE_BRAND_ID,
        "application_id": APPLICATION_ID,
        "shop_id": SHOP_ID,
        "state": "COMPLETED",
        "retention_state": RETENTION_STATE_DETAIL_PRUNED,
        "original_file": {"file_id": "expired-orig", "operation_id": "op-expired-orig", "name": "old.xlsx", "size": 100, "sha256": "b" * 64},
        "result": {"verification_result": "PASS", "matched_skus": 5, "different_skus": 0, "compared_skus": 5, "issues": 0, "input_rows": 5},
        "revision": 2,
        "_pilot_archive": {},
    }
    files.expired_ops.add("op-expired-orig")
    r_pruned = client.get(
        f"/api/p4/v1/bape/price-verifications/tasks/{pruned_id}?brand_id={BAPE_BRAND_ID}&application_id={APPLICATION_ID}&shop_id={SHOP_ID}",
        headers=headers,
    )
    assert r_pruned.status_code == 200
    assert r_pruned.json()["retention_state"] == RETENTION_STATE_DETAIL_PRUNED

    r_exp = client.get(
        f"/api/p4/v1/bape/price-verifications/tasks/{pruned_id}/original?brand_id={BAPE_BRAND_ID}&application_id={APPLICATION_ID}&shop_id={SHOP_ID}",
        headers=headers,
    )
    assert r_exp.status_code == 410
    assert FILE_RETENTION_EXPIRED_CODE in r_exp.text


def test_sit_runtime_config_validation():
    cfg = load_sit_config({
        "ENV_ORIGIN": "sit",
        "OPS_BAPE_REVIEW_CONFIG_JSON": json.dumps({
            "public_origin": "https://rscsiyu-sit.baozun.com",
            "core_origin": "https://rscsiyu-sit.baozun.com",
            "brand_id": BAPE_BRAND_ID,
            "application_id": APPLICATION_ID,
            "shop_id": SHOP_ID,
            "workspace_secret_env": "OPS_P4_BAPE_WORKSPACE_SECRET",
        }),
    })
    assert cfg["brand_id"] == BAPE_BRAND_ID
    assert cfg["shop_id"] == SHOP_ID
    with pytest.raises(ValueError):
        load_sit_config({"ENV_ORIGIN": "prod", "OPS_BAPE_REVIEW_CONFIG_JSON": "{}"})
'''


def _has_p4_runtime_deps(python_exe: str) -> bool:
    probe = subprocess.run(
        [python_exe, "-c", "import fastapi, httpx, pydantic, openpyxl, pytest"],
        capture_output=True,
        text=True,
    )
    return probe.returncode == 0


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


class TestREQ2026122607BapeP4Backend(unittest.TestCase):
    def test_required_files_isolation_and_docker_wiring(self) -> None:
        other_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.IGNORECASE)
        for path in REQUIRED_FILES:
            self.assertTrue(path.is_file(), f"Missing required BAPE backend file: {path.relative_to(REPO_ROOT).as_posix()}")
            text = path.read_text(encoding="utf-8")
            match = other_re.search(text)
            self.assertIsNone(
                match,
                f"Cross-brand token {match.group(0) if match else ''} leaked into {path.relative_to(REPO_ROOT).as_posix()}",
            )

        dockerfile = (FUNCTIONS_DIR / "Dockerfile.bape").read_text(encoding="utf-8")
        self.assertIn("p4.bape.sit_runtime", dockerfile)
        self.assertIn("sha256:1c609a6aef501553804ae2c2f84e91f82025839b49faeb820314cbd327c85b73", dockerfile)

        entrypoint = (FUNCTIONS_DIR / "delivery" / "p4" / "container-entrypoint.sh").read_text(encoding="utf-8")
        self.assertIn("bape-review-shanghai-sit", entrypoint)
        self.assertIn("p4.bape.sit_runtime", entrypoint)

    def test_locked_pytest_acceptance_suite(self) -> None:
        py = _ensure_acceptance_python()
        with tempfile.TemporaryDirectory(prefix="req_20261226_07_") as tmp:
            test_file = Path(tmp) / "test_bape_acceptance.py"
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
                    f"Locked REQ-20261226-07 pytest acceptance failed (exit {proc.returncode}):\n"
                    f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
                )


if __name__ == "__main__":
    unittest.main()
