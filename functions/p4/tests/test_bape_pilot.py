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
    assert called == [("shop","bape","execute"), ("shop","bape","execute"), "t"]
    kwargs["data"]["mapping"] = json.dumps({**MAPPING, "price_column":1})
    assert client.post(PREFIX, **kwargs).status_code == 422


@pytest.mark.parametrize("extra", [{"mode":"DIRECT"},{"source_path":"untrusted"}])
def test_rejects_non_verification_options(extra):
    with pytest.raises(ValueError):
        validate_parameters({"mapping": MAPPING, **extra})


def test_bape_worker_v24_verification_and_result_handoff():
    content, output = workbook(), b"source_row,state\r\n2,MISMATCH\r\n"
    source = sha256(content).hexdigest()
    task = {"task_id":"t", "execution_id":"e", "brand_id":"b", "application_id":"a", "shop_id":"store",
            "standard_sha256":source, "tool":"bape", "parameters":{"mapping":MAPPING}}
    assignment = {**task, "payload_ref":"t", "protocol_version":"1.1-draft.1", "execution_target":"EMPLOYEE_AGENT",
                  "source_application":"ops-p4-review","message_type":"EXECUTION_ASSIGNMENT","lease_id":"l","fencing_token":2}
    receipt = {"result_id":"run", "task_id":"t", "execution_id":"e"}
    calls = []

    def v24(req):
        path = req.url.path.removeprefix(LOCAL)
        calls.append((req.method,path))
        if req.method == "POST":
            assert req.headers["Idempotency-Key"] == "t"
        if path == "/status":
            reply = {"brand_code":"BAPE", "store_id":"store", "capabilities":{"catalog_export_verification":True}}
        elif path == "/files":
            reply = {"brand_code":"BAPE", "file_id":"f", "sha256":source, "size":len(content)}
        elif path == "/verifications":
            assert json.loads(req.content) == {"mapping":MAPPING,"file_id":"f","exclusions":{}}
            reply = {"verification_run":{"phase":"COMPLETE","id":"run","source_kind":"BACKEND_CATALOG_EXPORT"},"id":"batch","brand_code":"BAPE",
                     "store_id":"store","source_hash":source,"request":{"mode":"VERIFY","file_id":"f","mapping":MAPPING}}
        elif path.endswith("/summary"):
            reply = {"brand_code":"BAPE","source_hash":source,"run_id":"run","batch_id":"batch","result":"DIFFERENCES",
                     "matched_skus":0,"different_skus":1,"compared_skus":1,"issues":0,"input_rows":1}
        elif path.endswith("/details"):
            return httpx.Response(200,content=output)
        else:
            pytest.fail(path)
        return httpx.Response(200,json=reply)

    def platform(req):
        assert req.headers["X-P4-Fencing-Token"] == "2"
        if req.url.path.endswith("/input"):
            reply = task
        elif req.url.path.endswith("/input/content"):
            return httpx.Response(200,content=content)
        elif req.url.path.endswith("/results"):
            assert validate_result(task,json.loads(req.content)["details"])["outcome"] == "FAIL"
            receipt["result_sha256"] = digest(json.loads(req.content)["details"])
            reply = receipt
        elif req.url.path.endswith("/archive/output"):
            assert req.content == output
            reply = {"output":{"state":"VERIFIED","files":[{"sha256":sha256(output).hexdigest(),"file_id":"out"}]}}
        else:
            pytest.fail(req.url.path)
        return httpx.Response(200,json=reply)

    with (httpx.Client(base_url="https://p4.example",transport=httpx.MockTransport(platform)) as remote,
          httpx.Client(base_url="http://127.0.0.1:8011",transport=httpx.MockTransport(v24)) as local):
        assert run_bape_assignment(remote,local,assignment,verify_lease=lambda:None) == receipt
    assert calls == [("GET","/status"),("POST","/files"),("POST","/verifications"),
                     ("GET","/verifications/run/reports/summary"),("GET","/verifications/run/reports/details")]
