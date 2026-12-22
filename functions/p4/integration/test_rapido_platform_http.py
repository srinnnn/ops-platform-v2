"""Real loopback Core + Functions, synthetic employees and merchant observations only."""

from contextlib import contextmanager
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory

from openpyxl import load_workbook

from p3.rapido_file import _workbook_bytes
from p4.integration.three_brand_http import functions_server, json_result, session_client
from p4.tests.test_rapido_readonly import edit, sample
from rapido_platform import P3, P4, READER

ROOT = Path(__file__).resolve().parents[3]
LISTING = {"total": 3, "pages": 1}


@contextmanager
def real_core(tmp_path):
    """Start a private, enrolled Core with two authorized employees. Never persist sessions."""
    go = "go.exe" if os.name == "nt" else "go"
    executable = str(Path(os.environ["GOROOT"]) / "bin" / go) if os.getenv("GOROOT") else shutil.which(go)
    if not executable:
        raise RuntimeError("The existing offline Go toolchain is required")
    env = dict(os.environ, GOPROXY="off", GOSUMDB="off", GOWORK="off", GOTOOLCHAIN="local",
               RAPIDO_PROMOTION_TEST_PIPE="1")
    with TemporaryDirectory(dir=tmp_path) as directory:
        binary = Path(directory) / ("promotion.test.exe" if os.name == "nt" else "promotion.test")
        subprocess.run([executable, "test", "-tags=baseplatform", "-c", "-o", str(binary), "./internal/core"],
                       cwd=ROOT / "backend", env=env, check=True, timeout=240)
        process = subprocess.Popen([str(binary), "-test.run=^TestRapidoPlatformLoopback$", "-test.timeout=30m"],
                                   cwd=ROOT / "backend" / "internal" / "core", env=env,
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE)

        def command(name):
            process.stdin.write((name + "\n").encode())
            process.stdin.flush()
            return json.loads(process.stdout.readline())

        try:
            first = process.stdout.readline()
            if not first.startswith(b'{"core_url":'):
                raise RuntimeError("The synthetic Core did not open its private test channel")
            manifest = json.loads(first)
            manifest["control"] = command
            yield manifest
        finally:
            try:
                process.communicate(b"stop\n", timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
                raise
            if process.returncode:
                raise RuntimeError("The synthetic Core fixture exited unexpectedly")


def capture(rule="57"):
    scope, packet = sample(amount=rule == "58")
    scope["rule_id"] = rule
    edit(packet, "rule_id", value=rule)
    a, b = {"id": "19", "code": "0019"}, {"id": "7", "code": "CaseX"}
    evidence = {"filters": ["190", "220", "221"], "stats": [
        {"brand": "0", "count": 2, "sample": [a, b]},
        {"brand": "190", "count": 1, "sample": [a]},
        {"brand": "220", "count": 1, "sample": [b]},
        {"brand": "221", "count": 0, "sample": []},
    ]}
    return {"scope": scope, "packet": packet, "listing": LISTING, "evidence": evidence}


def catalog():
    return {"activities": [capture(rule)["scope"] for rule in ("57", "58", "59")], "listing": LISTING}


def post(client, path, body=None, *, rule=None, status=200):
    headers = {"X-Rapido-Activity": rule} if rule else {}
    response = client.post(path, json={} if body is None else body, headers=headers)
    assert response.headers["cache-control"] == "no-store"
    return json_result(response, (status,))


def begin(client, path, rule=None):
    ref = {"task_id": post(client, path, rule=rule, status=202)["task_id"]}
    assert post(client, READER + "status", ref, status=202)["task_id"] == ref["task_id"]
    claim = post(client, READER + "claim", ref)
    assert claim["employee_id"] == "user"
    assert claim["action"] == ("capture" if rule else "catalog")
    assert claim["scope"] == (capture(rule)["scope"] if rule else None)
    assert post(client, READER + "claim", ref, status=409)["error"]["code"] == "TASK_CONFLICT"
    return {**ref, "claim_id": claim["claim_id"]}


def finish(client, claim, result):
    body = {**claim, "result": result}
    post(client, READER + "complete", body)
    post(client, READER + "complete", body, status=409)
    status = post(client, READER + "status", {"task_id": claim["task_id"]})
    assert status["task_id"] == claim["task_id"] and status["mode"] == "PLATFORM"
    return status


def manual(reduction="0.01"):
    scope = capture("58")["scope"]
    return {"standard": {"name": scope["name"], "kind": scope["kind"],
                         "starts_at": "2025-12-30T09:00:00+08:00", "ends_at": "2025-12-31T23:59:59+08:00",
                         "scope": "SELECTED", "codes": ["0019", "SYNTHETIC"],
                         "tiers": [{"threshold": "100.01", "value": reduction}, {"threshold": "200", "value": "20"}]},
            "coverage": "RAPIDO", "exclusion": "LIST", "excluded_codes": ["CaseX"]}


def workbook(client):
    response = client.post(P3 + "template", headers={"X-Rapido-Activity": "57"}, json={})
    assert response.status_code == 200 and response.content.startswith(b"PK")
    book = load_workbook(BytesIO(response.content))
    page, goods = book.worksheets
    for cell, value in {"B6": "RAPIDO + BEANPOLE", "B8": "2025-12-30 09:00:00", "B9": "2025-12-31 23:59:59",
                        "B10": "指定货号", "B11": "无排除", "B15": 1, "C15": "8.5",
                        "B16": 3, "C16": "7.9999999999999999999"}.items():
        page[cell] = value
    goods["B5"], goods["B6"] = "0019", "CaseX"
    return _workbook_bytes(book)


def confirm(client, preview):
    assert preview["state"] == "PREVIEW" and preview["confirmed_at"] is None
    ref = {key: preview[key] for key in ("version", "standard_sha256")}
    rule = preview["rule_id"]
    record = post(client, P3 + "confirm", ref, rule=rule)["record"]
    assert record == post(client, P3 + "confirm", ref, rule=rule)["record"]
    assert record["state"] == "CONFIRMED" and record["confirmed_by"] == "user"
    return record


def seed_promotions(employee):
    """Prepare persisted standards and reports for a separate local UI walkthrough."""
    for base in (P3, P4):
        result = finish(employee, begin(employee, base + "activities"), catalog())
        assert [row["rule_id"] for row in result["activities"]] == ["57", "58", "59"]
    xlsx = workbook(employee)
    headers = {"X-Rapido-Activity": "59", "Content-Type": "application/octet-stream"}
    # Same name and type, different rule. The original workbook must not attach here.
    assert employee.post(P3 + "preview", headers=headers, content=xlsx).status_code == 422
    headers["X-Rapido-Activity"] = "57"
    draft = json_result(employee.post(P3 + "preview", headers=headers, content=xlsx))["record"]
    assert post(employee, P3 + "current", rule="57")["record"] is None
    quantity = confirm(employee, draft)
    repeated = json_result(employee.post(P3 + "preview", headers=headers, content=xlsx))["record"]
    assert confirm(employee, repeated) == quantity
    assert post(employee, P3 + "current", rule="59")["record"] is None
    amount = confirm(employee, post(employee, P3 + "manual", manual(), rule="58")["record"])
    reports = {}
    for rule in ("57", "58", "59"):
        observed = capture(rule)
        if rule == "58":
            observed["scope"]["ends_at"] = "2025-12-31 23:59:58"
            edit(observed["packet"], "end_time", value=observed["scope"]["ends_at"])
            edit(observed["packet"], "is_allow_coupon", checked=False)
        reports[rule] = finish(employee, begin(employee, P4 + "promotion-observation", rule), observed)
        assert reports[rule]["outcome"] == "UNKNOWN"
    assert reports["59"]["comparison"] is None
    q, a = reports["57"]["comparison"], reports["58"]["comparison"]
    assert q["record"] == quantity and a["record"] == amount
    assert not q["differences"] and q["issues"] and reports["57"]["brand_evidence"]["verified"]
    assert {"结束时间", "使用优惠券", "参加品牌"} <= {row["field"] for row in a["differences"]}
    assert a["missing_codes"] == ["SYNTHETIC"] and a["extra_codes"] == a["excluded_selected"] == ["CaseX"]
    return {"quantity": quantity, "amount": amount, "reports": reports,
            "workbook_sha256": sha256(xlsx).hexdigest()}


def test_rapido_platform_http(tmp_path):
    with real_core(tmp_path) as manifest, functions_server(manifest) as (origin, transport), \
            session_client(origin, manifest["sessions"]["user"]) as employee, \
            session_client(origin, manifest["sessions"]["peer"]) as peer:
        with session_client(manifest["core_url"], manifest["sessions"]["user"]) as core:
            apps = json_result(core.get("/api/core/v1/applications", params={"brand_id": manifest["pilots"][0]["brand_id"]}))
            enrolled = sorted(a["application_id"] for a in apps["items"] if a.get("promotion_platform") is True)
            assert enrolled == ["p3-rapido-promotion", "p4-rapido-review"]
        employee.headers["X-Rapido-Employee"] = "user"
        peer.headers["X-Rapido-Employee"] = "peer"
        assert peer.post(P3 + "activities", headers={"X-Rapido-Employee": "user"}, json={}).status_code == 403
        proof = seed_promotions(employee)
        stale = begin(employee, P4 + "promotion-observation", "58")
        active = {"task_id": stale["task_id"]}
        assert post(peer, P3 + "current", rule="58")["record"] is None
        assert post(peer, P3 + "history", rule="58")["records"] == []
        assert post(peer, P4 + "promotion-history", rule="58")["reports"] == []
        assert post(peer, P4 + "activities", {"stored": True})["activities"] == []
        for action in ("status", "claim"):
            post(peer, READER + action, active, status=404)
        post(peer, READER + "complete", {**stale, "result": capture("58")}, status=404)
        assert employee.post(P4 + "activities", headers={"X-CSRF-Token": "wrong"}, json={}).status_code == 403

        # A second Functions instance shares only the actual Core, never in-process state.
        with functions_server(manifest) as (second, transport2), \
                session_client(second, manifest["sessions"]["user"]) as reopened:
            reopened.headers["X-Rapido-Employee"] = "user"
            draft = post(reopened, P3 + "manual", manual("0.02"), rule="58")["record"]
            newer = confirm(employee, draft)
            assert newer["version"] == 2
            for action, body in (("complete", {**stale, "result": capture("58")}), ("status", active)):
                result = post(reopened, READER + action, body, status=409)
                assert result["error"]["code"] == "REVISION_CONFLICT"
            assert post(reopened, P3 + "history", rule="58")["records"] == [newer, proof["amount"]]
            assert post(reopened, P3 + "current", {"version": 1}, rule="58")["record"] == proof["amount"]
            assert post(reopened, P3 + "current", rule="58")["record"] == newer
            old = proof["reports"]["58"]
            assert post(reopened, P4 + "promotion-history", rule="58")["reports"] == [old]
            assert post(reopened, READER + "status", {"task_id": old["task_id"]}) == old
            rows = post(reopened, P4 + "activities", {"stored": True})["activities"]
            assert [row["coverage"] for row in rows] == ["RAPIDO_BEANPOLE", "RAPIDO", "UNCONFIRMED"]
            current = finish(reopened, begin(employee, P4 + "promotion-observation", "58"), capture("58"))
            assert current["comparison"]["record"] == newer
            assert "第1档优惠" in {row["field"] for row in current["comparison"]["differences"]}
            assert post(employee, P4 + "promotion-history", rule="58")["reports"] == [current, old]
            proof.update(latest_report=current, latest_standard=newer)
            interrupted = begin(reopened, P4 + "promotion-observation", "58")
            post(employee, READER + "fail", {**interrupted, "reason": "LOGIN"})
            failure = post(employee, READER + "status", {"task_id": interrupted["task_id"]}, status=422)
            assert failure["error"]["code"] == "LOGIN"
            changed = catalog()
            changed["activities"][0]["name"] = "合成促销改名"
            for service in (P3, P4):
                refreshed = finish(reopened, begin(reopened, service + "activities"), changed)
                stored = post(employee, service + "activities", {"stored": True})["activities"]
                assert refreshed["activities"] == stored
                assert stored[0]["history_only"] and stored[0]["name"] == proof["quantity"]["name"]
                assert all("history_only" not in row for row in stored[1:])
            assert post(employee, P3 + "current", rule="57")["record"] == proof["quantity"]
            assert post(employee, P4 + "promotion-history", rule="57")["reports"] == [proof["reports"]["57"]]
            post(employee, P4 + "promotion-observation", rule="57", status=409)
            post(employee, P3 + "manual", manual(), rule="57", status=409)
            assert post(reopened, P3 + "current", rule="58")["record"] == newer
            proof["reused_number"] = {"history_only": True, "blocked": 409, "other_rule_readable": True}
            changed["activities"] = changed["activities"][1:2]
            for service, expected in ((P3, ["57"]), (P4, ["57", "59"])):
                updated = finish(reopened, begin(reopened, service + "activities"), changed)
                assert [a["rule_id"] for a in updated["activities"] if a.get("history_only")] == expected
                assert updated["activities"][0]["rule_id"] == "58"
                assert post(employee, service + "activities", {"stored": True})["activities"] == updated["activities"]
            post(employee, P4 + "promotion-observation", rule="59", status=409)
            assert post(employee, P4 + "promotion-history", rule="59")["reports"] == [proof["reports"]["59"]]
            proof["removed"] = {"confirmed_history": ["57"], "reports": ["57", "59"], "blocked": 409}
            blocked = begin(employee, P4 + "promotion-observation", "58")
            assert manifest["control"]("revoke-p4")["revoked"]
            post(employee, READER + "complete", {**blocked, "result": capture("58")}, status=403)
            post(employee, P4 + "promotion-history", rule="58", status=403)
            assert post(employee, P3 + "current", rule="58")["record"] == newer
            proof["core_requests"] = transport.request_count + transport2.request_count

        events = manifest["control"]("audit")
        assert all(event["actor_id"] == "user" for event in events)
        confirms = [event["details"] for event in events if event["action"] == "p3.rapido.promotion.confirm"]
        assert [(row["rule_id"], row["version"]) for row in confirms] == [("57", 1), ("58", 1), ("58", 2)]
        completed = [e["details"] for e in events if e["action"] == "p4.rapido.promotion.complete"
                     and e["details"]["operation"] == "capture"]
        assert {row["task_id"] for row in completed} == {current["task_id"],
                                                         *(row["task_id"] for row in proof["reports"].values())}
        proof.update(enrolled=enrolled, audit=events, scope="SYNTHETIC_LOOPBACK_ONLY", merchant_access=False,
                     plugin_driver="HTTP_CONTRACT_ONLY", denied={"peer_task": 404, "switched_employee": 403, "csrf": 403, "stale": 409,
                                                               "revoked": 403, "merchant_login": 422})
    (tmp_path / "rapido-platform-http-evidence.json").write_text(
        json.dumps(proof, ensure_ascii=False, indent=2), encoding="utf-8")
