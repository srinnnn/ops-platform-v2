"""Optional Windows release test. Provide an isolated original V24 release path."""
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest


def test_installed_v24_private_session(tmp_path):
    release = os.environ.get("P4_TEST_V24_RELEASE")
    if not release:
        pytest.skip("set P4_TEST_V24_RELEASE to the original unpacked V24 package")
    subprocess.run([sys.executable, str(Path(__file__).resolve()), release, str(tmp_path)], check=True)


def check(release, state):
    from p4.bape_sidecar import PREFIX, create_sidecar, load_release
    load_release(release)
    from bape_launch.brand_runtime import BrandConfig
    from bape_launch.price_app import ApplicationConfig, create_app
    from fastapi.testclient import TestClient
    from openpyxl import Workbook
    from io import BytesIO
    from hashlib import sha256
    from unittest.mock import patch

    cfg = ApplicationConfig(deployment_mode="LOCAL", instance_id="p4-synthetic", log_dir=state/"logs",
                            brands=[BrandConfig(brand_code="BAPE", store_id="shop-test", store_name="Fixture", runtime=state/"data")])
    inner = create_app(cfg)
    token = "fixture-local-bearer-0123456789abcdef"
    app = create_sidecar(inner, f"http://{cfg.host}:{cfg.port}", token)
    with TestClient(app) as sidecar:
        runtime = inner.state.brands["BAPE"]
        assert sidecar.get(PREFIX+"status").status_code == 401
        sidecar.headers["Authorization"] = "Bearer " + token
        assert sidecar.get(PREFIX+"status").json()["store_id"] == "shop-test"
        assert sidecar.get("/api/application").status_code == 404
        assert sidecar.post(PREFIX+"batches/abc/execute").status_code == 404
        assert sidecar.post(PREFIX+"verifications",headers={"Origin":"https://other.example"}).status_code == 403
        source=BytesIO()
        wb=Workbook()
        wb.active.title="Fixture"
        wb.active.append(["PLU","目标价"])
        wb.active.append(["ABCDEFGHIJKLM","12.30"])
        wb.save(source)
        data=source.getvalue()
        h={"Idempotency-Key":"test-verify"}
        def upload():
            receipt = sidecar.post(PREFIX+"files", files={"file":("target.xlsx",data)},headers=h)
            assert receipt.status_code == 201, receipt.text
            return receipt.json()
        f=upload()
        assert f["file_id"]==upload()["file_id"]
        assert f["sha256"]==sha256(data).hexdigest()
        mapping={"sheet":"Fixture","header_row":1,"code_column":1,"price_column":2,"grain":"PLU"}
        with patch.object(runtime.service.backend,"submit_catalog_export") as submit:
            batch = sidecar.post(PREFIX+"verifications",json={"file_id":f["file_id"],"mapping":mapping},headers=h)
            assert batch.status_code == 200, batch.text
            bid = batch.json()["id"]
            runtime.service.pool.submit(lambda:None).result(timeout=15)
            info=sidecar.get(PREFIX+"batches/"+bid).json()
            assert info["request"]["mode"] == "VERIFY"
            assert info["verification_run"]["phase"] == "BLOCKED"
            submit.assert_not_called()


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    check(Path(sys.argv[1]),Path(sys.argv[2]))
