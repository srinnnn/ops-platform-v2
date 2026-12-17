"""Real pilot workspace, loopback collector, engine and stop verifier with synthetic external systems."""
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from io import BytesIO
import json
import sys
from threading import Event
from types import SimpleNamespace
from zipfile import ZipFile

import httpx
import openpyxl
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from platform_task_workspace import TaskWorkspaceClient
from p4 import bape_client_runtime, cli, portable_review, web_device_worker
from p4.aape_scope import APP
from p4.core_files import digest
from p4.file_archive import MAX_FILE_BYTES
from p4.pilot import create_pilot_app, PREFIX
from p4.stop_proof import StopProofVerifier, TrustedSigner
from p4.tests.test_aape_engine import SCOPE, book_bytes, sample
from p4.tests.test_bape_client_runtime import Backend, contract
from p4.tests.test_enrolled_review_profile import enrolled, secret
from p4.tests.test_pilot_core_workspace import Core
from p4.tests.test_rituals_enrollment import Devices, LEASE
from p4.tools.bape.client_collector.catalog_exports import CatalogExportFile, CatalogExportIntent

BRAND = "d" * 32
ROW = {**SCOPE, "brand_id": BRAND, "workspace_secret_env": "OPS_P4_AAPE_WORKSPACE_SECRET",
       "operation": "price_review"}
SHOP = ROW["shop_id"]
PRICE = PREFIX + "/aape/price-verifications"


@pytest.fixture
def registration(monkeypatch):
    monkeypatch.setenv("OPS_P4_AAPE_BRAND_ID", BRAND)
    monkeypatch.setenv("OPS_P4_AAPE_SHOP_ID", SHOP)


@pytest.mark.parametrize("invalid", [None, {"shop_id": "22"}, {"brand_id": "b" * 32},
                                      {"operation": "promotion"}, {"contract_version": ""}])
def test_opt_in_requires_the_registered_scope_and_independent_proof(registration, monkeypatch, invalid):
    _, config, trust, launched = enrolled(monkeypatch)
    config["review_pilots"].append({**ROW, **(invalid or {})})
    key = "OPS_P4_AAPE_STOP_PROOF_SECRET"
    trust.append(dict(key_id="synthetic-aape", secret_env=key, brand_id=BRAND, application_id=APP, store_id=SHOP))
    monkeypatch.setenv(ROW["workspace_secret_env"], secret(9))
    monkeypatch.setenv(key, secret(23))
    monkeypatch.setenv("OPS_FIRST_PILOTS_CONFIG_JSON", json.dumps(config))
    monkeypatch.setenv("OPS_P4_STOP_PROOF_TRUST_JSON", json.dumps(trust))
    if invalid:
        with pytest.raises(ValueError, match="INVALID_ENROLLED"):
            cli.main()
        assert not launched
    else:
        cli.main()
        assert PRICE in {route.path for route in launched[0].routes}


class Files(Core):
    def upload(self, scope, operation_id, **fields):
        assert scope["brand_id"] == BRAND and scope["application_id"] == APP
        if not self.uploads:
            self.source = fields["content"]
        else:
            self.package = fields["content"]
        return super().upload(scope, operation_id, **fields)

    def read_original(self, scope, operation_id, *, expected_size, expected_sha256):
        assert operation_id == self.uploads[0] and scope["brand_id"] == BRAND
        assert len(self.source) == expected_size and sha256(self.source).hexdigest() == expected_sha256
        return self.source

    def certify_review_stop(self, scope, proof):
        assert proof["output_sha256"] == sha256(self.package).hexdigest()
        self.proof = proof
        return dict(task_id=scope["task_id"], execution_id=LEASE["execution_id"], proof_sha256=proof["proof_sha256"])


@pytest.mark.parametrize("failure", ["lost_reply", "not_committed", "before_stage", "restart_after_sign", "incomplete"])
def test_assignment_upload_and_verified_stop_after_lost_responses(registration, tmp_path, monkeypatch, failure):
    task, standard, capture, metadata = sample("12.31")
    if failure == "incomplete":
        book = openpyxl.load_workbook(BytesIO(standard))
        book.active.append(["ZZZZZZZZZZZZZ", "12.30"])
        standard = book_bytes(book)
    files, authority = Files(commit_before_failure=failure != "not_committed"), Devices()
    download_id = "file-3" if failure == "not_committed" else "file-2"
    def lease(request, task):
        assert request.headers["authorization"] == "Bearer " + "x" * 40
        assert request.headers["X-P4-Execution-Id"] == task["execution_id"] == LEASE["execution_id"]
        assert request.headers["X-P4-Lease-Id"] == LEASE["lease_id"]
        return LEASE
    authority.lease = lease
    def download(request, task, item, authorization=None):
        assert item["file_id"] == download_id
        if authorization is None:
            return {"authorization_id": "download-ticket"}
        assert authorization == "download-ticket"
        return files.package
    authority.download = download
    files.fail_upload = 2 if failure == "not_committed" else 0
    clients = {(BRAND, APP): TaskWorkspaceClient(files.http, "P4", APP, BRAND, lambda: BRAND)}
    trust = StopProofVerifier({"synthetic": TrustedSigner((BRAND, APP, SHOP), b"s" * 32)})
    app = create_pilot_app(None, authority, [ROW], service=files, workspace_clients=clients,
                           stop_proof_verifier=trust, enrolled_review_profile=True)
    with files.http, TestClient(app, headers={"X-Fixture-Brand": BRAND}) as server:
        data = {"brand_id": BRAND, "application_id": APP, "shop_id": SHOP}
        source = {"file": ("target.xlsx", standard)}
        assert server.post(PRICE + "/inspection", data=data, files=source).json()["mapping_confirmation_required"]
        too_large = {"file": ("target.xlsx", b"0" * (MAX_FILE_BYTES + 1))}
        assert server.post(PRICE + "/inspection", data=data, files=too_large).status_code == 413
        assert server.post(PRICE.replace("aape", "bape") + "/inspection", data=data, files=source).status_code == 404
        data.update(mapping=json.dumps(task["parameters"]["mapping"]))
        created = server.post(PRICE, files=source, data=data, headers={"Idempotency-Key": "create"})
        assert created.status_code == 202 and created.json()["state"] == "PREPARED", created.text
        tid = created.json()["task_id"]
        path = PREFIX + "/tasks/" + tid
        assert server.post(path + "/dispatch").json()["state"] == "QUEUED"
        headers = {"authorization": "Bearer " + "x" * 40, "X-P4-Execution-Id": LEASE["execution_id"],
                   "X-P4-Lease-Id": LEASE["lease_id"]}
        output = path + "/files/" + download_id

        def listed():
            return server.get(PREFIX + "/tasks", params={"brand_id": BRAND, "application_id": APP}).json()["items"][0]

        def hidden(state, *, check_download=False):
            for row in (listed(), server.get(PRICE + "/" + tid).json(), server.get(path).json()):
                assert row["state"] == state
                assert not ({"result", "review_result", "review_outcome", "result_receipt"} & row.keys())
                assert row["file_archive"]["output"]["files"] == []
            if check_download:
                assert server.post(output + "/access-authorizations").status_code == 409
                assert server.get(output, params={"authorization_id": "download-ticket"}).status_code == 409
                refreshed = server.post(path + "/archive/retry").json()
                assert refreshed["state"] == state and "result" not in refreshed
                replay = server.post(PRICE, files=source, data=data, headers={"Idempotency-Key": "create"}).json()
                assert replay["state"] == state and "review_outcome" not in replay

        authority.execution["dispatch_state"] = "RUNNING"
        for revision, status in enumerate(("WAITING_FOR_USER", "AUTH_EXPIRED", "RUNNING"), 1):
            assert server.post(path + "/progress", headers=headers,
                               json={"status": status, "revision": revision}).status_code == 200
            hidden(status)
        assert server.get(path + "/input/content", headers=headers).status_code == 403
        assert server.post(path + "/results", headers=headers,
                           json={"result_id": tid, "details": {"outcome": "PASS"}}).status_code == 403
        assert server.put(path + "/aape-capture", headers=headers, data={"metadata": "{}"},
                          files={"file": ("capture.zip", b"0" * (MAX_FILE_BYTES + 1))}).status_code == 413
        assignment = {**LEASE, "task_id": tid, "brand_id": BRAND, "application_id": APP,
                      "payload_ref": tid, "execution_target": "EMPLOYEE_AGENT", "protocol_version": "1.1-draft.1",
                      "source_application": "ops-p4-review", "message_type": "EXECUTION_ASSIGNMENT"}
        requests = []
        if failure == "before_stage":
            stage = app.state.pilot.stage

            def interrupt(current, phase, ref, item):
                assert phase == "output" and current["result_receipt"]
                monkeypatch.setattr(app.state.pilot, "stage", stage)
                raise HTTPException(503, "SYNTHETIC_INTERRUPTION")

            monkeypatch.setattr(app.state.pilot, "stage", interrupt)

        def gateway(req):
            url = req.url.path
            requests.append(url)
            if url.startswith(PREFIX):
                response = server.request(req.method, url, headers=dict(req.headers), content=req.content)
                if (url.endswith("/aape-capture") and requests.count(url) == 1
                        and failure in ("not_committed", "before_stage")):
                    assert response.status_code == 503
                    assert files.pending_operation == (failure == "not_committed")
                    files.pending_operation = False
                    hidden("ARCHIVE_PENDING")
                    return httpx.Response(503, json=response.json())
                assert response.status_code == 200, response.text
                if url.endswith("/aape-capture"):
                    hidden("VALIDATING", check_download=True)
                if url.endswith("/aape-capture") and failure == "lost_reply":
                    raise httpx.ReadTimeout("synthetic lost receipt")
                if url.endswith("/input"):
                    assert "parameters" not in response.json()
                return httpx.Response(200, json=response.json())
            body = json.loads(req.content or "{}")
            if url.endswith(("/resources/device", "/heartbeats", "/lease-renewals")):
                value = {"revision": 1}
            elif url.endswith("/claims"):
                value = {"assignment": assignment}
            elif url.endswith("/lease-checks"):
                value = {**body, "execution_id": LEASE["execution_id"], "execution_revision": 3}
            elif url.endswith("/events"):
                value = dict(event_id=body["event_id"], dispatch_state=body["status"], execution_revision=10,
                             business_validation_required=False, lease_current=True)
                if body["status"] == "EXECUTION_COMPLETED":
                    assert files.proof and backend.context is None
                    authority.execution.update(dispatch_state=body["status"], result_ref=tid, closure_state="PENDING",
                                               **{k: files.proof[k] for k in ("output_file_id", "output_sha256", "result_sha256")})
                    hidden("UNKNOWN", check_download=True)
                    authority.execution.update(closure_state="RECEIVED", output_file_id="other-file")
                    hidden("UNKNOWN")
                    authority.execution.update(output_file_id=files.proof["output_file_id"])
                    value["closure_state"] = "RECEIVED"
            elif url == portable_review.REDEEM:
                value = dict(scope, device_bearer="x" * 40, resource_id=LEASE["resource_id"],
                             resource_generation=LEASE["resource_generation"],
                             expires_at=(datetime.now(timezone.utc) + timedelta(seconds=30)).isoformat())
            else:
                pytest.fail(url)
            return httpx.Response(200, json=value)

        class Merchant(Backend):
            brand_code, store_name = "AAPE", ROW["store_name"]

            def prepare_catalog_export(self, ident, directory):
                return CatalogExportIntent(**{**metadata["intent"], "run_id": ident})

            def submit_catalog_export(self, intent):
                self.record("submit")
                raise TimeoutError("synthetic lost acknowledgement")

            def download_catalog_export(self, intent, part, directory):
                self.record("download")
                directory.mkdir(parents=True)
                local = directory / "catalog.zip"
                local.write_bytes(capture)
                return CatalogExportFile(path=local, **{**metadata["file"], "task_id": part.task_id})

        backend = Merchant(tmp_path)
        contract(tmp_path)
        evidence = tmp_path / "catalog-evidence.json"
        config = tmp_path / "catalog-export-contract.json"
        for item in (evidence, config):
            value = json.loads(item.read_bytes())
            value.update(brand_code="AAPE", store_id=SHOP, store_name=ROW["store_name"], version=ROW["contract_version"])
            value["all_goods_query"]["storeId"] = SHOP
            if item == config:
                value["evidence_sha256"] = sha256(evidence.read_bytes()).hexdigest()
            item.write_bytes(json.dumps(value).encode())
        runtime = bape_client_runtime.AapeClientRuntime
        monkeypatch.setattr(bape_client_runtime, "AapeClientRuntime",
                            lambda *a, **kw: runtime(*a, backend=backend, **kw))
        monkeypatch.setitem(sys.modules, "private_data", SimpleNamespace(ensure_private_data_dir=lambda *a, **k: None))
        monkeypatch.setattr("p4.bape_stop_protocol.configured_signer", lambda *a: (BRAND, "synthetic", b"s" * 32))
        raw_client = httpx.Client

        def client(*args, **kwargs):
            if str(kwargs.get("base_url", "")).startswith("https://gateway.invalid"):
                kwargs["transport"] = httpx.MockTransport(gateway)
            return raw_client(*args, **kwargs)

        monkeypatch.setattr(httpx, "Client", client)
        scope = portable_review.parse_start_url(f"ops-p4-review://start?brand_id={BRAND}&application_id={APP}&task_id={tid}")
        settings = {"P4_AAPE_COLLECTOR_ROOT": str(tmp_path), "P4_AAPE_STOP_SIGNER_JSON": "synthetic",
                    "P4_LOCAL_TOOL_BEARER": "t" * 40}
        def execute():
            stop = Event()
            stop.wait = lambda _: False
            portable_review.start_portable_review(scope, "https://gateway.invalid", tmp_path / "journal", None, "",
                stop, approved_verifier="a" * 43, bape_config=settings)

        if failure == "restart_after_sign":
            class Restart(BaseException):
                pass

            persist = web_device_worker.persist

            def power_loss(path, value):
                if "stop_proof" in value:
                    raise Restart()
                persist(path, value)

            with monkeypatch.context() as interrupted:
                interrupted.setattr(web_device_worker, "persist", power_loss)
                with pytest.raises(Restart):
                    execute()
            journal = next((tmp_path / "journal").rglob("assignment.json"))
            assert "stop_proof" not in json.loads(journal.read_bytes())
            signed = next((tmp_path / "stop-receipts").glob("*.json"))
            original = signed.read_bytes()
            calls = backend.calls.copy()
            monkeypatch.setattr(bape_client_runtime, "AapeClientRuntime",
                                lambda *a, **k: pytest.fail("reopened collector on restart"))
            for bad in (None, {**json.loads(original)["receipt"], "signature": "0" * 64}):
                signed.write_text(json.dumps({**json.loads(original), "receipt": bad}), encoding="utf-8")
                with pytest.raises(web_device_worker.ExecutionReconciliationRequired):
                    execute()
                assert path + "/stop-proof" not in requests and journal.exists()
            signed.write_bytes(original)
            execute()
            assert backend.calls == calls and not journal.exists()
            assert requests.count(path + "/stop-proof") == 1
            assert files.proof["proof_sha256"] == digest(json.loads(original)["receipt"])
        else:
            execute()
        assert backend.calls.count("submit") == backend.calls.count("download") == 1
        assert requests.count(path + "/aape-capture") == (2 if failure in ("not_committed", "before_stage") else 1)
        assert len(files.uploads) == (3 if failure == "not_committed" else 2)
        assert len(set(files.uploads)) == 2
        detail = server.get(PRICE + "/" + tid).json()
        expected = ("INCOMPLETE", "UNKNOWN") if failure == "incomplete" else ("COMPLETED", "FAIL")
        assert (detail["state"], detail["review_result"]["outcome"]) == expected
        summary = listed()
        assert (summary["state"], summary["review_outcome"]) == expected
        assert files.proof["result_sha256"] == digest(detail["result"]) == detail["result_receipt"]["result_sha256"]
        assert server.post(output + "/access-authorizations", headers={"x-fixture-owner": "other"}).status_code == 404
        grant = server.post(output + "/access-authorizations").json()
        downloaded = server.get(output, params=grant)
        assert downloaded.content == files.package and "aape-verification.zip" in downloaded.headers["Content-Disposition"]
        with ZipFile(BytesIO(files.package)) as reports:
            assert reports.read("capture.zip") == capture
            assert json.loads(reports.read("summary.json"))["brand_code"] == "AAPE"
