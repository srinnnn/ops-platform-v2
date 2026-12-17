"""Run explicitly with the P4 test environment and Node. No network or real orders."""
import base64
from copy import deepcopy
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
from threading import RLock
from types import SimpleNamespace
import unittest
from zipfile import ZipFile

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "functions"))

from p4.bape_capture_routes import install_aape_capture_routes, install_bape_capture_routes
from p4.core_files import file_scope
from p4.file_archive import ArchiveFile, SCHEMA, TaskFileArchive
from p4.platform import digest
from p4.tests.test_aape_engine import SCOPE, sample
from p4.tests.test_bape_collector_engine import fixture


def bridge(payload):
    result = subprocess.run(
        ["node", "frontend/anf-extension/fixtures/catalog-bridge.mjs"],
        cwd=ROOT, input=json.dumps(payload), encoding="utf-8",
        stdout=subprocess.PIPE, check=True, timeout=30,
    )
    return json.loads(result.stdout)


class Workspace:
    """Keep the actual archive ledger. Substitute only the local task, lease and file store."""

    def __init__(self, task, standard, scope, db):
        self.task = deepcopy(task)
        self.scopes = {(task["brand_id"], task["application_id"], task["shop_id"]): scope}
        self.service = self
        self.files = {}
        db.executescript(SCHEMA)
        self.ledger = TaskFileArchive(SimpleNamespace(db=db, lock=RLock(), get=lambda tid: self.task))
        self.state = SimpleNamespace(snapshot=lambda row: self.ledger.snapshot(row["task_id"]))
        self.ledger.begin(task["task_id"])
        self.stage(task, "inputs", task["task_id"], ArchiveFile(
            "standard", "original", "standard.xlsx",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", standard,
        ))

    def leased(self, request, tid):
        if tid != self.task["task_id"] or request.headers.get("X-P4-Lease-Id") != "synthetic":
            raise HTTPException(403, "LEASE_REQUIRED")
        return deepcopy(self.task)

    def changes(self, tid, fields, immutable=()):
        if tid != self.task["task_id"] or any(
                k in self.task and self.task[k] != fields[k] for k in immutable):
            raise HTTPException(409, "CONFLICT")
        self.task.update(fields)
        return deepcopy(self.task)

    def archive(self, task, item, content):
        if len(content) != item["size"] or sha256(content).hexdigest() != item["sha256"]:
            raise ValueError("file changed")
        self.files[item["operation_id"]] = content
        return "synthetic-" + item["operation_id"]

    def read_original(self, scope, operation_id, *, expected_size, expected_sha256):
        content = self.files[operation_id]
        if (scope != file_scope(self.task) or len(content) != expected_size
                or sha256(content).hexdigest() != expected_sha256):
            raise ValueError("wrong standard")
        return content

    def stage(self, task, phase, ref, item):
        self.ledger.stage(task["task_id"], phase, ref, [item])
        return self.ledger.transfer(task, self)


class ChromeCatalogIntegration(unittest.TestCase):
    def check_order(self, tool, price, outcome):
        task, standard, capture, metadata = (sample if tool == "aape" else fixture)(price)
        brand = "c" * 32 if tool == "aape" else "b3fcfcc319ba669fae2a92780cc62601"
        task.update(brand=tool.upper(), brand_id=brand, employee_id="synthetic-owner",
                    application_id=f"p4-{tool}-price-verification", operation="price_review",
                    execution_id="synthetic-execution")
        metadata["intent"].update(operator_id="900002", submitted_after="2026-12-09T00:00:00.000Z")
        metadata["file"].update(task_id="70001", downloaded_at="2026-12-09T00:00:02.000Z")
        task["store_name"] = metadata["intent"]["store_name"]
        payload = {"task": task, "metadata": metadata, "zip": base64.b64encode(capture).decode("ascii")}
        upload = bridge(payload)
        self.assertEqual(upload["path"], f"/api/p4/v1/tasks/{task['task_id']}/{tool}-capture")
        self.assertEqual(upload["zip"], payload["zip"])
        facts = json.loads(upload["metadata"]) if isinstance(upload["metadata"], str) else upload["metadata"]
        self.assertEqual(facts, json.loads(json.dumps(metadata)))
        self.assertFalse(upload.get("verified"))

        db = sqlite3.connect(":memory:", check_same_thread=False)
        self.addCleanup(db.close)
        app = FastAPI()
        ws = app.state.pilot = Workspace(task, standard, {**SCOPE, "brand_id": brand}, db)
        install_aape_capture_routes(app)
        install_bape_capture_routes(app)
        with TestClient(app) as client:
            response = client.put(upload["path"], headers={"X-P4-Lease-Id": "synthetic"},
                                  data={"metadata": json.dumps(facts)},
                                  files={"file": (facts["file"]["file_name"], base64.b64decode(upload["zip"]))})
        self.assertEqual(response.status_code, 200, response.text)
        receipt = response.json()
        self.assertEqual(receipt["task_id"], task["task_id"])
        self.assertEqual(receipt["execution_id"], task["execution_id"])
        self.assertEqual(receipt["result_sha256"], ws.task["result_receipt"]["result_sha256"])
        self.assertEqual(ws.task["review_result"]["producer"], "FUNCTIONS")
        self.assertEqual(ws.task["review_result"]["outcome"], outcome)
        self.assertEqual(ws.task["review_result"]["result_sha256"], digest(ws.task["result"]))
        archive = receipt["file_archive"]
        self.assertEqual(archive["state"], "VERIFIED")
        original, = archive["inputs"]["files"]
        self.assertEqual(ws.files[original["operation_id"]], standard)
        result, = archive["output"]["files"]
        package = ws.files[result["operation_id"]]
        self.assertEqual(result["sha256"], receipt["output_sha256"])
        self.assertEqual(sha256(package).hexdigest(), receipt["output_sha256"])
        with ZipFile(BytesIO(package)) as evidence:
            self.assertEqual(evidence.read("capture.zip"), capture)
            self.assertEqual(json.loads(evidence.read("capture.json")), facts)
            self.assertEqual(b"12.31" in evidence.read("differences.csv"), outcome == "FAIL")
        self.assertIs(bridge({**payload, "receipt": receipt})["verified"], True)

    def test_bape(self):
        for price, outcome in [("12.30", "PASS"), ("12.31", "FAIL")]:
            with self.subTest(outcome=outcome):
                self.check_order("bape", price, outcome)

    def test_aape(self):
        for price, outcome in [("12.30", "PASS"), ("12.31", "FAIL")]:
            with self.subTest(outcome=outcome):
                self.check_order("aape", price, outcome)


if __name__ == "__main__":
    unittest.main()
