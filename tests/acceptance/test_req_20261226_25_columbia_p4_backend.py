"""Locked acceptance tests for REQ-20261226-25: Columbia P4 multi-mode review backend module."""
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
COLUMBIA_DIR = FUNCTIONS_DIR / "p4" / "columbia"

OTHER_BRAND_TOKENS = (
    "af", "anf", "hco", "abercrombie", "hollister",
    "bape", "aape", "rapido", "rituals", "biore", "tory", "burch",
)

REQUIRED_FILES = (
    COLUMBIA_DIR / "__init__.py",
    COLUMBIA_DIR / "domain.py",
    COLUMBIA_DIR / "workbooks.py",
    COLUMBIA_DIR / "engine.py",
    COLUMBIA_DIR / "service.py",
    COLUMBIA_DIR / "sit_runtime.py",
    FUNCTIONS_DIR / "Dockerfile.columbia",
    FUNCTIONS_DIR / "Dockerfile.columbia.dockerignore",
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


class TestREQ2026122625ColumbiaP4Backend(unittest.TestCase):
    def test_required_files_and_cross_brand_isolation(self) -> None:
        for path in REQUIRED_FILES:
            self.assertTrue(path.is_file(), f"Missing required file: {path}")

        token_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.I)
        for path in COLUMBIA_DIR.rglob("*.py"):
            hits = token_re.findall(path.read_text(encoding="utf-8"))
            self.assertEqual(hits, [], f"Cross-brand tokens {hits} found in {path}")

        entrypoint = (FUNCTIONS_DIR / "delivery" / "p4" / "container-entrypoint.sh").read_text(encoding="utf-8")
        self.assertIn("columbia-review-shanghai-sit", entrypoint)
        dockerfile = (FUNCTIONS_DIR / "Dockerfile.columbia").read_text(encoding="utf-8")
        self.assertIn("sha256:1c609a6aef501553804ae2c2f84e91f82025839b49faeb820314cbd327c85b73", dockerfile)

    def test_columbia_service_preview_and_l001_guards(self) -> None:
        if str(FUNCTIONS_DIR) not in sys.path:
            sys.path.insert(0, str(FUNCTIONS_DIR))
        try:
            import openpyxl  # noqa: F401
            from fastapi.testclient import TestClient
        except ImportError:
            self.skipTest("fastapi/openpyxl not installed in current python")

        from p4.runtime_base import ReviewServiceConfig, create_review_service_app
        from p4.columbia.domain import APPLICATION_ID, COLUMBIA_BRAND_ID
        from p4.columbia.service import ColumbiaReviewModule
        from p4.columbia.sit_runtime import load_sit_config

        with self.assertRaises(ValueError):
            load_sit_config({"ENV_ORIGIN": "prod"})

        class FakeAuth:
            def authenticate(self, request, *, brand_id, application_id, actions, module_id="P4"):
                return request.headers.get("X-Test-Emp", "emp-col-1")

        class MemStore:
            def __init__(self):
                self.tasks = {}
                self.by_idem = {}

            def create(self, *, scope, owner, idempotency_key, fields, projector=None):
                key = (scope, owner, idempotency_key)
                if key in self.by_idem:
                    return dict(self.tasks[self.by_idem[key]])
                tid = f"col-task-{len(self.tasks) + 1}"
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
            allowed_scopes=frozenset({(COLUMBIA_BRAND_ID, APPLICATION_ID)}),
        )
        app = create_review_service_app(
            cfg, modules=(ColumbiaReviewModule(),), authorizer=FakeAuth(), store=store, files=files
        )
        client = TestClient(app)

        xlsx = _make_xlsx({
            "优惠券": [
                ["优惠券名称", "优惠券ID", "门槛", "面额"],
                ["满500减50", "CPN001", "500", "50"],
            ]
        })
        r_prev = client.post(
            "/api/p4/v1/columbia/reviews/preview",
            data={"operation": "coupon", "parameters": json.dumps({})},
            files={"brand": ("coupon.xlsx", xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        self.assertEqual(r_prev.status_code, 200, r_prev.text)
        self.assertEqual(len(files.blobs), 0, "Preview must not write to Core NAS")

        # Must reject unconfirmed submission
        r_unconf = client.post(
            "/api/p4/v1/columbia/reviews/tasks",
            headers={"Idempotency-Key": "col-idem-000"},
            data={"operation": "coupon", "parameters": json.dumps({"confirmed": False})},
            files={"brand": ("coupon.xlsx", xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        self.assertEqual(r_unconf.status_code, 422, r_unconf.text)

        # Confirmed coupon task -> COLLECTING -> CANCELLED must fail 409 COLLECTION_ALREADY_STARTED
        r_create = client.post(
            "/api/p4/v1/columbia/reviews/tasks",
            headers={"Idempotency-Key": "col-idem-001"},
            data={"operation": "coupon", "parameters": json.dumps({"confirmed": True})},
            files={"brand": ("coupon.xlsx", xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        self.assertIn(r_create.status_code, (200, 201), r_create.text)
        task_id = r_create.json()["task_id"]

        r_col = client.post(
            f"/api/p4/v1/columbia/reviews/tasks/{task_id}/collection-state",
            json={"phase": "COLLECTING"},
        )
        self.assertEqual(r_col.status_code, 200, r_col.text)
        r_cancel = client.post(
            f"/api/p4/v1/columbia/reviews/tasks/{task_id}/collection-state",
            json={"phase": "CANCELLED"},
        )
        self.assertEqual(r_cancel.status_code, 409, r_cancel.text)
        self.assertIn("COLLECTION_ALREADY_STARTED", r_cancel.text)


if __name__ == "__main__":
    unittest.main()
