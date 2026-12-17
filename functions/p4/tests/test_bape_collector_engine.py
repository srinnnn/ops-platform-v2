from copy import deepcopy
from dataclasses import asdict
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import sys
from types import SimpleNamespace
from zipfile import ZipFile

import httpx
import openpyxl
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from p4.bape_engine import review_bape
from p4.bape_collector import BapeCollector
from p4.bape_employee import run_bape_assignment, PREFIX
from p4.tools.bape.original.catalog_exports import CatalogExportIntent, CatalogExportFile


CODE = "ABCDEFGHIJKLM"
TID = "a" * 32


def book_bytes(book):
    stream = BytesIO()
    book.save(stream)
    book.close()
    return stream.getvalue()


def fixture(sale="12.30", grain="PLU"):
    book = openpyxl.Workbook()
    book.active.title = "Prices"
    book.active.append([grain, "目标价"])
    book.active.append([CODE if grain == "PLU" else CODE + "01", "12.30"])
    standard = book_bytes(book)
    book = openpyxl.Workbook()
    spu = book.active
    spu.title = "SPU信息"
    spu.append([])
    header = [None] * 24
    for index, value in {0: "商品编码", 1: "商品ID", 13: "价格类型", 23: "状态"}.items():
        header[index] = value
    spu.append(header)
    row = [None] * 24
    for index, value in {0: CODE, 1: "1", 13: "标准价格", 23: "销售中"}.items():
        row[index] = value
    spu.append(row)
    sku = book.create_sheet("SKU信息")
    sku.append([])
    sku.append(["商品编码", "SKU编码", "SKU ID", None, "销售价", "吊牌价", "是否禁用"])
    sku.append([CODE, CODE + "01", "2", None, sale, "100", "否"])
    stream = BytesIO()
    with ZipFile(stream, "w") as archive:
        archive.writestr("catalog.xlsx", book_bytes(book))
    capture = stream.getvalue()
    intent = CatalogExportIntent(TID, "BAPE", "合成店铺", "22", "synthetic-operator", "2026-12-09T00:00:00+00:00", 1, 1, 1, (), "synthetic-contract", "ZIP", True)
    metadata = {"intent": asdict(intent), "file": {"task_id": "export1", "file_name": "catalog.zip", "sha256": sha256(capture).hexdigest(), "size": len(capture), "created_at": "2026-12-09T00:00:01+00:00", "downloaded_at": "2026-12-09T00:00:02+00:00", "workbook_count": 1}, "collection_complete": True}
    task = {"tool": "bape", "task_id": TID, "shop_id": "22", "standard_sha256": sha256(standard).hexdigest(), "parameters": {"mapping": {"sheet": "Prices", "header_row": 1, "code_column": 1, "price_column": 2, "grain": grain}}}
    return task, standard, capture, metadata


@pytest.mark.parametrize("grain", ["PLU", "SKU"])
@pytest.mark.parametrize("sale,outcome", [("12.30", "PASS"), ("12.31", "FAIL")])
def test_original_algorithm_recomputes_and_archives(grain, sale, outcome):
    args = fixture(sale, grain)
    result = review_bape(*args)
    assert result["result"]["outcome"] == outcome
    assert result["summary"]["compared_skus"] == 1
    assert result["content"] == review_bape(*args)["content"]
    with ZipFile(BytesIO(result["content"])) as package:
        assert set(package.namelist()) == {"capture.zip", "capture.json", "summary.json", "details.csv", "differences.csv", "exceptions.csv"}
        assert package.read("capture.zip") == args[2]


@pytest.mark.parametrize("mutation", ["scope", "counts", "hash", "partial", "client_verdict", "baseline", "parts"])
def test_invalid_collection_cannot_pass(mutation):
    task, standard, capture, metadata = fixture()
    if mutation == "scope": metadata["intent"]["store_id"] = "other"
    if mutation == "counts": metadata["intent"]["expected_skus"] = 2
    if mutation == "hash": metadata["file"]["sha256"] = "0" * 64
    if mutation == "partial": metadata["collection_complete"] = False
    if mutation == "client_verdict": metadata["outcome"] = "PASS"
    if mutation == "baseline": metadata["intent"]["baseline_ids"] = ["export1"]
    if mutation == "parts": metadata["file"]["workbook_count"] = 2
    with pytest.raises((ValueError, RuntimeError)):
        review_bape(task, standard, capture, metadata)


def test_fixed_original_source_hashes():
    root = Path(__file__).parents[1] / "tools/bape/original"
    manifest = json.loads((root / "source-sha256.json").read_text("utf-8-sig"))
    for name, expected in manifest.items():
        assert sha256((root / name).read_bytes()).hexdigest() == expected


def test_employee_only_transfers_capture():
    task, _, content, metadata = fixture("12.31")
    task.update(execution_id="e", brand_id="b", application_id="a")
    assignment = {**task, "payload_ref": TID, "execution_target": "EMPLOYEE_AGENT", "protocol_version": "1.1-draft.1", "source_application": "ops-p4-review", "message_type": "EXECUTION_ASSIGNMENT", "lease_id": "l", "fencing_token": 1}
    calls = []
    def local(req):
        calls.append(req.url.path)
        route = req.url.path.removeprefix(PREFIX)
        if route == "/status": return httpx.Response(200, json={"brand_code": "BAPE", "store_id": "22", "capabilities": {"catalog_export_collection": True}})
        if route == "/captures":
            assert json.loads(req.content) == {"task_id": TID}
            return httpx.Response(200, json={"id": TID, "shop_id": "22", "phase": "COMPLETE", "metadata": metadata})
        if route.endswith("/content"): return httpx.Response(200, content=content)
        pytest.fail(route)
    def remote(req):
        if req.method == "GET":
            assert req.url.path.endswith("/input")
            return httpx.Response(200, json=task)
        assert req.method == "PUT" and req.url.path.endswith("/bape-capture")
        assert content in req.content
        return httpx.Response(200, json={"task_id": TID, "execution_id": "e", "result_id": TID, "result_sha256": "f" * 64, "output_sha256": "1" * 64, "file_archive": {"output": {"state": "VERIFIED", "files": [{"sha256": "1" * 64, "file_id": "file"}]}}})
    with httpx.Client(base_url="https://functions", transport=httpx.MockTransport(remote)) as server, httpx.Client(base_url="http://127.0.0.1", transport=httpx.MockTransport(local)) as device:
        run_bape_assignment(server, device, assignment, verify_lease=lambda: None)
    assert not any("verification" in path or "/files" in path for path in calls)


def test_unknown_submit_restart_only_polls(tmp_path, monkeypatch):
    task, _, _, metadata = fixture()
    intent = CatalogExportIntent(**metadata["intent"])
    calls = []
    def submit(value):
        calls.append("submit")
        raise TimeoutError("synthetic timeout")
    backend = SimpleNamespace(prepare_catalog_export=lambda *a: intent, submit_catalog_export=submit,
        poll_catalog_export=lambda *a: calls.append("poll") or SimpleNamespace(state="PENDING"))
    monkeypatch.setitem(sys.modules, "bape_launch.catalog_exports", SimpleNamespace(CatalogExportIntent=CatalogExportIntent, catalog_export_task_count=lambda _: 1))
    collector = BapeCollector(backend, tmp_path, "22")
    assert collector.step(TID)["phase"] == "UNKNOWN"
    assert BapeCollector(backend, tmp_path, "22").step(TID)["phase"] == "WAITING_EXPORT"
    assert calls == ["submit", "poll"]


def test_sidecar_refuses_legacy_compute_routes():
    from p4.bape_sidecar import create_sidecar, PREFIX as sidecar_prefix
    app = create_sidecar(FastAPI(), "http://localhost", "a" * 32)
    client = TestClient(app)
    for route in ("files", "verifications", "batches/" + TID, "verifications/" + TID + "/reports/summary"):
        response = client.post(sidecar_prefix + route, headers={"Authorization": "Bearer " + "a" * 32})
        assert response.status_code == 404


@pytest.mark.parametrize("suffix", ["", "/content"])
@pytest.mark.parametrize("has_state", [False, True])
def test_sidecar_read_never_starts_unbound_capture(tmp_path, suffix, has_state):
    import asyncio
    from p4.bape_sidecar import create_sidecar, PREFIX as sidecar_prefix
    calls = []
    inner = FastAPI()
    service = SimpleNamespace(connection={"state": "CONNECTED"},
        pool=SimpleNamespace(submit=lambda fn: SimpleNamespace(result=fn)))
    inner.state.brands = {"BAPE": SimpleNamespace(service=service)}
    stops = SimpleNamespace(close_future=None, active=None, _path=lambda ident: tmp_path / (ident + ".binding"))
    app = create_sidecar(inner, "http://localhost", "a" * 32, stop_receipts=stops)
    app.state.inner_client = None
    app.state.stop_lock = asyncio.Lock()
    root = tmp_path / "captures"
    root.mkdir()
    if has_state:
        (root / TID).mkdir()
        (root / TID / "state.json").write_text('{}')
    app.state.collector = SimpleNamespace(root=root, status=lambda ident: {"phase": "PREPARING"},
        step=lambda ident: calls.append(ident), content=lambda ident: calls.append(ident))
    response = TestClient(app).get(sidecar_prefix + "captures/" + TID + suffix,
        headers={"Authorization": "Bearer " + "a" * 32})
    assert response.status_code == 404
    assert calls == []
    assert not (root / TID / "state.json").exists() or has_state


def test_collector_stop_proof_closes_browser_without_verification(tmp_path, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from p4.bape_stop_receipts import BapeCollectionStopReceipts
    from p4.platform import canonical
    import hmac
    import time
    task, _, content, metadata = fixture()
    collector = BapeCollector(None, tmp_path / "captures", "22")
    directory = collector.directory(TID)
    download = directory / "capture.zip"
    download.write_bytes(content)
    collector.save({"id": TID, "shop_id": "22", "phase": "COMPLETE", "file_path": str(download), **metadata})
    signer = ("brand", "synthetic-key", b"s" * 32)
    stops = BapeCollectionStopReceipts(tmp_path / "stops", "22", signer)
    stops.collector = collector
    scope = {"task_id": TID, "execution_id": "e", "brand_id": "brand", "application_id": "p4-bape-price-verification", "store_id": "22", "resource_id": "r", "resource_generation": 1, "lease_id": "l", "fencing_token": 1, "input_sha256": task["standard_sha256"]}
    stops.bind_collection(scope, TID)
    backend = SimpleNamespace(context=object(), page=object(), _pw=object(), _lock=object())
    connection = {"state": "CONNECTED"}
    def disconnect():
        connection["state"] = "NOT_CONNECTED"
        for name in ("context", "page", "_pw", "_lock"): setattr(backend, name, None)
    with ThreadPoolExecutor(max_workers=1) as pool:
        service = SimpleNamespace(pool=pool, backend=backend, connection=connection, _disconnect=disconnect,
            store=SimpleNamespace(has_active_price_work=lambda: False))
        raw = {**scope, "local_run_id": TID}
        from fastapi import HTTPException
        for _ in range(100):
            try:
                receipt = stops.receipt(raw, service)
                break
            except HTTPException as exc:
                assert exc.detail == "P4_STOP_NOT_CONFIRMED"
                time.sleep(.001)
        else: pytest.fail("关闭证明未生成")
    assert receipt["payload"]["control_channel"] == "CLOSED"
    assert receipt["signature"] == hmac.digest(signer[2], canonical(receipt["payload"]), "sha256").hex()
    restarted = BapeCollectionStopReceipts(tmp_path / "stops", "22", signer)
    assert restarted.receipt(raw, None) == receipt
    with pytest.raises(HTTPException):
        restarted.bind_collection({**scope, "lease_id": "other"}, TID)


def test_capture_endpoint_computes_fail_and_rejects_replacement():
    from p4.bape_capture_routes import install_bape_capture_routes
    from fastapi import HTTPException
    task, standard, content, metadata = fixture("12.31")
    task.update(execution_id="e", brand_id="b", application_id="a")
    output = []
    class Workspace:
        service = SimpleNamespace(read_original=lambda *a, **k: standard)
        state = SimpleNamespace(snapshot=lambda task: {"inputs": {"state": "VERIFIED", "files": [{"operation_id": "op", "size": len(standard)}]}})
        def leased(self, request, tid):
            assert request.headers["X-P4-Lease-Id"] == "lease"
            return deepcopy(task)
        def changes(self, tid, fields, immutable=()):
            for key in immutable:
                if task.get(key) is not None and task[key] != fields[key]: raise HTTPException(409, "CONFLICT")
            task.update(fields)
            return deepcopy(task)
        def stage(self, task, phase, ref, item):
            output.append(item.content)
            return {"output": {"state": "VERIFIED", "files": [{"file_id": "out", "sha256": sha256(item.content).hexdigest()}]}}
    app = FastAPI()
    app.state.pilot = Workspace()
    install_bape_capture_routes(app)
    client = TestClient(app)
    def upload(facts):
        return client.put("/api/p4/v1/tasks/" + TID + "/bape-capture", headers={"X-P4-Lease-Id": "lease"}, data={"metadata": json.dumps(facts)}, files={"file": ("capture.zip", content)})
    assert upload(metadata).status_code == 200
    assert task["review_result"]["outcome"] == "FAIL"
    assert task["review_result"]["producer"] == "FUNCTIONS"
    from p4.platform import digest
    assert task['review_result']['result_sha256'] == digest(task['result'])
    assert isinstance(task['timing']['executionMs'], int)
    assert isinstance(task['timing']['deliveryMs'], int)
    assert upload(metadata).status_code == 200
    assert output[0] == output[1]
    replaced = deepcopy(metadata)
    replaced["intent"]["operator_id"] = "other"
    assert upload(replaced).status_code == 409
    assert task["review_result"]["outcome"] == "FAIL"

@pytest.mark.parametrize("changed", ["revoked", "execution_id", "employee_id", "shop_id", "standard_sha256"])
def test_bape_capture_rechecks_lease_after_calculation(changed):
    from fastapi import HTTPException
    from p4.bape_capture_routes import install_bape_capture_routes

    task, standard, content, metadata = fixture()
    task.update(execution_id="e", employee_id="user", brand_id="b", application_id="a")
    calls = []

    def lease(request, tid):
        calls.append(tid)
        if len(calls) == 1:
            return deepcopy(task)
        if changed == "revoked":
            raise HTTPException(403, "PERMISSION_DENIED")
        return {**task, changed: "different"}

    app = FastAPI()
    app.state.pilot = SimpleNamespace(
        service=SimpleNamespace(read_original=lambda *a, **kw: standard),
        state=SimpleNamespace(snapshot=lambda task: {"inputs": {"state": "VERIFIED",
            "files": [{"operation_id": "op", "size": len(standard)}]}}),
        leased=lease,
        changes=lambda *a, **kw: pytest.fail("stale result persisted"),
        stage=lambda *a, **kw: pytest.fail("stale archive started"),
    )
    install_bape_capture_routes(app)
    with TestClient(app) as client:
        result = client.put("/api/p4/v1/tasks/" + TID + "/bape-capture",
            data={"metadata": json.dumps(metadata)}, files={"file": ("capture.zip", content)})
    assert calls == [TID, TID]
    assert result.status_code == (403 if changed == "revoked" else 409)
    assert result.json()["detail"] == ("PERMISSION_DENIED" if changed == "revoked" else "BAPE_TASK_CHANGED")
