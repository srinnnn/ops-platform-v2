"""Synthetic employee, real Core/P4 and the actual coupon plugin state machine."""
from base64 import urlsafe_b64encode
from datetime import datetime, timezone
from hashlib import sha256
import json
from pathlib import Path
import secrets
import shutil
import subprocess
from uuid import uuid4

import httpx

from p4.core_files import ServiceFileArchive
from p4.integration import test_three_brand_http, three_brand_http as fixture
from p4.integration.test_rapido_business_http import download, materials
from p4.integration.three_brand_http import json_result, PREFIX
from p4.stop_proof import StopProofVerifier, TrustedSigner


def register(core, url):
    manifest = Path(__file__).resolve().parents[3] / "frontend/anf-extension/extension/manifest.json"
    version = json.loads(manifest.read_bytes())["version"]
    verifier = urlsafe_b64encode(secrets.token_bytes(32)).decode().rstrip("=")
    challenge = urlsafe_b64encode(sha256(verifier.encode()).digest()).decode().rstrip("=")
    approval = json_result(core.post("/api/core/v1/me/device-bindings/approvals",
        headers={"Idempotency-Key": str(uuid4())}, json=dict(client="chrome", expected_employee_id="user",
        code_challenge=challenge, device_name="Synthetic browser")))
    with httpx.Client(base_url=url, trust_env=False) as device:
        binding = json_result(device.post("/api/core/v1/device-bindings/redeem", json=dict(
            code_verifier=verifier, client="chrome", scheduled_reviews=True, binding_id=approval["binding_id"], runtime_version=version)))
        device.headers["Authorization"] = "Bearer " + binding["device_bearer"]
        path = "/api/core/v1/automation/resources/" + binding["resource_id"]
        row = json_result(device.get(path))
        assert row["runtime_version"] == version
        json_result(device.post(path + "/heartbeats", json=dict(resource_generation=1, expected_revision=row["revision"],
            runtime_version=version, event_id=uuid4().hex, observed_at=datetime.now(timezone.utc).isoformat())))
    return binding


def test_employee_chrome_coupon_to_reviewed_archive(tmp_path, monkeypatch):
    monkeypatch.setenv("P4_HTTP_FIXTURE_SCOPE", "rapido-coupon")
    monkeypatch.delenv("P4_THREE_BRAND_CORE_MANIFEST", raising=False)
    monkeypatch.setattr(test_three_brand_http, "GO", Path(shutil.which("go")))
    factory = fixture.create_pilot_app

    def configured_app(root, authority, pilots, **kwargs):
        pilot, = pilots
        pilot.update(merchant_subject="Synthetic merchant", external_shop=dict(
            code="SYNTHETIC", native_id="1", name="Synthetic shop"))
        scope = (pilot["brand_id"], pilot["application_id"], pilot["shop_id"])
        verifier = StopProofVerifier({"synthetic": TrustedSigner(scope, bytes(range(32)))})
        return factory(root, authority, pilots, stop_proof_verifier=verifier, **kwargs)

    monkeypatch.setattr(fixture, "create_pilot_app", configured_app)
    with test_three_brand_http.real_core(tmp_path) as manifest, fixture.functions_server(manifest) as (origin, _), \
            fixture.session_client(manifest["core_url"], manifest["sessions"]["user"]) as core, \
            fixture.session_client(manifest["core_url"], manifest["sessions"]["admin"]) as admin, \
            fixture.session_client(origin, manifest["sessions"]["user"]) as employee:
        pilot, = manifest["pilots"]
        scope = {k: pilot[k] for k in ("brand_id", "application_id")}
        binding = register(core, manifest["core_url"])
        standard, raw, _ = materials("coupon")
        task = json_result(employee.post(PREFIX + "/rapido/tasks", headers={"Idempotency-Key": uuid4().hex},
            json={**scope, "shop_id": pilot["shop_id"], "standard": standard}), (201,))
        tid = task["task_id"]
        route, detail = PREFIX + "/rapido/tasks/" + tid, PREFIX + "/tasks/" + tid
        monitor = "/api/core/v1/admin/review-collections/" + tid
        task = json_result(employee.post(route + "/dispatch"))
        assert task["state"] == "QUEUED"
        for record in raw["records"]:
            record["pageSchema"] = [{"label": label} for label in record["fields"]]
        packet = dict(task_id=tid, standard_sha256=task["standard_sha256"], operation="coupon",
                      collection_complete=True, records=raw["records"], platform_identity=dict(
                          version=1, context_kind="MERCHANT_GLOBAL", source_url=raw["records"][-1]["url"],
                          subject_selector=".login_brand", subject_count=1, subject="Synthetic merchant",
                          coupon_ids=standard["coupon_ids"], coupon_shop_scope="UNKNOWN", coupon_brand_scope="UNKNOWN",
                          expected_shop=dict(internal_scope=pilot["shop_id"], code="SYNTHETIC", native_id="1", name="Synthetic shop")))

        def step(job=None, interrupt=False):
            data = json.dumps(dict(binding=binding, core=manifest["core_url"], functions=origin,
                                   packet=packet, job=job, interrupt=interrupt)).encode()
            proc = subprocess.run(["node", str(Path(__file__).with_name("chrome_coupon_step.mjs"))],
                                  input=data, stdout=subprocess.PIPE, timeout=45, check=True)
            return json.loads(proc.stdout)

        assert employee.post(detail + "/coupon-archive/retry").status_code == 404
        assert step()["job"] is None
        devices = json_result(core.get("/api/core/v1/me/device-bindings", params={**scope, "client": "chrome"}))
        device, = devices["items"]
        assert device["ready_brand_ids"] == [pilot["brand_id"]]
        start = {**scope, "task_id": tid, "execution_id": task["execution_id"], "chrome_rapido_coupon": True,
                 "binding_id": device["binding_id"], "resource_generation": device["resource_generation"]}
        for _ in range(2):
            assert json_result(core.post("/api/core/v1/automation/my-review-starts", json=start)) == start
        approved = "/api/core/v1/automation/my-review-starts/" + task["execution_id"]
        query = {k: start[k] for k in ("binding_id", "resource_generation")}
        assert json_result(core.get(approved, params=query)) == start
        assert employee.post(route + "/captures", json=packet).status_code == 409
        def review(revision, ident, status, expected=200):
            return json_result(employee.post(route + "/coupon-reviews", json=dict(
                standard_sha256=task["standard_sha256"], capture_sha256=captured["capture_sha256"],
                expected_revision=revision, reviews=[dict(coupon_id=ident, status=status, note="Synthetic review")])),
                (expected,))

        # Lose an upload reply after Core has already accepted the file. Reopen
        # the same order and finish that operation without another decision.
        saved = []
        archive = ServiceFileArchive.archive
        def lose_reply(service, current, item, content):
            saved.append(archive(service, current, item, content))
            raise httpx.ReadTimeout("synthetic lost receipt")

        with monkeypatch.context() as patch:
            patch.setattr(ServiceFileArchive, "archive", lose_reply)
            first = step()
        assert first["reads"] == 1 and first["job"]["phase"] == "review"
        assert json_result(core.get(approved, params=query)) == start
        assert json_result(core.get(approved))["start_status"] == "UNAVAILABLE"
        captured = json_result(employee.get(detail))
        assert captured["state"] == "ARCHIVE_PENDING" and captured["coupon_checks"] == {"123": "pending", "124": "pending"}
        assert not captured["coupon_review_locked"] and not captured["coupon_review_pending"]
        review(0, "123", "passed", expected=409)
        initial = json_result(employee.post(detail + "/coupon-archive/retry"))
        assert initial["state"] == "RUNNING" and initial["file_archive"]["output"]["files"][0]["file_id"] == saved[0]
        saved.clear()
        with monkeypatch.context() as patch:
            patch.setattr(ServiceFileArchive, "archive", lose_reply)
            review(0, "123", "passed", expected=503)
        unresolved = json_result(employee.get(detail))
        assert unresolved["state"] == "ARCHIVE_PENDING" and unresolved["coupon_review_pending"] is True
        review(0, "123", "problem", expected=409)
        assert step(first["job"])["job"]["phase"] == "review"
        recovered = json_result(employee.post(detail + "/coupon-archive/retry"))
        assert recovered["coupon_review_revision"] == 1 and recovered["coupon_review_pending"] is False
        assert recovered["file_archive"]["output"]["files"][0]["file_id"] == saved[0]
        assert recovered["coupon_reviews"]["123"]["note"] == "Synthetic review"
        waiting = step(first["job"])
        assert waiting["reads"] == 0 and waiting["job"]["reviewed"] == {"done": 1, "total": 2}
        assert review(1, "124", "passed")["state"] == "VALIDATING"
        interrupted = step(waiting["job"], interrupt=True)
        assert interrupted["job"]["phase"] == "proof"
        assert review(2, "124", "problem")["review_outcome"] == "FAIL"
        stale = step(interrupted["job"])
        assert stale["job"]["phase"] == "review" and stale["job"]["proof"] is None
        assert json_result(employee.get(detail))["state"] == "RUNNING"
        assert json_result(employee.get(PREFIX + "/tasks", params=scope))["items"][0]["state"] == "RUNNING"
        assert json_result(admin.get(monitor, params=scope))["state"] != "COMPLETED"
        closed = step(stale["job"])
        assert closed == {"status": "completed", "reads": 0, "job": None}
        review(3, "124", "passed", expected=409)
        for row in (json_result(employee.get(detail)), json_result(employee.get(PREFIX + "/tasks", params=scope))["items"][0]):
            assert row["closure_state"] == "RECEIVED" and row["state"] == "COMPLETED"
            assert row["execution_id"] == start["execution_id"] and row["review_outcome"] == "FAIL"
            assert row["coupon_review_locked"] and row["file_archive"]["output"]["revision"] == 3
            assert not any(key.startswith("_chrome") for key in row)
        final = json_result(employee.get(detail))
        audit = json_result(admin.get(monitor, params=scope))
        assert audit["state"] == "COMPLETED" and audit["outcome"] == "FAIL"
        assert audit["review_result"] == final["review_result"]
        assert "Synthetic review" not in json.dumps(audit)
        archive = final["file_archive"]
        assert len(archive["coupon_history"]) == 3
        for revision, phase in enumerate([*archive["coupon_history"], archive["output"]]):
            item, = phase["files"]
            saved = json.loads(download(employee, final, item))
            assert saved["task_id"] == tid and saved["capture"] == packet
            assert saved["standard_sha256"] == task["standard_sha256"]
            assert saved["capture_sha256"] == captured["capture_sha256"]
            assert saved.get("coupon_review_revision", 0) == revision
            if revision:
                assert saved["coupon_reviews"]["123"]["note"] == "Synthetic review"
            if revision > 1:
                assert saved["coupon_reviews"]["124"]["status"] == ("passed" if revision == 2 else "problem")
        assert saved["result"] == final["result"] and saved["coupon_reviews"] == final["coupon_reviews"]
