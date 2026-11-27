import base64
import hmac
import io
import json
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from pathlib import Path
from threading import Event
from time import monotonic, sleep

import pytest
from fastapi.testclient import TestClient
from openpyxl import Workbook

from p4.stop_proof import StopProofVerifier, TrustedSigner


@pytest.mark.parametrize("brand,store", [("ANF", "ANF0S01"), ("HCO", "HCO0S01")])
@pytest.mark.parametrize("close_fails", [False, True])
def test_portable_receipt_is_bound_to_original_run_after_browser_close(tmp_path, monkeypatch, brand, store, close_fails):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "tools/anf"))
    from anf.app import create_app
    from anf.domain import Activity, SHANGHAI, store_for_brand
    from anf.pioneer import ProductPage
    from anf.service import Settings

    closing, allow_close, closed = Event(), Event(), Event()

    class Browser:
        def __init__(self, profile):
            self.evidence = []
            self.product_progress = {}
            self.stage = "synthetic"

        def begin(self, timeout):
            pass

        def set_brand(self, value):
            assert value == brand

        def collect_products(self, activity_id, progress, source, on_page):
            now = datetime.now(SHANGHAI)
            shop = store_for_brand(brand)
            activity = Activity(activity_id, "FIXTURE", "生效中", now - timedelta(hours=1),
                                now + timedelta(hours=1), "FIXTURE", (shop,))
            on_page(ProductPage(1, 1, ("FIXTURE01",), source, "b" * 64, 0, now.isoformat(), activity_id, shop))
            return activity, ["FIXTURE01"]

        def collect_activities(self, progress):
            return []

        def close_review_control(self):
            if closing.is_set():
                return
            closing.set()
            assert allow_close.wait(5)
            if close_fails:
                raise RuntimeError("fixture browser close failed")
            closed.set()

        def close(self):
            pass

    key = bytes(range(32))
    key_file = tmp_path / "fixture-key"
    key_file.write_bytes(base64.urlsafe_b64encode(key).rstrip(b"="))
    brand_id = "12" * 16
    monkeypatch.setenv("ANF_P4_STOP_SIGNERS_JSON", json.dumps({brand.lower(): {
        "key_id": "fixture-signer", "brand_id": brand_id, "key_file": str(key_file),
    }}))
    settings = Settings(tmp_path / "app", tmp_path / "profile", tmp_path / "reviews")
    bearer = {"Authorization": "Bearer fixture-local-only"}
    workbook = Workbook()
    workbook.active.title = "standard"
    workbook.active.append(["Brand", "Price Flag", "商品编号"])
    workbook.active.append([brand, "RL", "FIXTURE01"])
    buffer = io.BytesIO()
    workbook.save(buffer)
    workbook_bytes = buffer.getvalue()
    execution = {
        "task_id": "fixture-task", "execution_id": "fixture-execution", "brand_id": brand_id,
        "application_id": "p4-anf-hco-review", "store_id": store, "resource_id": "fixture-resource",
        "resource_generation": 2, "lease_id": "fixture-lease", "fencing_token": 9,
        "input_sha256": sha256(workbook_bytes).hexdigest(),
    }
    request = {"brand": brand, "sheets": ["standard"], "activity_id": "P123", "p4_execution": execution}
    path = "/api/p4-stop-receipts"
    dispatched_at = datetime.now(timezone.utc).isoformat()
    app = create_app(settings, Browser, archive_token="fixture-local-only")
    with TestClient(app) as client:
        request["workbook_id"] = client.post("/api/workbooks", files={"file": ("fixture.xlsx", workbook_bytes)}).json()["workbook_id"]
        assert client.get(path + "/capabilities").status_code == 401
        assert client.get(path + "/capabilities", headers=bearer).json() == {"scopes": [{"brand_id": brand_id, "store_id": store}]}
        assert client.post("/api/reviews", json=request).status_code == 401
        wrong_store = {**request, "p4_execution": {**execution, "store_id": "wrong"}}
        assert client.post("/api/reviews", headers=bearer, json=wrong_store).status_code == 422
        start = client.post("/api/reviews", headers=bearer, json=request)
        assert start.status_code == 202, start.text
        run_id = start.json()["review_id"]
        scope = {**execution, "local_run_id": run_id}
        try:
            assert closing.wait(4)
            assert client.get(f"/api/reviews/{run_id}").json()["state"] == "COMPLETED"
            assert client.post(path, headers=bearer, json=scope).status_code == 409
            stale = {**scope, "fencing_token": 8}
            assert client.post(path, headers=bearer, json=stale).status_code == 404
            assert client.post("/api/reviews", headers=bearer, json=request).json()["review_id"] == run_id
        finally:
            allow_close.set()

        # Browsing completion and browser shutdown are distinct observations.
        limit = monotonic() + 4
        while not app.state.service.bound_reviews[("fixture-task", "fixture-execution")].future.done():
            assert monotonic() < limit
            sleep(0.01)
        receipt = client.post(path, headers=bearer, json=scope)
        if close_fails:
            assert not closed.is_set()
            assert receipt.status_code == 409
        else:
            assert closed.is_set()
            assert receipt.status_code == 200
            proof = receipt.json()
            payload = proof["payload"]
            assert all(payload[field] == value for field, value in scope.items())
            assert payload["control_channel"] == "CLOSED" and payload["active_operations"] == 0
            canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
            assert proof["signature"] == hmac.digest(key, canonical, "sha256").hex()
            verifier = StopProofVerifier({
                "fixture-signer": TrustedSigner((brand_id, execution["application_id"], store), key),
            })
            assert len(verifier.verify(proof, scope, dispatched_at=dispatched_at)) == 64
            assert client.post(path, headers=bearer, json=scope).json() == proof

    with TestClient(create_app(settings, Browser, archive_token="fixture-local-only"), headers=bearer) as restarted:
        request["workbook_id"] = restarted.post("/api/workbooks", files={"file": ("fixture.xlsx", workbook_bytes)}).json()["workbook_id"]
        assert restarted.post(path, json=scope).status_code == 404
        replay = restarted.post("/api/reviews", json=request)
        assert replay.status_code == 409 and replay.json()["message"] == "P4_STOP_PRIOR_EXECUTION_UNKNOWN"
