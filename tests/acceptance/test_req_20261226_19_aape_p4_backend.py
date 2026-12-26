"""Locked acceptance tests for REQ-20261226-19: AAPE P4 price verification backend module."""
from __future__ import annotations

import csv
import hashlib
from io import BytesIO
import json
from pathlib import Path
import re
import sys
import unittest
import zipfile

REPO_ROOT = Path(__file__).resolve().parents[2]
FUNCTIONS_DIR = REPO_ROOT / "functions"
AAPE_DIR = FUNCTIONS_DIR / "p4" / "aape"

OTHER_BRAND_TOKENS = (
    "af", "anf", "hco", "abercrombie", "hollister",
    "bape", "rapido", "rituals", "biore", "columbia", "tory", "burch",
)

REQUIRED_FILES = (
    AAPE_DIR / "__init__.py",
    AAPE_DIR / "domain.py",
    AAPE_DIR / "workbooks.py",
    AAPE_DIR / "catalog_exports.py",
    AAPE_DIR / "inventory.py",
    AAPE_DIR / "engine.py",
    AAPE_DIR / "service.py",
    AAPE_DIR / "sit_runtime.py",
    FUNCTIONS_DIR / "Dockerfile.aape",
    FUNCTIONS_DIR / "Dockerfile.aape.dockerignore",
)


def _make_xlsx(sheets: dict[str, list[list[object]]]) -> bytes:
    import openpyxl

    wb = openpyxl.Workbook()
    first = True
    for name, rows in sheets.items():
        ws = wb.active if first else wb.create_sheet(title=name)
        ws.title = name
        first = False
        for r_idx, row in enumerate(rows, 1):
            for c_idx, val in enumerate(row, 1):
                ws.cell(row=r_idx, column=c_idx, value=val)
    buf = BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _make_export_zip(rows: list[list[str]]) -> bytes:
    csv_buf = BytesIO()
    text_lines = []
    for row in rows:
        text_lines.append(",".join(row))
    csv_buf.write("\ufeff".encode("utf-8") + "\n".join(text_lines).encode("utf-8"))
    zbuf = BytesIO()
    with zipfile.ZipFile(zbuf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("export_1.csv", csv_buf.getvalue())
    return zbuf.getvalue()


class TestREQ2026122619AapeP4Backend(unittest.TestCase):
    def test_required_files_and_cross_brand_isolation(self) -> None:
        for path in REQUIRED_FILES:
            self.assertTrue(path.is_file(), f"Missing required file: {path}")

        token_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.I)
        for path in AAPE_DIR.rglob("*.py"):
            content = path.read_text(encoding="utf-8")
            hits = token_re.findall(content)
            self.assertEqual(hits, [], f"Cross-brand tokens {hits} found in {path}")

        entrypoint = (FUNCTIONS_DIR / "delivery" / "p4" / "container-entrypoint.sh").read_text(encoding="utf-8")
        self.assertIn("aape-review-shanghai-sit", entrypoint)
        dockerfile = (FUNCTIONS_DIR / "Dockerfile.aape").read_text(encoding="utf-8")
        self.assertIn("sha256:1c609a6aef501553804ae2c2f84e91f82025839b49faeb820314cbd327c85b73", dockerfile)

    def test_aape_service_flow_config_injection_and_l001_guards(self) -> None:
        if str(FUNCTIONS_DIR) not in sys.path:
            sys.path.insert(0, str(FUNCTIONS_DIR))
        try:
            import openpyxl  # noqa: F401
            from fastapi.testclient import TestClient
        except ImportError:
            self.skipTest("fastapi/openpyxl not installed in current python")

        from p4.runtime_base import ReviewServiceConfig, create_review_service_app
        from p4.aape.domain import APPLICATION_ID, AapeServiceSettings, EXECUTION_CONTRACT
        from p4.aape.inventory import compute_inventory_sha256
        from p4.aape.service import AapeReviewModule
        from p4.aape.sit_runtime import load_sit_config

        brand_id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        shop_id = "35"
        store_name = "Aape商城"
        settings = AapeServiceSettings(
            brand_id=brand_id,
            application_id=APPLICATION_ID,
            shop_id=shop_id,
            store_name=store_name,
        )

        # Verify load_sit_config requires ENV_ORIGIN=sit and rejects missing shop_id / http origins
        with self.assertRaises(ValueError):
            load_sit_config({"ENV_ORIGIN": "prod"})
        with self.assertRaises(ValueError):
            load_sit_config({
                "ENV_ORIGIN": "sit",
                "OPS_AAPE_REVIEW_CONFIG_JSON": json.dumps({
                    "brand_id": brand_id, "application_id": APPLICATION_ID,
                    "shop_id": "abc", "store_name": store_name,
                    "workspace_secret_env": "OPS_P4_AAPE_WORKSPACE_SECRET",
                    "public_origin": "https://portal.example.test",
                    "core_origin": "https://core.example.test",
                }),
            })
        loaded = load_sit_config({
            "ENV_ORIGIN": "sit",
            "OPS_AAPE_REVIEW_CONFIG_JSON": json.dumps({
                "brand_id": brand_id, "application_id": APPLICATION_ID,
                "shop_id": shop_id, "store_name": store_name,
                "workspace_secret_env": "OPS_P4_AAPE_WORKSPACE_SECRET",
                "public_origin": "https://portal.example.test",
                "core_origin": "https://core.example.test",
            }),
        })
        self.assertEqual(loaded["shop_id"], shop_id)
        self.assertEqual(loaded["brand_id"], brand_id)

        class FakeAuth:
            def authenticate(self, request, *, brand_id, application_id, actions, module_id="P4"):
                return request.headers.get("X-Test-Emp", "emp-aape-1")

        class MemStore:
            def __init__(self):
                self.tasks = {}
                self.by_idem = {}

            def create(self, *, scope, owner, idempotency_key, fields, projector=None):
                key = (scope, owner, idempotency_key)
                if key in self.by_idem:
                    return dict(self.tasks[self.by_idem[key]])
                tid = f"aape-task-{len(self.tasks) + 1}"
                rec = {
                    **fields, "task_id": tid, "employee_id": owner,
                    "brand_id": scope[0], "application_id": scope[1],
                    "revision": 1, "_pilot_archive": {},
                }
                self.tasks[tid] = rec
                self.by_idem[key] = tid
                return dict(rec)

            def get(self, task_id, *, scope):
                from fastapi import HTTPException
                rec = self.tasks.get(task_id)
                if not rec or (rec["brand_id"], rec["application_id"]) != scope:
                    raise HTTPException(404, "TASK_NOT_FOUND")
                return dict(rec)

            def list(self, *, scope, owner, cursor="0", idempotency_key=None):
                items = [
                    dict(v) for v in self.tasks.values()
                    if (v["brand_id"], v["application_id"]) == scope and v["employee_id"] == owner
                    and (idempotency_key is None or v.get("idempotency_key") == idempotency_key)
                ]
                return {"items": items, "next_cursor": None}

            def mutate(self, task_id, *, scope, transition, projector=None):
                rec = self.get(task_id, scope=scope)
                transition(rec)
                rec["revision"] = rec.get("revision", 1) + 1
                self.tasks[task_id] = rec
                return dict(rec)

        class MemFiles:
            def __init__(self):
                self.blobs = {}

            def upload_archived(self, task, item, content):
                fid = f"file-{len(self.blobs) + 1}"
                self.blobs[fid] = content
                return fid

            def recover_receipt(self, task, item):
                return None

            def download_original(self, task, *, operation_id, expected_size, expected_sha256):
                for b in self.blobs.values():
                    if len(b) == expected_size and hashlib.sha256(b).hexdigest() == expected_sha256:
                        return b
                raise FileNotFoundError(operation_id)

        store, files = MemStore(), MemFiles()
        cfg = ReviewServiceConfig(
            public_origin="https://portal.example.test",
            core_origin="https://core.example.test",
            allowed_scopes=frozenset({(brand_id, APPLICATION_ID)}),
        )
        app = create_review_service_app(
            cfg, modules=(AapeReviewModule(settings),), authorizer=FakeAuth(), store=store, files=files
        )
        client = TestClient(app)

        # 1) Config endpoint exposes injected shop_id and read_only=true
        r_cfg = client.get("/api/p4/v1/aape/price-verifications/config")
        self.assertEqual(r_cfg.status_code, 200, r_cfg.text)
        body_cfg = r_cfg.json()
        self.assertEqual(body_cfg["shop_id"], shop_id)
        self.assertEqual(body_cfg["execution_contract"], EXECUTION_CONTRACT)
        self.assertTrue(body_cfg["read_only"])

        # 2) Pure in-memory inspection must NOT archive to Core NAS
        xlsx = _make_xlsx({
            "价格表": [
                ["PLU编码", "到手价"],
                ["AAP1234567890", "899"],
            ]
        })
        r_insp = client.post(
            "/api/p4/v1/aape/price-verifications/inspection",
            files={"file": ("aape-target.xlsx", xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        self.assertEqual(r_insp.status_code, 200, r_insp.text)
        self.assertEqual(len(files.blobs), 0, "Inspection must not write to Core NAS")
        self.assertTrue(r_insp.json()["mapping_confirmation_required"])

        # 3) Create preparation + L-001 irreversible export-state guard
        mapping = {"sheet": "价格表", "header_row": 1, "code_column": 1, "price_column": 2, "grain": "PLU"}
        r_prep = client.post(
            "/api/p4/v1/aape/price-verifications/preparations",
            headers={"Idempotency-Key": "aape-idem-001"},
            data={"mapping": json.dumps(mapping, ensure_ascii=False)},
            files={"file": ("aape-target.xlsx", xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        self.assertIn(r_prep.status_code, (200, 201), r_prep.text)
        task_id = r_prep.json()["task_id"]

        inv_sha = compute_inventory_sha256([{"product_code": "AAP1234567890", "sku_code": "AAP123456789001", "sale_price_cents": 89900}])
        r_inv = client.post(
            f"/api/p4/v1/aape/price-verifications/tasks/{task_id}/inventory",
            json={
                "operator_id": "9001",
                "submitted_after": "2026-12-26T10:00:00+08:00",
                "expected_products": 1,
                "expected_skus": 1,
                "expected_parts": 1,
                "baseline_ids": [],
                "inventory_sha256": inv_sha,
                "selling_count": 1,
                "warehouse_count": 0,
                "selling_ids_sha256": hashlib.sha256(b"1").hexdigest(),
            },
        )
        self.assertEqual(r_inv.status_code, 200, r_inv.text)

        # Enter EXPORT_SUBMITTING -> CANCELLED must be rejected with 409 EXPORT_ALREADY_SUBMITTED
        r_sub = client.post(
            f"/api/p4/v1/aape/price-verifications/tasks/{task_id}/export-state",
            json={"phase": "EXPORT_SUBMITTING"},
        )
        self.assertEqual(r_sub.status_code, 200, r_sub.text)
        r_cancel = client.post(
            f"/api/p4/v1/aape/price-verifications/tasks/{task_id}/export-state",
            json={"phase": "CANCELLED"},
        )
        self.assertEqual(r_cancel.status_code, 409, r_cancel.text)
        self.assertIn("EXPORT_ALREADY_SUBMITTED", r_cancel.text)

        # Cross-employee read denied
        r_other = client.get(
            f"/api/p4/v1/aape/price-verifications/tasks/{task_id}",
            headers={"X-Test-Emp": "emp-outsider"},
        )
        self.assertIn(r_other.status_code, (403, 404))


if __name__ == "__main__":
    unittest.main()
