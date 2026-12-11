from hashlib import sha256
from io import BytesIO
import json

import httpx
import openpyxl
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from p4.bape_employee import PREFIX as LOCAL, run_bape_assignment
from p4.platform import digest
from p4.bape_pilot import validate_parameters, validate_result
from p4.bape_routes import PREFIX, install_bape_routes


MAPPING = {"grain":"PLU", "sheet":"Prices", "code_column":1, "price_column":2, "header_row":1}


def workbook():
    book = openpyxl.Workbook()
    book.active.title = "Prices"
    book.active.append(["PLU", "目标价"])
    book.active.append(["ABCDEFGHIJKLM", "12.30"])
    stream = BytesIO()
    book.save(stream)
    return stream.getvalue()


def test_bape_confirmed_mapping_and_inspection():
    app = FastAPI()
    called = []

    class Scope:
        def employee(self, req, brand, application, shop, tool, action):
            called.append((shop, tool, action))

        def create(self, request, body, key):
            assert body["parameters"] == {"mapping": MAPPING}
            assert body["standard_sha256"] == sha256(content).hexdigest()
            return {"task_id":"t"}

        def original(self, req, tid, data, name):
            assert data == content

        def dispatch(self, req, tid):
            called.append(tid)

        def detail(self, req, tid):
            return {"task_id":tid}

    app.state.pilot = Scope()
    install_bape_routes(app)
    client = TestClient(app)
    content = workbook()
    kwargs = {"files":{"file":("target.xlsx", content)}, "data":{"brand_id":"brand", "application_id":"app",
              "shop_id":"shop","mapping":json.dumps(MAPPING)}, "headers":{"Idempotency-Key":"create"}}
    assert client.post(PREFIX+"/inspection", **kwargs).json()["sheets"][0]["rows"][0]["values"] == ["PLU","目标价"]
    assert client.post(PREFIX, **kwargs).status_code == 202
    assert called == [("shop","bape","execute"), ("shop","bape","file.upload"),
                      ("shop","bape","execute"), ("shop","bape","file.upload"), "t"]
    kwargs["data"]["mapping"] = json.dumps({**MAPPING, "price_column":1})
    assert client.post(PREFIX, **kwargs).status_code == 422


@pytest.mark.parametrize("extra", [{"mode":"DIRECT"},{"source_path":"untrusted"}])
def test_rejects_non_verification_options(extra):
    with pytest.raises(ValueError):
        validate_parameters({"mapping": MAPPING, **extra})


def test_bape_worker_rejects_old_local_verification_capability():
    content = workbook()
    task = {"task_id":"t", "execution_id":"e", "brand_id":"b", "application_id":"a", "shop_id":"store", "tool":"bape"}
    assignment = {**task, "payload_ref":"t", "protocol_version":"1.1-draft.1", "execution_target":"EMPLOYEE_AGENT",
        "source_application":"ops-p4-review", "message_type":"EXECUTION_ASSIGNMENT", "lease_id":"l", "fencing_token":2}
    calls = []
    def local(req):
        calls.append(req.url.path)
        assert req.url.path == LOCAL + "/status"
        return httpx.Response(200, json={"brand_code":"BAPE", "store_id":"store", "capabilities":{"catalog_export_verification":True}})
    def remote(req):
        return httpx.Response(200, json=task if req.method == "GET" else json.loads(req.content))
    with httpx.Client(base_url="https://functions", transport=httpx.MockTransport(remote)) as server, httpx.Client(base_url="http://127.0.0.1", transport=httpx.MockTransport(local)) as device:
        with pytest.raises(ValueError, match="BAPE_COLLECTOR_NOT_READY"):
            run_bape_assignment(server, device, assignment, verify_lease=lambda:None)
    assert calls == [LOCAL + "/status"]
