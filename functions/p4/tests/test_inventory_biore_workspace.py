from contextlib import closing
from hashlib import sha256
import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest

from p4.validation.inventory_biore_workspace import APP, BRAND, inventory


class InventoryTest(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(TemporaryDirectory())
        self.path = Path(directory) / "tasks.sqlite"
        self.db = self.enterContext(closing(sqlite3.connect(self.path)))
        self.db.execute(
            "CREATE TABLE tasks(id TEXT PRIMARY KEY, owner TEXT, key TEXT, request_hash TEXT, body TEXT)"
        )
        self.db.commit()

    def add_task(self, task_id, brand, **fields):
        body = {
            "task_id": task_id, "employee_id": "fixture-owner", "tool": "biore",
            "brand_id": brand, "application_id": APP, "state": "RUNNING",
            **fields,
        }
        self.db.execute(
            "INSERT INTO tasks VALUES (?,?,?,?,?)",
            (task_id, "fixture-owner", "key-" + task_id, "0" * 64, json.dumps(body)),
        )

    def test_no_web_schema_and_partial_schema(self):
        self.assertFalse(inventory(self.path)["web_workspace_initialized"])
        self.db.execute("CREATE TABLE web_uploads(id TEXT)")
        self.db.commit()
        with self.assertRaisesRegex(ValueError, "INCOMPLETE_LEGACY_WEB_SCHEMA"):
            inventory(self.path)

    def test_inventory_is_read_only_and_scoped(self):
        self.db.executescript("""
            CREATE TABLE web_uploads(id TEXT);
            CREATE TABLE web_manifests(id TEXT, owner TEXT);
            CREATE TABLE web_results(task_id TEXT);
            CREATE TABLE task_archive_files(task_id TEXT, file_id TEXT, content BLOB);
            INSERT INTO web_uploads VALUES ('upload-1');
            INSERT INTO web_results VALUES ('task-1');
            INSERT INTO task_archive_files VALUES ('task-1', 'file-1', NULL);
            INSERT INTO task_archive_files VALUES ('task-1', NULL, 'synthetic bytes');
        """)
        self.add_task("task-1", BRAND, workspace_storage="core")
        self.add_task("task-2", BRAND, input_manifest_ref="missing", state="AWAITING_CONFIRMATION")
        self.add_task("task-3", "other-brand", workspace_storage="core")
        self.db.commit()
        before = sha256(self.path.read_bytes()).hexdigest()
        self.assertEqual(
            inventory(self.path),
            {
                "web_workspace_initialized": True, "tasks": 2,
                "core_file_mode_tasks": 1, "legacy_file_mode_tasks": 1,
                "missing_manifests": 1, "archive_file_receipts": 1,
                "staged_file_payloads": 1, "pending_archive_files": 1,
                "stored_results": 1, "legacy_upload_payloads": 1,
                "task_states": {"RUNNING": 1, "AWAITING_CONFIRMATION": 1},
            },
        )
        self.assertEqual(before, sha256(self.path.read_bytes()).hexdigest())
        self.db.execute("UPDATE tasks SET owner='other-owner' WHERE id='task-1'")
        self.db.commit()
        with self.assertRaisesRegex(ValueError, "LEGACY_TASK_OWNER_OR_ID_MISMATCH"):
            inventory(self.path)
