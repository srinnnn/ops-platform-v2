"""Locked acceptance tests for REQ-20261226-22: Biore P4 activity review backend module."""
from __future__ import annotations

import hashlib
from io import BytesIO
import json
from pathlib import Path
import re
import sys
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
FUNCTIONS_DIR = REPO_ROOT / "functions"
BIORE_DIR = FUNCTIONS_DIR / "p4" / "biore"

OTHER_BRAND_TOKENS = (
    "af", "anf", "hco", "abercrombie", "hollister",
    "bape", "aape", "rapido", "rituals", "columbia", "tory", "burch",
)

REQUIRED_FILES = (
    BIORE_DIR / "__init__.py",
    BIORE_DIR / "domain.py",
    BIORE_DIR / "workbooks.py",
    BIORE_DIR / "engine.py",
    BIORE_DIR / "audit_bundle.py",
    BIORE_DIR / "service.py",
    BIORE_DIR / "sit_runtime.py",
    FUNCTIONS_DIR / "Dockerfile.biore",
    FUNCTIONS_DIR / "Dockerfile.biore.dockerignore",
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


class TestREQ2026122622BioreP4Backend(unittest.TestCase):
    def test_required_files_and_cross_brand_isolation(self) -> None:
        for path in REQUIRED_FILES:
            self.assertTrue(path.is_file(), f"Missing required file: {path}")

        token_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.I)
        for path in BIORE_DIR.rglob("*.py"):
            hits = token_re.findall(path.read_text(encoding="utf-8"))
            self.assertEqual(hits, [], f"Cross-brand tokens {hits} found in {path}")

        entrypoint = (FUNCTIONS_DIR / "delivery" / "p4" / "container-entrypoint.sh").read_text(encoding="utf-8")
        self.assertIn("biore-review-shanghai-sit", entrypoint)
        dockerfile = (FUNCTIONS_DIR / "Dockerfile.biore").read_text(encoding="utf-8")
        self.assertIn("sha256:1c609a6aef501553804ae2c2f84e91f82025839b49faeb820314cbd327c85b73", dockerfile)

    def test_biore_service_inspection_l001_capture_and_acknowledgements(self) -> None:
        if str(FUNCTIONS_DIR) not in sys.path:
            sys.path.insert(0, str(FUNCTIONS_DIR))
        try:
            import openpyxl  # noqa: F401
            from fastapi.testclient import TestClient
        except ImportError:
            self.skipTest("fastapi/openpyxl not installed in current python")

        from p4.runtime_base import ReviewServiceConfig, create_review_service_app
        from p4.biore.domain import APPLICATION_ID, BIORE_BRAND_ID
        from p4.biore.service import BioreReviewModule
        from p4.biore.sit_runtime import load_sit_config

        with self.assertRaises(ValueError):
            load_sit_config({"ENV_ORIGIN": "prod"})

        class FakeAuth:
            def authenticate(self, request, *, brand_id, application_id, actions, module_id="P4"):
                return request.headers.get("X-Test-Emp", "emp-biore-1")

        class MemStore:
            def __init__(self):
                self.tasks = {}
                self.by_idem = {}

            def create(self, *, scope, owner, idempotency_key, fields, projector=None):
                key = (scope, owner, idempotency_key)
                if key in self.by_idem:
                    return dict(self.tasks[self.by_idem[key]])
                tid = f"biore-task-{len(self.tasks) + 1}"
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
            allowed_scopes=frozenset({(BIORE_BRAND_ID, APPLICATION_ID)}),
        )
        app = create_review_service_app(
            cfg, modules=(BioreReviewModule(),), authorizer=FakeAuth(), store=store, files=files
        )
        client = TestClient(app)

        xlsx = _make_xlsx({
            "机制表": [
                ["商品ID", "活动价", "到手价", "固定赠品"],
                ["100200300400", "99", "89", "防晒小样15g*1"],
            ]
        })
        r_insp = client.post(
            "/api/p4/v1/biore/reviews/inspection",
            files={"file": ("biore-plan.xlsx", xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        self.assertEqual(r_insp.status_code, 200, r_insp.text)
        self.assertEqual(len(files.blobs), 0, "Inspection must not write to Core NAS")

        mapping = {
            "sheet": "机制表",
            "header_row": 1,
            "start_row": 2,
            "end_row": 2,
            "item_id_column": 1,
            "price_column": 2,
            "final_price_column": 3,
            "fixed_gift_column": 4,
            "no_coupon": True,
            "no_sku": True,
            "no_order_gift": True,
        }
        r_prep = client.post(
            "/api/p4/v1/biore/reviews/preparations",
            headers={"Idempotency-Key": "biore-idem-001"},
            data={"mapping": json.dumps(mapping, ensure_ascii=False)},
            files={"file": ("biore-plan.xlsx", xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        self.assertIn(r_prep.status_code, (200, 201), r_prep.text)
        task_id = r_prep.json()["task_id"]

        # Move to COLLECTING -> CANCELLED must fail 409 COLLECTION_ALREADY_STARTED
        r_col = client.post(
            f"/api/p4/v1/biore/reviews/tasks/{task_id}/collection-state",
            json={"phase": "COLLECTING"},
        )
        self.assertEqual(r_col.status_code, 200, r_col.text)
        r_cancel = client.post(
            f"/api/p4/v1/biore/reviews/tasks/{task_id}/collection-state",
            json={"phase": "CANCELLED"},
        )
        self.assertEqual(r_cancel.status_code, 409, r_cancel.text)
        self.assertIn("COLLECTION_ALREADY_STARTED", r_cancel.text)


if __name__ == "__main__":
    unittest.main()
