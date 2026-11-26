"""Optional integration with the V24 reference release and its synthetic export fixture."""
import csv
from hashlib import sha256
from io import StringIO
import json
import os
from pathlib import Path
import subprocess
import sys
from threading import Event
from time import monotonic, sleep

import pytest


@pytest.mark.parametrize("mode", ["legacy", "portable", "close-fails"])
def test_v24_mapping_csv_and_archive(tmp_path, mode):
    release, fixtures = os.getenv("P4_TEST_V24_RELEASE"), os.getenv("P4_TEST_V24_FIXTURES")
    if not release or not fixtures:
        pytest.skip("set P4_TEST_V24_RELEASE and P4_TEST_V24_FIXTURES to the archived package and its reference tests")
    subprocess.run([sys.executable, str(Path(__file__).resolve()), release, fixtures, str(tmp_path), mode], check=True)


def check(release, fixtures, root, mode):
    from p4.bape_sidecar import create_sidecar, load_release
    load_release(release)
    sys.path.append(str(fixtures))
    from test_verification_runs import ExportBackend, CODE, workbook
    from bape_launch.brand_runtime import BrandConfig
    from bape_launch.price_app import ApplicationConfig, create_app
    from p4.bape_employee import run_bape_assignment
    from p4.bape_routes import PREFIX
    from p4.bape_sidecar import PREFIX as LOCAL_PREFIX
    from p4.bape_stop_receipts import BapeStopReceipts
    from p4.core_files import ServiceFileReceipt
    from p4.pilot import create_pilot_app
    from p4.stop_proof import StopProofVerifier, TrustedSigner
    from p4.web_device_worker import stop_execution_context
    from fastapi.testclient import TestClient

    portable = mode != "legacy"
    lease = {"resource_id": "fixture-resource", "resource_generation": 2, "lease_id": "fixture-lease", "fencing_token": 4}

    class SyntheticCore:
        def __init__(self):
            self.files = {}
            self.certifications = []

        def employee(self, request, *scope):
            return "employee-fixture"

        def bind(self, request, task):
            pass

        def devices(self, *scope):
            return self

        def dispatch(self, request, task):
            return "e-" + task["task_id"]

        def lease(self, request, task):
            assert request.headers["X-P4-Execution-Id"] == task["execution_id"]
            return lease

        def certify_review_stop(self, scope, proof):
            self.certifications.append(proof)
            return {"task_id": scope["task_id"], "execution_id": proof["execution_id"],
                    "proof_sha256": proof["proof_sha256"]}

        def receipt(self, scope, operation_id):
            if operation_id in self.files:
                return self.files[operation_id][0]

        def upload(self, scope, operation_id, *, name, role, content, sha256):
            row = ServiceFileReceipt(operation_id, "f-"+operation_id, len(content), sha256, role, name)
            self.files[operation_id] = row, content
            return row

        def read_original(self, scope, operation_id, **kwargs):
            return self.files[operation_id][1]

    core = SyntheticCore()
    scope = {"tool":"bape","brand":"BAPE","brand_id":"fixture-brand","shop_id":"BAPE",
             "application_id":"p4-bape-price-verification"}
    key = bytes(range(32))
    signer = (scope["brand_id"], "fixture-bape-issuer", key)
    stop_root = root / "stop-journal"
    stops = BapeStopReceipts(stop_root, scope["shop_id"], signer) if portable else None
    verifier = StopProofVerifier({signer[1]: TrustedSigner(
        (scope["brand_id"], scope["application_id"], scope["shop_id"]), key,
    )}) if portable else None
    pilot = create_pilot_app(root/"p4",core,[scope],service=core,stop_proof_verifier=verifier)
    cfg = ApplicationConfig(deployment_mode="LOCAL",instance_id="synthetic",log_dir=root/"logs",brands=[
        BrandConfig(brand_code="BAPE",store_id="BAPE",store_name="BAPE Test",runtime=root/"v24")])
    v24 = create_app(cfg)
    token = "fixture-local-bearer-0123456789abcdef"
    app = create_sidecar(v24,f"http://{cfg.host}:{cfg.port}",token,stop_receipts=stops)

    class ControlledFixture(ExportBackend):
        _lock = _pw = page = context = None
        connecting = 0

        def connect(self):
            self.connecting += 1
            self.context = object()
            return {"state": "BROWSER_OPEN"}

        def inspect_identity(self):
            return {"state": "READY"}

        def close(self):
            if self.context is None:
                return
            close_entered.set()
            assert allow_close.wait(10)
            if mode == "close-fails" and not close_failed.is_set():
                close_failed.set()
                raise OSError("synthetic browser close failure")
            self.context = None

    close_entered, allow_close, close_failed = Event(), Event(), Event()
    with TestClient(pilot) as remote, TestClient(app,base_url="http://127.0.0.1",follow_redirects=False) as local:
        service = v24.state.brands["BAPE"].service
        backend = ControlledFixture() if portable else ExportBackend()
        service.backend = backend
        service._refresh_capabilities()
        local.headers["Authorization"] = "Bearer "+token
        if portable:
            remote.headers.update({"X-P4-Resource-Id":lease["resource_id"],"X-P4-Resource-Generation":"2"})
            capabilities = local.get(LOCAL_PREFIX + "status").json()
            assert capabilities["capabilities"]["p4_stop_proof"] is True
            assert capabilities["p4_stop_proof_brand_id"] == scope["brand_id"]
        examples = [("PLU",CODE,"900","PASS"),("SKU",CODE+"BLACK","901","DIFFERENCES")]
        for grain, code, price, expected in examples[:1] if mode == "close-fails" else examples:
            source = root/(grain+".xlsx")
            workbook(source,[("编码","目标价"),(code,price)])
            mapping = {"sheet":"Prices","grain":grain,"header_row":1,"code_column":1,"price_column":2}
            data = {k:scope[k] for k in ("shop_id","brand_id","application_id")}
            data["mapping"] = json.dumps(mapping)
            args = {"data":data,"files":{"file":("target.xlsx",source.read_bytes())},
                    "headers":{"Idempotency-Key":"fixture-"+grain}}
            job = remote.post(PREFIX,**args).raise_for_status().json()
            tid = job["task_id"]
            assert remote.post(PREFIX,**args).json()["task_id"] == tid
            assignment = {"task_id":tid,"execution_id":job["execution_id"],"payload_ref":tid,"protocol_version":"1.1-draft.1",
                "execution_target":"EMPLOYEE_AGENT","message_type":"EXECUTION_ASSIGNMENT","source_application":"ops-p4-review",
                "application_id":job["application_id"],"brand_id":job["brand_id"],"fencing_token":4,"lease_id":"fixture-lease"}
            result = run_bape_assignment(remote,local,assignment,verify_lease=lambda:None,portable=portable,
                                         wait=lambda _:service.pool.submit(lambda:None).result(15))
            final = remote.get(PREFIX+"/"+tid).raise_for_status().json()
            assert (final["state"],final["result"]["verification_result"]) == ("COMPLETED",expected)
            archive = final["file_archive"]
            assert archive["state"] == "VERIFIED"
            item = archive["output"]["files"][0]
            report = core.files[item["operation_id"]][1]
            assert sha256(report).hexdigest() == final["result"]["output_sha256"]
            rows = list(csv.DictReader(StringIO(report.decode("utf-8-sig"))))
            assert [(r["sku_code"],r["state"]) for r in rows] == [
                (CODE+"BLACK","MATCHED" if grain=="PLU" else "MISMATCH")]
            if not portable:
                continue
            execution = stop_execution_context(assignment, final, lease["resource_id"], lease["resource_generation"])
            stop_request = {**execution,"local_run_id":result["result_id"]}
            stop_path = LOCAL_PREFIX + "p4-stop-receipts"
            batch_id = service.catalog.get(result["result_id"])["batch_id"]
            original_request = local.get(LOCAL_PREFIX + "batches/" + batch_id).json()["request"]
            local_start = LOCAL_PREFIX + "verifications"
            local_body = {"file_id": original_request["file_id"], "mapping": mapping, "exclusions": {}}
            local_headers = {"Idempotency-Key": tid}
            assert local.post(local_start, json=local_body, headers=local_headers).status_code == 422
            conflicting = {**local_body, "p4_execution": {**execution, "fencing_token": 5}}
            assert local.post(local_start, json=conflicting, headers=local_headers).status_code == 409
            close_entered.clear()
            allow_close.clear()
            try:
                assert local.post(stop_path, json={**stop_request, "fencing_token": 3}).status_code == 404
                with pytest.raises(ValueError, match="BAPE_STOP_PRIOR_EXECUTION_UNKNOWN"):
                    BapeStopReceipts(stop_root, scope["shop_id"], signer)
                response = local.post(stop_path,json=stop_request)
                assert response.status_code == 409 and response.json()["detail"] == "P4_STOP_NOT_CONFIRMED"
                assert close_entered.wait(5)
                assert local.post(LOCAL_PREFIX+"browser/connect",json={}).status_code == 409
            finally:
                allow_close.set()
            service.pool.submit(lambda:None).result(15)
            response = local.post(stop_path,json=stop_request)
            if mode == "close-fails":
                assert close_failed.is_set() and response.status_code == 409
                assert len(core.certifications) == 0
                continue
            proof = response.raise_for_status().json()
            assert local.post(stop_path,json=stop_request).json() == proof
            assert BapeStopReceipts(stop_root, scope["shop_id"], signer).receipt(stop_request, None) == proof
            replay = local.post(local_start, json={**local_body, "p4_execution": execution}, headers=local_headers)
            assert replay.raise_for_status().json()["id"] == batch_id
            headers = {"X-P4-Execution-Id":job["execution_id"], "X-P4-Lease-Id":"fixture-lease", "X-P4-Fencing-Token":"4"}
            certified = remote.post(f"/api/p4/v1/tasks/{tid}/stop-proof",json=proof,headers=headers).raise_for_status().json()
            assert certified["state"] == "RECORDED"
            assert core.certifications[-1]["output_file_id"] == item["file_id"]
        assert backend.submits == (1 if mode == "close-fails" else 2)
        if portable:
            assert backend.connecting == backend.submits


if __name__ == "__main__":
    sys.path.insert(0,str(Path(__file__).resolve().parents[2]))
    check(*map(Path,sys.argv[1:4]),sys.argv[4])
