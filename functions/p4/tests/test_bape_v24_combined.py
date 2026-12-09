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
    from dataclasses import replace
    from types import SimpleNamespace
    from zipfile import ZipFile
    from io import BytesIO
    from p4.bape_sidecar import create_sidecar, load_release, PREFIX as LOCAL_PREFIX
    load_release(release)
    from bape_launch.brand_runtime import BrandConfig
    from bape_launch.price_app import ApplicationConfig, create_app
    from bape_launch.catalog_exports import CatalogExportIntent, CatalogExportFile, CatalogExportPoll, CatalogExportPart, CatalogExportSubmission
    from p4.tests.test_bape_collector_engine import fixture
    from p4.bape_employee import run_bape_assignment
    from p4.bape_routes import PREFIX
    from p4.bape_stop_receipts import BapeCollectionStopReceipts
    from p4.core_files import ServiceFileReceipt
    from p4.pilot import create_pilot_app
    from p4.stop_proof import StopProofVerifier, TrustedSigner
    from p4.web_device_worker import stop_execution_context
    from fastapi.testclient import TestClient
    portable = mode != "legacy"
    task, standard, capture, metadata = fixture("12.31")
    lease = {"resource_id":"fixture-resource", "resource_generation":2, "lease_id":"fixture-lease", "fencing_token":4}
    class SyntheticCore:
        def __init__(self): self.files, self.certifications = {}, []
        def employee(self, request, *scope): return "employee-fixture"
        def bind(self, request, task): pass
        def devices(self, *scope): return self
        def dispatch(self, request, task): return "e-" + task["task_id"]
        def lease(self, request, task):
            assert request.headers["X-P4-Execution-Id"] == task["execution_id"]
            return lease
        def certify_review_stop(self, scope, proof):
            self.certifications.append(proof)
            return {"task_id":scope["task_id"], "execution_id":proof["execution_id"], "proof_sha256":proof["proof_sha256"]}
        def receipt(self, scope, operation_id):
            if operation_id in self.files: return self.files[operation_id][0]
        def upload(self, scope, operation_id, *, name, role, content, sha256):
            row = ServiceFileReceipt(operation_id, "f-"+operation_id, len(content), sha256, role, name)
            self.files[operation_id] = row, content
            return row
        def read_original(self, scope, operation_id, **kwargs): return self.files[operation_id][1]
    core = SyntheticCore()
    scope = {"tool":"bape", "brand":"BAPE", "brand_id":"fixture-brand", "shop_id":"22", "application_id":"p4-bape-price-verification"}
    signer = (scope["brand_id"], "fixture-issuer", bytes(range(32)))
    stops = BapeCollectionStopReceipts(root/"stop", "22", signer) if portable else None
    verifier = StopProofVerifier({signer[1]:TrustedSigner((scope["brand_id"],scope["application_id"],"22"),signer[2])}) if portable else None
    pilot = create_pilot_app(root/"p4",core,[scope],service=core,stop_proof_verifier=verifier)
    cfg = ApplicationConfig(deployment_mode="LOCAL",instance_id="synthetic",log_dir=root/"logs",brands=[BrandConfig(brand_code="BAPE",store_id="22",store_name="合成店铺",runtime=root/"v24")])
    inner = create_app(cfg)
    token = "fixture-local-bearer-0123456789abcdef"
    app = create_sidecar(inner,f"http://{cfg.host}:{cfg.port}",token,stop_receipts=stops)
    class Backend:
        context = page = _pw = _lock = None
        submits = connects = 0
        close_failed = False
        def connect(self):
            self.connects += 1
            self.context = object()
            return {"state":"BROWSER_OPEN"}
        def inspect_identity(self): return {"state":"READY"}
        def catalog_export_capability(self): return {"available":True,"contract_version":"synthetic","blockers":[]}
        def execution_contract_capability(self, _): return {"available":False,"blockers":[]}
        def prepare_catalog_export(self, ident, directory): return CatalogExportIntent(**{**metadata["intent"],"run_id":ident})
        def submit_catalog_export(self, intent):
            self.submits += 1
            return CatalogExportSubmission(True, ("export1",))
        def poll_catalog_export(self, intent, ids): return CatalogExportPoll("COMPLETE",(CatalogExportPart("export1","catalog.zip",metadata["file"]["created_at"],"COMPLETE"),))
        def download_catalog_export(self, intent, part, directory):
            directory.mkdir(parents=True, exist_ok=True)
            path = directory/"catalog.zip"
            path.write_bytes(capture)
            return CatalogExportFile(path=path,**metadata["file"])
        def close(self):
            if mode == "close-fails" and self.context is not None and not self.close_failed:
                self.close_failed = True
                raise OSError("合成关闭失败")
            self.context = None
    with TestClient(pilot) as remote, TestClient(app,base_url="http://127.0.0.1",follow_redirects=False) as local:
        service = inner.state.brands["BAPE"].service
        service.backend = backend = Backend()
        app.state.collector.backend = backend
        service._refresh_capabilities()
        local.headers["Authorization"] = "Bearer " + token
        remote.headers.update({"X-P4-Resource-Id":lease["resource_id"],"X-P4-Resource-Generation":"2"})
        args = {"data":{**{key:scope[key] for key in ("shop_id","brand_id","application_id")},"mapping":json.dumps(task["parameters"]["mapping"])},"files":{"file":("standard.xlsx",standard)},"headers":{"Idempotency-Key":"synthetic"}}
        job = remote.post(PREFIX,**args).raise_for_status().json()
        tid = job["task_id"]
        assignment = {"task_id":tid,"execution_id":job["execution_id"],"payload_ref":tid,"protocol_version":"1.1-draft.1","execution_target":"EMPLOYEE_AGENT","message_type":"EXECUTION_ASSIGNMENT","source_application":"ops-p4-review","application_id":scope["application_id"],"brand_id":scope["brand_id"],"fencing_token":4,"lease_id":"fixture-lease"}
        result = run_bape_assignment(remote,local,assignment,verify_lease=lambda:None,portable=portable,wait=lambda _:None)
        final = remote.get(PREFIX+"/"+tid).raise_for_status().json()
        assert final["result"]["outcome"] == "FAIL" and final["state"] == "COMPLETED"
        item = final["file_archive"]["output"]["files"][0]
        with ZipFile(BytesIO(core.files[item["operation_id"]][1])) as package:
            assert package.read("capture.zip") == capture
        assert local.post(LOCAL_PREFIX+"verifications").status_code == 404
        if portable:
            execution = stop_execution_context(assignment,final,lease["resource_id"],lease["resource_generation"])
            raw = {**execution,"local_run_id":result["result_id"]}
            for _ in range(100):
                response = local.post(LOCAL_PREFIX+"p4-stop-receipts",json=raw)
                service.pool.submit(lambda:None).result(15)
                if mode == "close-fails" and backend.close_failed:
                    assert response.status_code == 409 and core.certifications == []
                    break
                if response.status_code == 200: break
            else: raise AssertionError("没有关闭证明")
            if mode != "close-fails":
                proof = response.json()
                assert local.get(LOCAL_PREFIX+"captures/"+tid).json()["phase"] == "COMPLETE"
                assert backend.connects == 1
                headers = {"X-P4-Execution-Id":job["execution_id"],"X-P4-Lease-Id":"fixture-lease","X-P4-Fencing-Token":"4"}
                certified = remote.post(f"/api/p4/v1/tasks/{tid}/stop-proof",json=proof,headers=headers).raise_for_status().json()
                assert certified["state"] == "RECORDED"
                assert core.certifications[-1]["output_file_id"] == item["file_id"]
        assert backend.submits == 1


if __name__ == "__main__":
    sys.path.insert(0,str(Path(__file__).resolve().parents[2]))
    check(*map(Path,sys.argv[1:4]),sys.argv[4])
