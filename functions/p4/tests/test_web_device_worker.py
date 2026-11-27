import json

import httpx
import pytest

from p4.web_authority import APP, BRAND
from p4 import web_device_worker as worker


def test_device_process_resumes_lost_core_response_without_second_run(tmp_path, monkeypatch):
    assignment = {"brand_id": BRAND, "application_id": APP, "task_id": "t1", "execution_id": "e1",
                  "source_application": "ops-p4-review", "message_type": "EXECUTION_ASSIGNMENT",
                  "lease_id": "l1", "fencing_token": 7}
    invoked, events = [], []
    claimed = 0
    closure_attempts = 0

    def core(request):
        nonlocal claimed, closure_attempts
        body = json.loads(request.content or "{}")
        url = request.url.path
        if url.endswith("/resources/device"):
            return httpx.Response(200, json={"revision": 1})
        if url.endswith("/heartbeats"):
            assert body["resource_generation"] == 3
            return httpx.Response(200, json={"revision": 2})
        if url.endswith("/claims"):
            claimed += 1
            return httpx.Response(200,json={"assignment":assignment})
        if url.endswith("/lease-checks"):
            return httpx.Response(200,json={**body,"execution_id":"e1","execution_revision":3})
        if url.endswith("/lease-renewals"):
            assert body["lease_id"] == "l1" and body["fencing_token"] == 7
            return httpx.Response(200,json={"revision":4})
        if url.endswith("/events"):
            events.append(body["status"])
            return httpx.Response(200,json={"execution_revision":10+body["event_revision"]})
        assert url.endswith("/closure-evidence") and body["expected_revision"] == 14
        closure_attempts += 1
        if closure_attempts == 1:
            raise httpx.ReadTimeout("isolated lost acknowledgement")
        return httpx.Response(200,json={"execution_id":"e1","closure_state":"RECEIVED"})

    def deliver(remote, local, a, *, verify_lease):
        verify_lease()
        invoked.append(a)
        return {"result_id":"run1","result_sha256":"a"*64}

    monkeypatch.setattr(worker,"run_web_assignment",deliver)
    with (httpx.Client(transport=httpx.MockTransport(core),base_url="https://core.example") as client,
          httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(200,json={"ready":True})),
                       base_url="http://127.0.0.1:19112") as local):
        journal = tmp_path / "device.json"
        def new_process():
            return worker.Worker(client,None,local,"device",3,journal)
        with pytest.raises(httpx.ReadTimeout):
            new_process().step()
        assert journal.exists()
        new_process().step()
        assert not journal.exists()
    assert claimed == 1 and invoked == [assignment] and closure_attempts == 2
    assert events == ["RUNNING","UPLOAD_PENDING","VALIDATING","EXECUTION_COMPLETED"]
