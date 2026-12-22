"""Run explicitly with the P4 test environment and Node. No network or real orders."""
import base64
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "functions"))


class ChromeCatalogIntegration(unittest.TestCase):
    def test_packaged_bape_reconciles_lost_upload(self):
        self.check_packaged_order(expire=False)

    def test_packaged_bape_login_expired_before_submission(self):
        self.check_packaged_order(expire=True)

    def test_packaged_bape_stops_on_selling_warehouse_swap(self):
        self.check_packaged_order(expire=False, swap=True)

    def test_packaged_bape_reconciles_durable_rejection(self):
        self.check_packaged_order(expire=False, reject=True)

    def test_gateway_refusal_and_unconfirmed_order_never_reuploads(self):
        for status in (413, 422):
            with self.subTest(status=status):
                self.check_packaged_order(expire=False, gateway=status)

    def check_packaged_order(self, *, expire, swap=False, reject=False, gateway=None):
        from datetime import datetime, timedelta
        from unittest.mock import patch
        from p4.tests.test_chrome_bape import job, DEVICE

        class Clock(datetime):
            @classmethod
            def now(cls, tz=None):
                return super().now(tz) + timedelta(seconds=125)
        portal = ROOT / "frontend/frontend"
        meta = json.loads((portal / "src/downloads/chromeRelease.json").read_bytes())
        package = portal / "public" / meta["path"].lstrip("/")
        self.assertEqual(sha256(package.read_bytes()).hexdigest(), meta["sha256"])
        fixture_job = job.__wrapped__()
        self.addCleanup(fixture_job.close)
        order = next(fixture_job)
        if swap:
            from openpyxl import load_workbook
            from p4.tests.test_bape_collector_engine import book_bytes
            with ZipFile(BytesIO(order.archive)) as original:
                workbook = load_workbook(BytesIO(original.read("catalog.xlsx")))
            workbook["SPU信息"].append(["BCDEFGHIJKLMN", "3"])
            content = BytesIO()
            with ZipFile(content, "w") as replaced:
                replaced.writestr("catalog.xlsx", book_bytes(workbook))
            order.archive = content.getvalue()
        with TemporaryDirectory() as temp, ZipFile(package) as archive:
            for name in archive.namelist():
                self.assertEqual(Path(name).name, name)
                if name.endswith(".mjs") or name == "manifest.json":
                    archive.extract(name, temp)
            self.assertNotIn("catalog-submit.mjs", archive.namelist())
            with subprocess.Popen(["node", "frontend/anf-extension/fixtures/bape-bridge.mjs",
                                   str(Path(temp) / "coupon-task.mjs")], cwd=ROOT, stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, encoding="utf8") as worker:
                def send(data):
                    print(json.dumps(data), file=worker.stdin, flush=True)

                send(dict(tid=order.tid, expire=expire, swap=swap, reject=reject, gateway=gateway, zip=base64.b64encode(order.archive).decode()))
                for line in worker.stdout:
                    call = json.loads(line)
                    if "events" in call:
                        expected_calls = [1, 1, 0] if swap else [int(not expire)] * 3
                        self.assertEqual([call["submits"], call["downloads"], call["uploads"]], expected_calls)
                        break
                    self.assertTrue(call["path"].startswith(order.path + "/"))
                    extras = {}
                    if expire and call["path"].endswith(("/stop-credential", "/stop-proof")):
                        extras["X-P4-Not-Sent-Intent"] = intent
                        if call["path"].endswith("/stop-credential"):
                            extras["X-P4-No-Export"] = "true"
                    if (swap or reject) and call["path"].endswith(("/stop-credential", "/stop-proof")):
                        extras = {"X-P4-Bape-Failure": "INVENTORY_CHANGED" if swap else "CAPTURE_REJECTED",
                                  "X-P4-Bape-Intent": intent, "X-P4-Bape-Export-Id": "101",
                                  "X-P4-Bape-Capture": sha256(order.archive).hexdigest()}
                        if swap:
                            after = call["headers"]["X-P4-Bape-Snapshot"]
                            self.assertRegex(after, r"^[a-f0-9]{64}$")
                            self.assertNotEqual(after, snapshot)
                            extras["X-P4-Bape-Snapshot"] = after
                            for field in ("X-P4-Bape-Created-At", "X-P4-Bape-Downloaded-At"):
                                extras[field] = call["headers"][field]
                    expected = {k: v for k, v in DEVICE.items() if k.startswith("X-P4-")}
                    self.assertEqual(call["headers"], {**expected, **extras})
                    body = call.get("body")
                    if call["method"] == "PUT":
                        response = order.client.put(call["path"], headers=DEVICE,
                            files={"file": ("capture.zip", base64.b64decode(body["file"]))},
                            data={"metadata": body["metadata"]})
                    else:
                        headers = {**DEVICE, **extras, "Content-Type": "text/plain" if call["path"].endswith("credential")
                                   else "application/json"}
                        response = order.client.request(call["method"], call["path"], headers=headers, content=body)
                    if reject and call["path"].endswith(("/bape-capture", "/bape-result")):
                        self.assertEqual(response.status_code, 422, response.text[:300])
                        self.assertEqual(response.json()["detail"], "BAPE_CAPTURE_INVALID")
                        send(response.json())
                        continue
                    self.assertEqual(response.status_code, 200, response.text[:300])
                    if call["path"].endswith("/progress"):
                        intent = response.json()["bape_intent_sha256"]
                        snapshot = response.json()["bape_snapshot_sha256"]
                    if expire and call["path"].endswith("/progress"):
                        intent = response.json()["bape_intent_sha256"]
                        for module in ("chrome_bape", "stop_proof"):
                            clock = patch("p4." + module + ".datetime", Clock)
                            clock.start()
                            self.addCleanup(clock.stop)
                    send(response.json())
                else:
                    self.fail("Packaged BAPE workflow did not close")
                worker.stdin.close()
                self.assertEqual(worker.wait(timeout=10), 0)
            if gateway:
                self.assertFalse(order.closures)
                self.assertEqual(len(order.files.names), 1)
                return
            if swap or reject:
                self.assertTrue(order.closures)
                self.assertTrue(all(c == order.closures[0] for c in order.closures))
                self.assertEqual(order.closures[0]["failure"], "BAPE_EXPORT_REJECTED")
                saved = order.state.get(order.tid)
                self.assertEqual(saved["state"], "FAILED")
                self.assertNotIn("no_export_proof", saved)
                self.assertNotIn("result", saved)
                self.assertEqual(len(order.files.names), 1)
                return
            closure, = order.closures
            if expire:
                self.assertEqual(closure["failure"], "BAPE_NO_EXPORT")
                self.assertEqual(len(order.files.names), 1)
                return
            order.execution.update(dispatch_state="EXECUTION_COMPLETED", closure_state="RECEIVED",
                result_ref=order.tid, **{k: closure[k] for k in ("result_sha256", "output_file_id", "output_sha256")})
            owner = order.client.get(order.path).json()
            self.assertEqual((owner["state"], owner["review_outcome"], owner["result"]["different_skus"]),
                             ("COMPLETED", "FAIL", 1))

if __name__ == "__main__":
    unittest.main()
