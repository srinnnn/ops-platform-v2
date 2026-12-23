import io
import json
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from p3.api import ANF_BRAND, PreparedPreview
from p3.clearance_preview import APPLICATION, clearance_preview
from p3.clearance_source import collection_preview_input
from p3.clearance_task import task_action
from p3.validation import PreviewError


class Reply(io.BytesIO):
    status = 200


class CollectionPreviewTest(unittest.TestCase):
    def setUp(self):
        self.request = {"mode": "merge", "gender": "男", "category_date": "2026-12-18", "source_collection_id": "collection"}
        self.row = {"collection_id": "collection", "employee_id": "employee", "brand_id": ANF_BRAND,
                    "shop_id": "ANF0S01", "resource_id": "device", "resource_generation": 1,
                    "gender": "男", "category_date": "2026-12-18", "state": "COMPLETED",
                    "expires_at": (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat(),
                    "snapshot": {"brand_id": ANF_BRAND, "observed_at": datetime.now(timezone.utc).isoformat(),
                                 "categories": [{"id": "old", "name": "1201 新增 男", "status": "VALID",
                                                 "sync_status": "SYNCED", "count": 1, "codes": ["KIC_1-1-1-1"]}]}}
        class Authorizer:
            core_origin = "https://core.example.test"
            def open_request(_, request, timeout):
                self.assertEqual(request.get_header("Cookie"), "__Host-ops-core-session=session")
                self.assertIn("/me/clearance-source-collections/collection?", request.full_url)
                return Reply(json.dumps(self.row).encode())
        self.authorizer = Authorizer()
        self.environ = {"HTTP_COOKIE": "__Host-ops-core-session=session"}
        self.prepare = lambda request: collection_preview_input(request, ANF_BRAND, "employee", self.environ, self.authorizer)

    def test_preview_and_freeze_bind_original_device(self):
        prepared = PreparedPreview(ANF_BRAND, APPLICATION, clearance_preview, 0, prepare_collection=self.prepare)
        preview = prepared.build_preview(self.request)
        self.assertEqual(preview["source"], "CORE_COLLECTION")
        self.assertEqual(preview["batches"], [["KIC_1-1-1-1"]])
        self.assertEqual(preview["collection"]["execution_scope"]["resource_id"], "device")
        class Workspace:
            def create(_, task, employee, key, digest, payload, summary):
                return {"task_id": task, "employee_id": employee, "idempotency_key": key,
                        "request_sha256": digest, "revision": 1, "payload": payload, "summary": summary}
        action = {"operation": "freeze", "task_id": "task", "preview": self.request,
                  "preview_sha256": preview["preview_sha256"], "execution_scope": preview["collection"]["execution_scope"]}
        with patch.dict("os.environ", {"OPS_P3_CLEARANCE_EXECUTION": "1", "OPS_P3_CLEARANCE_ISOLATED_TASKS": "0"}):
            result = task_action(action, Workspace(), "task", ANF_BRAND, "employee", prepared.build_preview, synthetic=False)
            self.assertEqual(result["source_collection_id"], "collection")
            action["execution_scope"] = {**action["execution_scope"], "resource_id": "other"}
            with self.assertRaisesRegex(PreviewError, "CLEARANCE_SOURCE_SCOPE_MISMATCH"):
                task_action(action, Workspace(), "task", ANF_BRAND, "employee", prepared.build_preview, synthetic=False)
            action["execution_scope"] = preview["collection"]["execution_scope"]
            self.row["snapshot"]["categories"][0]["codes"] = ["KIC_2-2-2-2"]
            with self.assertRaisesRegex(PreviewError, "CLEARANCE_PREVIEW_CHANGED"):
                task_action(action, Workspace(), "task", ANF_BRAND, "employee", prepared.build_preview, synthetic=False)

    def test_incomplete_expired_wrong_owner_and_scope_rejected(self):
        for field, value in (("state", "RUNNING"), ("employee_id", "other"), ("gender", "女"),
                             ("category_date", "2026-12-19"), ("resource_generation", 0),
                             ("expires_at", "2020-01-01T00:00:00Z")):
            with self.subTest(field=field):
                original = self.row[field]
                self.row[field] = value
                with self.assertRaises(PreviewError):
                    self.prepare(self.request)
                self.row[field] = original

    def test_manual_snapshot_cannot_freeze_for_employee_execution(self):
        prepared = PreparedPreview(ANF_BRAND, APPLICATION, clearance_preview, 0)
        manual = {"mode": "merge", "gender": "男", "category_date": "2026-12-18", "snapshot": self.row["snapshot"]}
        preview = prepared.build_preview(manual)
        action = {"operation": "freeze", "task_id": "task", "preview": manual, "preview_sha256": preview["preview_sha256"],
                  "execution_scope": {"shop_id": "ANF0S01", "resource_id": "device", "resource_generation": 1}}
        with self.assertRaisesRegex(PreviewError, "CLEARANCE_SOURCE_SCOPE_MISMATCH"):
            task_action(action, object(), "task", ANF_BRAND, "employee", prepared.build_preview, synthetic=False)


if __name__ == "__main__":
    unittest.main()
