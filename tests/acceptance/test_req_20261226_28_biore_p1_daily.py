"""Locked acceptance tests for REQ-20261226-28: Biore P1 daily report backend & frontend."""
from __future__ import annotations

from io import BytesIO
from pathlib import Path
import re
import sys
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
FUNCTIONS_DIR = REPO_ROOT / "functions"
BIORE_DAILY_DIR = FUNCTIONS_DIR / "p4" / "biore" / "daily"
BIORE_FRONT_DAILY = REPO_ROOT / "frontend" / "frontend" / "src" / "brands" / "biore" / "daily"
DEPLOY_DIR = REPO_ROOT / "frontend" / "deploy"

OTHER_BRAND_TOKENS = (
    "af", "anf", "hco", "abercrombie", "hollister",
    "bape", "aape", "rapido", "rituals", "columbia", "tory", "burch",
)


def _make_xlsx(rows: list[list[object]]) -> bytes:
    import openpyxl

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "数据"
    for r_idx, row in enumerate(rows, 1):
        for c_idx, val in enumerate(row, 1):
            ws.cell(row=r_idx, column=c_idx, value=val)
    buf = BytesIO()
    wb.save(buf)
    return buf.getvalue()


class TestREQ2026122628BioreP1Daily(unittest.TestCase):
    def test_files_isolation_l006_and_routing(self) -> None:
        self.assertTrue((BIORE_DAILY_DIR / "service.py").is_file(), "Missing Biore P1 daily service.py")
        self.assertTrue((BIORE_DAILY_DIR / "engine.py").is_file(), "Missing Biore P1 daily engine.py")
        self.assertTrue((BIORE_FRONT_DAILY / "BioreDailyLaunchPanel.tsx").is_file())
        self.assertTrue((BIORE_FRONT_DAILY / "BioreDailyTaskDetailPanel.tsx").is_file())

        token_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.I)
        for root in (BIORE_DAILY_DIR, BIORE_FRONT_DAILY):
            for path in root.rglob("*"):
                if path.is_file() and path.suffix in (".py", ".ts", ".tsx", ".css"):
                    self.assertEqual(token_re.findall(path.read_text(encoding="utf-8")), [], f"Cross-brand token in {path}")
                    if path.suffix == ".css":
                        self.assertNotIn("prefers-color-scheme: dark", path.read_text(encoding="utf-8"))

        reg = (REPO_ROOT / "frontend" / "frontend" / "src" / "brands" / "biore" / "registration.ts").read_text(encoding="utf-8")
        self.assertIn("p1-biore-daily", reg)
        self.assertIn("P1_REPORT_WORKSPACE", reg)
        loc = (DEPLOY_DIR / "core-sit.location").read_text(encoding="utf-8")
        self.assertIn("location ^~ /api/p1/v1/biore/", loc)

    def test_biore_p1_daily_preview_and_run_flow(self) -> None:
        if str(FUNCTIONS_DIR) not in sys.path:
            sys.path.insert(0, str(FUNCTIONS_DIR))
        try:
            import openpyxl  # noqa: F401
            from fastapi.testclient import TestClient
        except ImportError:
            self.skipTest("fastapi/openpyxl not installed")

        from p4.runtime_base import ReviewServiceConfig, create_review_service_app
        from p4.biore.domain import BIORE_BRAND_ID
        from p4.biore.daily.service import BIORE_DAILY_APPLICATION_ID, BioreDailyModule

        seen_modules: list[str] = []

        class FakeAuth:
            def authenticate(self, request, *, brand_id, application_id, actions, module_id="P4"):
                seen_modules.append(module_id)
                return "emp-biore-p1"

        class MemStore:
            def __init__(self):
                self.tasks = {}

            def create(self, *, scope, owner, idempotency_key, fields, projector=None):
                tid = f"biore-daily-{len(self.tasks) + 1}"
                rec = {**fields, "task_id": tid, "employee_id": owner, "brand_id": scope[0], "application_id": scope[1], "revision": 1, "_pilot_archive": {}}
                self.tasks[tid] = rec
                return dict(rec)

            def get(self, task_id, *, scope):
                return dict(self.tasks[task_id])

            def list(self, *, scope, owner, cursor="0", idempotency_key=None):
                return {"items": list(self.tasks.values()), "next_cursor": None}

            def mutate(self, task_id, *, scope, transition, projector=None):
                rec = dict(self.tasks[task_id])
                transition(rec)
                rec["revision"] += 1
                self.tasks[task_id] = rec
                return dict(rec)

        class MemFiles:
            def __init__(self):
                self.blobs = {}

            def upload_archived(self, task, item, content):
                fid = f"f-{len(self.blobs) + 1}"
                self.blobs[fid] = content
                return fid

            def recover_receipt(self, task, item):
                return None

            def download_original(self, task, *, operation_id, expected_size, expected_sha256):
                raise FileNotFoundError(operation_id)

        store, files = MemStore(), MemFiles()
        cfg = ReviewServiceConfig(
            public_origin="https://portal.example.test",
            core_origin="https://core.example.test",
            allowed_scopes=frozenset({(BIORE_BRAND_ID, BIORE_DAILY_APPLICATION_ID)}),
        )
        app = create_review_service_app(cfg, modules=(BioreDailyModule(),), authorizer=FakeAuth(), store=store, files=files)
        client = TestClient(app)

        xlsx = _make_xlsx([["日期", "订单金额", "访客数"], ["2026-12-26", "1234.50", "88"]])
        r_prev = client.post(
            "/api/p1/v1/biore/daily/preview",
            data={"report_date": "2026-12-26"},
            files={"file": ("daily.xlsx", xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        self.assertEqual(r_prev.status_code, 200, r_prev.text)
        self.assertEqual(len(files.blobs), 0)
        self.assertIn("P1", seen_modules)


if __name__ == "__main__":
    unittest.main()
