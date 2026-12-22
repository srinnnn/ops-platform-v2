"""Public RAPIDO platform contract against a synthetic, in-memory service transport."""

from copy import deepcopy
from io import BytesIO
import json
from unittest.mock import Mock

import httpx
import pytest
from fastapi.testclient import TestClient
from openpyxl import load_workbook

from p3.api import RAPIDO_APP, RAPIDO_BRAND
from p3.rapido_file import _workbook_bytes
from p3.rapido_platform import SHOP
from p3.rapido_preview import REQUEST_FIELDS
from p4.pilot import create_pilot_app
from p4.pilot_authority import PilotAuthority
from p4.tests.test_rapido_readonly import sample, standard
from p4.web_authority import CSRF, SESSION
from platform_task_workspace import TaskWorkspaceClient
from rapido_platform import P3, P4, READER, REVIEW, WORKSPACE

ORIGIN = "https://functions.synthetic.invalid"
CORE = "https://core.synthetic.invalid"
TASK, CLAIM = "a" * 32, "b" * 32
SCOPE = sample()[0]
PILOT = {"brand_id": RAPIDO_BRAND, "brand": "RAPIDO", "shop_id": SHOP, "application_id": REVIEW, "tool": "rapido"}
RULE = {"X-Rapido-Activity": "57"}
LIST = {"total": 3, "pages": 1}


def manual(**changes):
    fields = standard(**changes)
    return {"standard": {key: fields[key] for key in REQUEST_FIELDS}, "coverage": "RAPIDO",
            "exclusion": "LIST", "excluded_codes": ["NOT-INCLUDED"]}


class Surface:
    def __init__(self):
        self.actions = {"P3": {"view", "execute"}, "P4": {"view", "execute"}}
        self.work = Mock()
        self.service = httpx.MockTransport(self.request)

    def request(self, request):
        path = request.url.path.removeprefix("/api/core/v1/")
        if path.startswith(WORKSPACE):
            assert request.method == "POST" and "cookie" not in request.headers
            assert request.headers["authorization"] == "Bearer synthetic-workspace"
            body = json.loads(request.content)
            assert body.pop("employee_id") == "user"
            result = self.work(path.removeprefix(WORKSPACE), body)
        else:
            assert "authorization" not in request.headers and request.method == "GET"
            assert SESSION in request.headers["cookie"]
            result = {"employee_id": "user"}
            if path != "me":
                assert path == "me/permissions"
                module = request.url.params["module_id"]
                app = {"P3": RAPIDO_APP, "P4": REVIEW}[module]
                assert request.url.params["application_id"] == app and request.url.params["brand_id"] == RAPIDO_BRAND
                result.update(brand_id=RAPIDO_BRAND, permissions=[
                    {"module_id": module, "application_id": app, "action": action}
                    for action in self.actions[module]])
        return httpx.Response(200, json=result)

    def client(self, enrolled=True, pilot=PILOT):
        auth = PilotAuthority(ORIGIN, CORE, None, transport=self.service)
        http = httpx.Client(transport=self.service, base_url=CORE + "/api/core/v1/")
        store = TaskWorkspaceClient(http, "P4", REVIEW, RAPIDO_BRAND, lambda: "synthetic-workspace")
        app = create_pilot_app(None, auth, [pilot], service=Mock(), workspace_clients={(RAPIDO_BRAND, REVIEW): store},
                               enrolled_review_profile=enrolled)
        client = TestClient(app, base_url=ORIGIN)
        client.cookies.update({SESSION: "synthetic-session", CSRF: "synthetic-csrf"})
        client.headers.update({"X-Rapido-Employee": "user", "Origin": ORIGIN, "X-CSRF-Token": "synthetic-csrf"})
        return client


def test_no_route_outside_exact_enrollment():
    for client in (Surface().client(enrolled=False), Surface().client(pilot=dict(PILOT, shop_id="another"))):
        for path in (P3 + "activities", P4 + "activities", READER + "status"):
            assert client.post(path, json={}).status_code == 404


def test_session_csrf_and_independent_action_checks():
    surface = Surface()
    client = surface.client()
    for invalid in ({"X-Rapido-Employee": "other"}, {"Origin": "https://other.invalid"}, {"X-CSRF-Token": "another"}):
        assert client.post(P3 + "activities", json={}, headers=invalid).status_code == 403
    surface.actions["P3"] = set()
    assert client.post(P3 + "current", headers=RULE, json={}).status_code == 403
    surface.actions["P3"] = {"view"}
    assert client.post(P3 + "activities", json={}).status_code == 403
    assert client.post(P3 + "manual", headers=RULE, json=manual()).status_code == 403
    surface.actions["P4"] = {"view"}
    assert client.post(P4 + "promotion-observation", headers=RULE, json={}).status_code == 403
    client.cookies.clear()
    assert client.post(P4 + "activities", json={}).status_code == 401
    surface.work.assert_not_called()


@pytest.mark.parametrize("body", [
    b'{"stored":false}', b'{"employee_id":"sensitive"}', b'{"stored":1}', b'{"stored":true,"stored":true}',
    b'{"stored":NaN}', br'{"stored":"\ud800"}', b'{"stored":1e999}',
])
def test_rejected_json_does_not_reach_storage_or_echo_input(body):
    surface = Surface()
    client = surface.client()
    response = client.post(P3 + "activities", content=body, headers={"Content-Type": "application/json"})
    assert response.status_code == 422 and "sensitive" not in response.text
    surface.work.assert_not_called()


def test_independent_preview_confirm_and_reopen():
    surface = Surface()
    client = surface.client()
    opened = {"scope": SCOPE, "current": None, "ticket": "ticket"}
    surface.work.side_effect = [opened, {"version": 1}]
    draft = client.post(P3 + "manual", headers=RULE, json=manual()).json()["record"]
    assert draft["state"] == "PREVIEW" and draft["confirmed_at"] is None
    op, body = surface.work.call_args.args
    assert op == "preview" and body["ticket"] == opened["ticket"]
    ref = {key: draft[key] for key in ("version", "standard_sha256")}
    row = {**ref, "record": draft, "confirmed_at": "2026-12-20T10:00:00Z", "confirmed_by": "user"}
    snapshot = {**row, "payload": body["payload"]}
    surface.work.side_effect = [{"current": snapshot}, {"current": snapshot}, {"items": [row]}]
    record = client.post(P3 + "confirm", headers=RULE, json=ref).json()["record"]
    assert record["confirmed_by"] == "user" and record["state"] == "CONFIRMED"
    assert "codes" not in record and "excluded_codes" not in record
    assert surface.client().post(P3 + "current", headers=RULE, json={"version": 1}).json()["record"] == record
    assert client.post(P3 + "history", headers=RULE, json={}).json()["records"] == [record]
    surface.work.side_effect = [{"current": {**snapshot, "confirmed_by": "other"}}]
    assert client.post(P3 + "current", headers=RULE, json={}).status_code == 422


@pytest.mark.parametrize("amount", [False, True])
def test_platform_xlsx_real_template_round_trip_and_wrong_scope(amount):
    surface = Surface()
    client = surface.client()
    scope, _ = sample(amount=amount)
    opened = {"scope": scope, "current": None, "ticket": "ticket"}
    surface.work.side_effect = [opened, opened, {"version": 1}, opened]
    template = client.post(P3 + "template", headers=RULE, json={})
    assert template.status_code == 200 and template.content.startswith(b"PK")
    book = load_workbook(BytesIO(template.content))
    page, goods = book.worksheets
    for key, value in {"B6": "RAPIDO", "B8": scope["starts_at"], "B9": scope["ends_at"],
                       "B10": "指定货号", "B11": "无排除", "B15": 10, "C15": 8}.items():
        page[key] = value
    goods["B5"] = "0019"
    headers = {**RULE, "Content-Type": "application/octet-stream"}
    result = client.post(P3 + "preview", headers=headers, content=_workbook_bytes(book)).json()["record"]
    assert result["kind"] == scope["kind"] and result["code_count"] == 1 and result["version"] == 1
    page["B5"] = "another"
    invalid = client.post(P3 + "preview", headers=headers, content=_workbook_bytes(book))
    assert invalid.status_code == 422 and "another" not in invalid.text


@pytest.mark.parametrize("changes", [
    {"exclusion": "UNKNOWN"}, {"excluded_codes": ["CaseX"]}, {"excluded_codes": ["01", "01"]},
    {"coverage": "UNCONFIRMED"}, {"standard": manual(scope="ALL")["standard"]},
    {"standard": manual(kind="AMOUNT_OFF")["standard"]}, {"standard": manual(name="another")["standard"]},
])
def test_invalid_manual_never_saves(changes):
    surface = Surface()
    surface.work.return_value = {"scope": SCOPE, "current": None, "ticket": "ticket"}
    response = surface.client().post(P3 + "manual", headers=RULE, json={**manual(), **changes})
    assert response.status_code == 422
    surface.work.assert_called_once_with("open", {"rule_id": "57"})


def test_catalog_status_uses_original_authorization_and_frozen_identity():
    surface = Surface()
    client = surface.client()
    task = {"task_id": TASK, "module": "P3", "action": "catalog", "scope": None, "state": "WAITING"}
    ref = {"task_id": TASK}
    catalog = {"result": {"activities": [SCOPE], "listing": LIST}, "records": {}}
    surface.work.side_effect = [task, {"task": task}, {"task": task},
                                {"task": {**task, "state": "CLAIMED", "claim_id": CLAIM}},
                                {"task": {**task, "state": "COMPLETE"}, "catalog": catalog}, catalog]
    assert client.post(P3 + "activities", json={}).status_code == 202
    assert client.post(READER + "status", json=ref).status_code == 202
    assert client.post(READER + "claim", json=ref).json() == {
        "task_id": TASK, "claim_id": CLAIM, "employee_id": "user", "scope": None, "action": "catalog", "mode": "PLATFORM"}
    result = client.post(READER + "status", json=ref).json()
    assert result["activities"] == [{**SCOPE, "coverage": "UNCONFIRMED"}] and result["task_id"] == TASK
    assert client.post(P3 + "activities", json={"stored": True}).json()["activities"] == result["activities"]
    surface.actions["P3"].clear()
    surface.work.side_effect = [{"task": task}]
    assert client.post(READER + "claim", json=ref).status_code == 403


@pytest.mark.parametrize("size", [10 * 1024**2 + 1, 16 * 1024**2])
def test_reader_complete_accepts_valid_catalog_through_16_mib(size):
    surface = Surface()
    ref = {"task_id": TASK, "claim_id": CLAIM}
    task = {**ref, "module": "P3", "action": "catalog", "state": "CLAIMED"}
    surface.work.side_effect = [{"task": task}, {}]
    result = {"activities": [SCOPE], "listing": LIST}
    body = json.dumps({**ref, "result": result}).encode().ljust(size)
    response = surface.client().post(READER + "complete", content=body, headers={"Content-Type": "application/json"})
    assert response.status_code == 200
    surface.work.assert_called_with("complete", {**ref, "payload": result})


@pytest.mark.parametrize("path,mib", [
    (READER + "complete", 16), (READER + "status", 2),
    (P4 + "tasks", 10), ("/api/p4/v1/columbia/tasks", 10),
    (READER + "complete/extra", 10),
])
def test_reader_upload_exception_is_limited_to_exact_complete_path(path, mib):
    surface = Surface()
    body = b"{}".ljust(mib * 1024**2 + 1)
    response = surface.client().post(path, content=body, headers={"Content-Type": "application/json"})
    assert response.status_code == 413
    surface.work.assert_not_called()


def test_large_reader_completion_still_rejects_duplicate_json_fields():
    surface = Surface()
    body = b'{"task_id":"first","task_id":"second"}'.ljust(10 * 1024**2 + 1)
    response = surface.client().post(READER + "complete", content=body, headers={"Content-Type": "application/json"})
    assert response.status_code == 422 and response.json()["detail"] == "INVALID_REVIEW_JSON"
    surface.work.assert_not_called()


def test_capture_without_a_confirmed_standard_retains_only_validated_observations():
    surface = Surface()
    client = surface.client()
    scope, packet = sample()
    task = {"task_id": TASK, "module": "P4", "action": "capture", "scope": scope, "version": 0,
            "claim_id": CLAIM, "rule_id": "57", "state": "CLAIMED"}
    ref = {"task_id": TASK, "claim_id": CLAIM}
    result = {"scope": scope, "packet": packet, "listing": LIST, "evidence": None}
    view = {"task": task, "standard": None}
    surface.work.side_effect = [view, view, {}]
    ignored = client.post(READER + "complete", json={**ref, "claim_id": TASK, "result": result})
    assert ignored.status_code == 409
    assert client.post(READER + "complete", json={**ref, "result": result}).status_code == 200
    op, saved = surface.work.call_args.args
    report = saved["payload"]
    assert op == "complete" and report["outcome"] == "UNKNOWN" and report["comparison"] is None
    assert not ({"packet", "evidence", "claim_id", "standard"} & report.keys())
    surface.work.side_effect = [{"task": {**task, "state": "COMPLETE"}, "result": report}]
    status = client.post(READER + "status", json={"task_id": TASK})
    assert status.json() == report and status.content.count(b'"mode"') == 1
    bad = deepcopy(result)
    bad["packet"]["before"]["subject"] = "sensitive"
    surface.work.side_effect = [view, {}]
    refused = client.post(READER + "complete", json={**ref, "result": bad})
    assert refused.status_code == 422 and "sensitive" not in refused.text
    surface.work.assert_called_with("fail", {**ref, "reason": "MISMATCH"})
