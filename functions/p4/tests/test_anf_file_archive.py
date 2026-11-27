import io
import json
import os
import sys
from contextlib import nullcontext
from datetime import datetime, timedelta
from hashlib import sha256
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from openpyxl import Workbook

from p4.core_files import CoreFiles
from p4.platform import CoreClient, create_app
from p4.runtime import LocalRuntime


def body(response):
    response.raise_for_status()
    return response.json()


@pytest.mark.parametrize("brand", ["ANF", "HCO"])
def test_activity_review_archives_original_workbook_and_pages(core, tmp_path, monkeypatch, brand):
    root = Path(__file__).resolve().parents[1]
    originals = Path(os.environ.get("P4_ORIGINALS", r"C:\Users\ws\Desktop\P4"))
    for path in (root / "tools/anf", originals / "ANF056/ANF/payload/runtime/Lib/site-packages"):
        if str(path) not in sys.path:
            sys.path.append(str(path))
    from anf.app import create_app as create_anf
    from anf.domain import Activity, SHANGHAI, store_for_brand
    from anf.pioneer import ProductPage
    from anf.service import Settings

    class Browser:
        def __init__(self, profile):
            self.evidence = []
            self.product_progress = {}
            self.stage = "synthetic"

        def begin(self, *args):
            pass

        def set_brand(self, label):
            self.brand = label

        def collect_products(self, aid, progress, source, on_page):
            now = datetime.now(SHANGHAI)
            shop = store_for_brand(self.brand)
            activity = Activity(aid, "SYNTHETIC", "生效中", now - timedelta(hours=1),
                                now + timedelta(hours=1), "SYNTHETIC", (shop,))
            on_page(ProductPage(1, 1, ("SYNTHETIC01",), source, "a" * 64, 0, now.isoformat(), aid, shop))
            return activity, ["SYNTHETIC01"]

        def collect_activities(self, *args):
            return []

        def close(self):
            pass

    core["control"]("receipts")
    root = tmp_path / "p4"
    auth = {"X-P4-Identity": "operator", "Idempotency-Key": "anf-task"}
    settings = Settings(tmp_path / "app", tmp_path / "profile", tmp_path / "reviews")
    tool = create_anf(settings, Browser, archive_token="synthetic-archive-token")
    with TestClient(tool, headers={"Authorization": "Bearer synthetic-archive-token"}) as local:
        workbook = Workbook()
        workbook.active.title = "standard"
        workbook.active.append(["Brand", "Price Flag", "商品编号"])
        workbook.active.append([brand, "RL", "SYNTHETIC01"])
        other = workbook.create_sheet("Unselected")
        other.append(["duplicate"])
        other.append(["duplicate"])
        other.append([None, None])
        other.append(["after blank"])
        buffer = io.BytesIO()
        workbook.save(buffer)
        original = buffer.getvalue()
        record = body(local.post("/api/workbooks", files={"file": ("synthetic.xlsx", original)}))
        workbook_id = record["workbook_id"]
        path = f"/api/p4-archive/workbooks/{workbook_id}"
        assert local.get(path, headers={"Authorization": ""}).status_code == 401
        assert body(local.get(path))["files"][0]["sha256"] == sha256(original).hexdigest()

        with TestClient(create_app(core["url"], root, {"operator": "user"})) as api:
            task = body(api.post("/api/p4/v1/tasks", headers=auth, json={
                "tool": "anf", "brand_id": core["brand"], "shop_id": "synthetic", "application_id": "p4-review",
                "operation": "review", "standard_sha256": sha256(original).hexdigest(),
            }))
            task_path = f"/api/p4/v1/tasks/{task['task_id']}"
            task = body(api.post(task_path + "/dispatch", headers=auth))
            resource = core["req"]("POST", "/automation/resources", actor="service", expect=201, json={
                "enrollment_approval_ref": "p4-approval", "resource_kind": "EMPLOYEE_AGENT", "runtime_version": "1.0.0",
                "capabilities": ["review"], "idempotency_key": "archive-resource",
            })["resource_id"]
            core["control"]("resource", ID=resource)
            monkeypatch.setattr(LocalRuntime, "local_tool", lambda self, config: nullcontext(local))
            runtime = LocalRuntime({
                "mode": "local_synthetic", "core_url": core["url"], "root": str(root),
                "resource_id": resource, "resource_identity": resource,
                "tools": {"anf": {"local_standard_id": workbook_id, "file_archive_identity": "user",
                                  "request": {"workbook_id": workbook_id, "sheets": ["standard"],
                                              "activity_id": "P123", "brand": brand},
                                  "archive_scope": {"brand_id": task["brand_id"], "shop_id": "synthetic",
                                                    "application_id": "p4-review", "brand": brand}}},
            })
            try:
                saved = runtime.run_once()
                archive = saved["file_archive"]
                assert saved["state"] == "COMPLETED" and saved["review_outcome"] == "PASS", saved
                assert archive["state"] == "VERIFIED", archive
                assert runtime.retry_file_archive(task["task_id"]) == archive
                assert body(api.get(task_path, headers=auth))["file_archive"] == archive
            finally:
                runtime.close()
        other_brand = "HCO" if brand == "ANF" else "ANF"
        run_path = f"/api/p4-archive/runs/{archive['output']['local_ref']}"
        params = {"workbook_id": workbook_id, "brand": other_brand, "activity_id": "P123",
                  "standard_sha256": task["standard_sha256"]}
        assert local.get(run_path, params=params).status_code == 404

        client = CoreClient(core["url"], "user", mode="local_synthetic")
        try:
            files = CoreFiles(client)

            def download(item):
                return files.authorized_download(task, item["file_id"],
                                                 expected_sha256=item["sha256"], expected_size=item["size"])

            assert download(archive["inputs"]["files"][0]) == original
            result_files = {item["role"]: json.loads(download(item)) for item in archive["output"]["files"]}
            result = result_files["review_result"]["result"]
            assert result["brand"] == brand and result["request"]["sheets"] == ["standard"]
            assert "evidence_path" not in result
            assert result_files["product_page"]["store"] == store_for_brand(brand)
            (tmp_path / "archive-results.json").write_text(
                json.dumps({"tool": "anf", "brand": brand, "review_outcome": saved["review_outcome"],
                            "task_id": task["task_id"], "archive": archive}, ensure_ascii=True, indent=2),
                encoding="utf-8",
            )
        finally:
            client.close()
