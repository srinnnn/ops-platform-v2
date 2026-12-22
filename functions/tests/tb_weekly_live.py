"""Loopback-only, synthetic P1 to Core test launched by TestChannelWeeklyP1Integration."""

from base64 import urlsafe_b64encode
from datetime import date, datetime, timedelta, timezone
from io import BytesIO
from pathlib import Path
import sys
from unittest.mock import patch
from urllib.parse import urlsplit
from xml.etree.ElementTree import fromstring
from zipfile import ZipFile

from fastapi import HTTPException
from fastapi.testclient import TestClient
import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from p1_platform.boundary import CORE_PREFIX, CSRF_COOKIE, SESSION_COOKIE, CoreBoundary
from p1_platform.workspace import DailyWorkspaces
from p1_tb_weekly.api import create_app
from platform_task_workspace import TaskWorkspaceClient

APP = "p1-tb-channel-weekly"
START, END = "2025-12-28", "2026-01-03"
PROJECT = "ToryBurch线上精品店"
NS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"


def source(kind, task, headers):
    rows = []
    for offset in range(7):
        row = [0] * len(headers)
        day = date.fromisoformat(START) + timedelta(days=offset)
        row[:5] = [day.isoformat(), "自然访问", "朋友圈_示例", "001", "02"]
        row[headers.index("UV")] = 10 + offset
        row[headers.index("成交金额")] = 11 if kind == "uv" else 12
        row[headers.index("下单订单数")] = 99
        row[headers.index("成交订单数")] = 2
        rows.append(row)
    return {"start": START, "end": END, "project": PROJECT, "task_id": task,
            "widget": {"uv": 35605880, "paid": 35605737}[kind], "headers": headers, "total": 7,
            "page_size": 2000, "terminal_page": 2, "pages": [{"page": 1, "rows": rows}]}


def verify_book(kind, response):
    assert f"TB-{START}-{kind.upper()}.xlsx" in response.headers["content-disposition"]
    with ZipFile(BytesIO(response.content)) as book:
        assert book.testzip() is None
        pivot = fromstring(book.read("xl/pivotTables/pivotTable1.xml"))
        assert [f.get("subtotal") for f in pivot.find(NS + "dataFields")] == ["sum"] * 3
        sheet = fromstring(book.read("xl/worksheets/sheet1.xml"))
        assert len(sheet.find(NS + "sheetData")) == 8
        rows = fromstring(book.read("xl/worksheets/sheet2.xml")).find(NS + "sheetData")
        assert rows[1][0].find(".//" + NS + "t").text == ("自然访问" if kind == "uv" else "朋友圈广告")
        assert rows[-1][0].find(".//" + NS + "t").text == "总计"
        assert [int(cell.find(NS + "v").text) for cell in rows[-1][1:]] == [
            77 if kind == "uv" else 84, 91, 14]


def exercise(client, core, brand, public, ws):
    root = f"/p1/{brand}/{APP}/api/weekly"

    def employee(actor):
        client.cookies.clear()
        client.cookies.set(SESSION_COOKIE, "weekly-login-" + actor)
        client.cookies.set(CSRF_COOKIE, "weekly-csrf-" + actor)
        client.headers.update({"Origin": public, "X-CSRF-Token": "weekly-csrf-" + actor})

    def call(method, path="", status=200, **params):
        response = client.request(method, root + path, **params)
        assert response.status_code == status, (method, path, response.status_code, response.text[:350])
        if response.headers.get("content-type") == "application/octet-stream":
            return response
        return response.json()

    call("GET", status=401)
    employee("admin")
    call("GET", status=403)
    employee("user")
    with httpx.Client(base_url=core + CORE_PREFIX + "/", cookies={SESSION_COOKIE: "weekly-login-user"},
                      trust_env=False, follow_redirects=False) as session:
        entry = session.get("me/workbench-task-entry", params={"brand_id": brand, "application_id": APP})
        assert entry.raise_for_status().json()["entry"] == "TB_CHANNEL_WEEKLY"
        catalog = session.get(f"brands/{brand}/channel-weekly-dictionary").raise_for_status().json()
    assert {key: len(value) for key, value in catalog["fields"].items()} == {"uv": 24, "paid": 25}
    headers = {"Idempotency-Key": "fixture-weekly-1"}
    call("POST", json={"start": START}, headers={**headers, "X-CSRF-Token": "invalid"}, status=403)
    call("POST", json={"start": START, "second": START}, headers=headers, status=422)
    created = call("POST", json={"start": START}, headers=headers)
    assert (created["start"], created["end"], created["project"], created["state"]) == (
        START, END, PROJECT, "COLLECTING")
    task = created["task_id"]
    path = "/" + task
    assert call("POST", json={"start": START}, headers=headers)["task_id"] == task
    call("POST", json={"start": "2025-12-21"}, headers=headers, status=409)
    assert call("GET", params={"key": headers["Idempotency-Key"]})["items"] == [created]
    check = path + "/collect/uv"
    employee("admin")
    call("GET", check, status=403)
    employee("peer")
    call("GET", check, status=404)
    employee("user")
    call("GET", check, headers={"X-P1-Brand-Id": "other", "X-P1-Application-Id": APP}, status=404)
    call("GET", path + "/collect/other", status=422)
    for kind in ("uv", "paid"):
        data = source(kind, task, catalog["fields"][kind])
        slot = path + "/sources/" + kind
        check = path + "/collect/" + kind
        assert call("GET", check) == {"task_id": task, "brand_id": brand, "employee_id": "user",
                                      "slot": kind, "start": START, "end": END}
        call("POST", slot, json={**data, "project": "其他店铺"}, status=422)
        call("POST", slot, json={**data, "pages": data["pages"][1:]}, status=422)
        if kind == "uv":
            # Lose the workspace write after Core accepts the immutable file.
            with patch.object(ws, "record_file", side_effect=HTTPException(503, "interrupted")):
                call("POST", slot, json=data, status=503)
            assert call("GET", path)["counts"] == {}
            call("GET", check, status=409)
            assert call("GET", path)["counts"] == {"uv": 7}
            changed = source(kind, task, catalog["fields"][kind])
            changed["pages"][0]["rows"][0][changed["headers"].index("UV")] += 1
            call("POST", slot, json=changed, status=409)
        received = call("POST", slot, json=data)
        assert received["counts"][kind] == 7
        call("GET", check, status=409)
        if kind == "uv":
            assert received["state"] == "COLLECTING"
            call("POST", path + "/finish", json={}, status=409)
            call("POST", path + "/files/uv/access", json={}, status=409)
        else:
            assert received["state"] == "READY"
    complete = call("POST", path + "/finish", json={})
    assert complete["state"] == "COMPLETED" and complete["counts"] == {"uv": 7, "paid": 7}
    assert call("POST", path + "/finish", json={}) == complete
    for kind in ("uv", "paid"):
        result = path + "/files/" + kind
        grant = call("POST", result + "/access", json={})
        employee("peer")
        call("GET", result, params=grant, status=404)
        employee("user")
        verify_book(kind, call("GET", result, params=grant))

    rules = [{"prefix": "朋友圈", "channel": "合成渠道"}]
    proposal = {"task_id": task, "version": 1, "rules": rules}
    preview = call("POST", "/rules/preview", json=proposal)
    assert preview["groups"][0] == {"channel": "合成渠道", "amount": "84", "uv": 91, "orders": 14}
    assert [row["version"] for row in call("GET", "/rules")["versions"]] == [1]
    publish = {**proposal, "preview_id": preview["preview_id"]}
    call("POST", "/rules/publish", json={**publish, "preview_id": "wrong"}, status=409)
    versions = call("POST", "/rules/publish", json=publish)
    assert [row["version"] for row in versions["versions"]] == [2, 1]
    assert versions["versions"][0]["rules"] == rules
    assert call("POST", "/rules/publish", json=publish) == versions
    assert call("GET", "/rules") == versions
    call("POST", "/rules/preview", json=proposal, status=409)
    assert call("GET", path) == complete and complete["rule_version"] == 1
    assert call("GET")["items"] == [complete]
    employee("peer")
    assert call("GET")["items"] == []
    call("GET", path, status=404)
    call("POST", "/rules/publish", json=publish, status=403)
    call("GET", headers={"X-P1-Brand-Id": "other", "X-P1-Application-Id": APP}, status=404)


def main(core, public, brand, state):
    if not __debug__:
        raise RuntimeError("Run integration tests with Python assertions enabled")
    parsed = urlsplit(core)
    if parsed.scheme != "http" or parsed.hostname != "127.0.0.1" or not parsed.port:
        raise ValueError("Only the local httptest server is supported")
    # Matches weeklyTestKey(3) in the in-memory Go fixture.
    synthetic = urlsafe_b64encode(bytes([3]) * 32).decode().rstrip("=")
    with httpx.Client(base_url=core + CORE_PREFIX + "/", trust_env=False, follow_redirects=False) as http:
        ws = DailyWorkspaces(TaskWorkspaceClient(http, "P1", APP, brand, lambda: synthetic))
        boundary = CoreBoundary(core, public, brand, APP, Path(state), workspace=ws)
        boundary.state_dir.mkdir(parents=True)
        with TestClient(create_app(boundary), base_url=public, follow_redirects=False) as client:
            exercise(client, core, brand, public, ws)
        http.cookies.set(SESSION_COOKIE, "weekly-login-admin")
        today = datetime.now(timezone(timedelta(hours=8))).date().isoformat()
        timing = http.get("admin/execution-timing", params={
            "brand_id": brand, "module_id": "P1", "to": today,
        }).raise_for_status().json()
        assert timing["timing_state"] == "AVAILABLE"
        assert timing["execution_count"] == timing["delivery_count"] == 1
        assert timing["execution_avg_ms"] >= 0 and timing["delivery_avg_ms"] >= 0
    print("Core/P1: one closed week, two archives, two checked pivot downloads, immutable rules and ownership")


if __name__ == "__main__":
    main(*sys.argv[1:])
