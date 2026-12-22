"""The employee browser and the legacy Windows collector have separate authority."""
from datetime import datetime, timedelta, timezone
import json
from types import SimpleNamespace

from fastapi import HTTPException
import pytest

from p4 import chrome_coupon
from p4.core_files import canonical, digest
from p4.pilot_state import CorePilotState, archive_snapshot, projection, public_task
from p4.rituals_enrollment import confirmed_result
from p4.stop_proof import StopProofVerifier, TrustedSigner


def test_coupon_binding_requires_original_registration_and_lease():
    app = chrome_coupon.APP
    brand, shop, tool = chrome_coupon.SCOPES[app]
    merchant = dict(merchant_subject="Synthetic subject", external_shop=dict(code="AA", native_id="1", name="Shop"))
    ws = SimpleNamespace(enrolled_review_profile=True, state=CorePilotState({}),
                         scopes={(brand, app, shop): merchant}, stop_proof_verifier=StopProofVerifier({
                             "synthetic": TrustedSigner((brand, app, shop), bytes(range(32)))}))
    now = datetime.now(timezone.utc)
    original = dict(task_id="a" * 32, employee_id="owner", brand_id=brand, application_id=app, execution_id="request")
    task = dict(original, summary_version="p4-review-v2", shop_id=shop, tool=tool, brand="RAPIDO", operation="coupon",
                _execution_submission=dict(attempted=True, key=original["task_id"], due_at=None),
                dispatch_issued_at=now.isoformat(), collector_identity_config=dict(
                    merchant_subject=merchant["merchant_subject"],
                    expected_shop={"internal_scope": shop, **merchant["external_shop"]}))
    lease = dict(original, chrome_rapido_coupon=True, binding_id="b" * 32, binding_generation=5,
                 resource_id="autostart-" + "c" * 32, resource_generation=1, execution_revision=1,
                 lease_id="lease", fencing_token=2, execution_target="EMPLOYEE_AGENT",
                 lease_expires_at=(now + timedelta(minutes=1)).isoformat())
    assert chrome_coupon.checked_binding(ws, task, original) is None
    binding = chrome_coupon.checked_binding(ws, task, lease)
    assert binding["binding_generation"] == 5 and binding["resource_generation"] == 1
    task.update(review_started=True, _chrome_coupon_binding=binding)
    for changed in ({"binding_id": "d" * 32}, {"binding_generation": True}, {"binding_generation": 6},
                    {"resource_generation": 5}, {"lease_id": "stale"}, {"fencing_token": 3},
                    {"employee_id": "other"}, {"execution_id": "another"}, {"chrome_bape_price": True},
                    {"chrome_rapido_coupon": 1}, {"brand_id": "wrong"}, {"application_id": "p4-columbia-review"},
                    {"lease_expires_at": (now - timedelta(seconds=1)).isoformat()}):
        with pytest.raises(HTTPException) as denied:
            chrome_coupon.checked_binding(ws, task, {**lease, **changed})
        assert denied.value.status_code == 403
    for changed in ({"shop_id": "other"}, {"operation": "price"}, {"export_confirmed": True},
                    {"collector_identity_config": {}}, {"_execution_submission": {}}):
        with pytest.raises(HTTPException) as denied:
            chrome_coupon.checked_binding(ws, {**task, **changed}, lease)
        assert denied.value.status_code == 403
    with pytest.raises(HTTPException):
        chrome_coupon.checked_binding(ws, task, original)


def test_chrome_coupon_summary_fits_core_at_500_long_ids_and_revisions():
    app = chrome_coupon.APP
    brand, shop, tool = chrome_coupon.SCOPES[app]
    ids = [str(n).zfill(128) for n in range(500)]
    checks = dict.fromkeys(ids, "pending")
    reviews, archives = {}, []

    def phase(version):
        file = dict(file_id=f"{version:032x}", sha256=f"{version:064x}", size=1000,
                    operation_id=f"{version:032x}", name="rapido-review.json", role="audit_package",
                    object_id="result", mime="application/json")
        return dict(state="VERIFIED", local_ref=file["sha256"], files=[file], revision=version)

    task = dict(tool=tool, operation="coupon", brand="RAPIDO", brand_id=brand, application_id=app, shop_id=shop,
                employee_id="user", task_id="a" * 32, execution_id="execution", state="ARCHIVE_PENDING",
                standard_sha256="b" * 64, capture_sha256="c" * 64, parameters={"coupon_ids": ids},
                _pilot_archive={"inputs": phase(1000), "output": phase(0)}, _chrome_coupon_binding={},
                coupon_checks=checks, coupon_reviews=reviews, coupon_review_archives=archives)
    for n, ident in enumerate(ids, 1):
        checks[ident] = "passed"
        reviews[ident] = dict(status="passed", note="核" * 500, data="d" * 64, rules="e" * 64)
        archives.append(phase(n))
        task["coupon_review_revision"] = n
        assert len(canonical(projection(task))) < 128 << 10

    result = {"complete": True, "outcome": "PASS", "records": [{"key": k, "status": v} for k, v in checks.items()]}
    task.update(_chrome_coupon_stop="f" * 64, coupon_review_result=result, review_outcome="PASS",
                review_result=dict(producer="FUNCTIONS", complete=True, outcome="PASS", result_sha256=digest(result),
                                   standard_sha256=task["standard_sha256"], capture_sha256=task["capture_sha256"]),
                result_receipt=dict(result_id=task["task_id"], result_sha256=digest(result)))
    summary = projection(task)
    detail = public_task(task, archive_snapshot(task))
    assert len(canonical(summary)) < 128 << 10 < len(canonical(detail["file_archive"]["coupon_history"]))
    assert "parameters" not in summary and "coupon_reviews" not in summary
    assert "coupon_history" not in summary["file_archive"]
    assert summary["coupon_checks"] == detail["coupon_checks"] == checks
    assert detail["parameters"]["coupon_ids"] == ids and detail["coupon_reviews"] == reviews
    assert detail["file_archive"]["coupon_history"] == [phase(n) for n in range(500)]
    assert summary["file_archive"]["output"] == detail["file_archive"]["output"] == phase(500)
    latest = phase(500)["files"][0]
    execution = dict(execution_id=task["execution_id"], closure_state="RECEIVED", result_ref=task["task_id"],
                     result_sha256=digest(result), output_file_id=latest["file_id"], output_sha256=latest["sha256"])
    for row, brief in ((summary, True), (detail, False)):
        assert confirmed_result(row, execution, summary=brief)
        assert not confirmed_result(row, {**execution, "output_file_id": phase(499)["files"][0]["file_id"]}, summary=brief)


def _large_coupon_capture():
    from p4.brand_engines import review_rapido
    ids = [str(10000000 + n) for n in range(500)]
    def record(ident, reference):
        fields = {"优惠券名称": "合成样例优惠券" + ident, "优惠券类型": "满减券", "优惠券描述": "测" * 100,
                  "发放类型": "随活动发放", "领券冻结时间（小时）": "1", "有效期类型": "规定时间",
                  "有效期—开始时间": "2026-01-01 00:00:00", "有效期—结束时间": "2026-01-31 00:00:00",
                  "订单满金额（元）": "100", "抵扣金额（元）": "10", **reference}
        return dict(url="https://innoadmin.innourl.cn/inno/bonus.php?act=edit&type_id=" + ident,
                    number=ident + "-YHQ", publicationStatus="已发布", fields=fields, warnings=[],
                    pageSchema=[{"label": label} for label in fields])

    sample = dict(records=[record(ids[0], {})], collection_complete=True)
    rules = review_rapido("coupon", {}, {"coupon_ids": ids[:1]}, sample)["rules"]
    reference = {**rules["通用"], **rules["满减券"]}
    return ids, dict(records=[record(ident, reference) for ident in ids], collection_complete=True)


def test_chrome_coupon_pending_workspace_keeps_engine_fingerprints_and_archive_bytes():
    from p4.brand_engines import review_rapido
    from p4.file_archive import MAX_FILE_BYTES
    ids, capture = _large_coupon_capture()
    parameters = {"coupon_ids": ids}
    initial = review_rapido("coupon", {}, parameters, capture)
    saved = {row["key"]: dict(status="passed", data=row["data"], rules=row["rules"], note="")
             for row in initial["records"]}
    previous = {ident: saved[ident] for ident in ids[:-1]}
    reviewed = review_rapido("coupon", {}, {**parameters, "reviews": previous}, capture)
    final = review_rapido("coupon", {}, {**parameters, "reviews": saved}, capture)
    assert final["records"][-1]["status"] == "passed" and reviewed["records"][-1]["status"] == "pending"
    app = chrome_coupon.APP
    brand, shop, tool = chrome_coupon.SCOPES[app]
    task = dict(tool=tool, operation="coupon", pilot=1, brand_id=brand, application_id=app, shop_id=shop,
                employee_id="owner", task_id="a" * 32, _pilot_archive={}, _chrome_coupon_binding={"binding_id": "b" * 32},
                parameters=parameters, coupon_capture=capture, capture_sha256=digest(capture), result=initial,
                coupon_reviews=previous, coupon_review_result=reviewed, coupon_review_revision=1,
                coupon_checks={row["key"]: row["status"] for row in reviewed["records"]},
                coupon_review_pending=dict(revision=2, result=final, reviews=saved, archive={"state": "PENDING"}))

    def archive(row):
        pending = row["coupon_review_pending"]
        return canonical(dict(task_id=row["task_id"], capture_sha256=row["capture_sha256"],
                              capture=row["coupon_capture"], result=pending["result"],
                              coupon_review_revision=pending["revision"], coupon_reviews=pending["reviews"]))

    exact = archive(task)
    payload = CorePilotState._payload(task)
    assert len(exact) <= MAX_FILE_BYTES
    assert len(canonical(payload)) < 12 << 20 < len(canonical(task))
    for key in ("_chrome_coupon_binding", "parameters", "capture_sha256", "coupon_checks", "coupon_review_revision"):
        assert payload["task"][key] == task[key]
    assert payload["task"]["coupon_review_pending"]["archive"]["state"] == "PENDING"
    document = dict(payload=json.loads(canonical(payload)), task_id=task["task_id"], employee_id="owner", revision=7)
    reopened = CorePilotState._task(document, (brand, app))
    assert reopened == {**task, "revision": 7}
    assert archive(reopened) == exact
    # JSON object order, unlike equality of dicts, affects recordFingerprint in the original tool.
    assert list(reopened["coupon_capture"]["records"][0]["fields"]) == list(capture["records"][0]["fields"])


def test_chrome_coupon_storage_legacy_and_invalid_data(monkeypatch):
    from p4 import pilot_state
    app = chrome_coupon.APP
    brand, shop, tool = chrome_coupon.SCOPES[app]
    task = dict(tool=tool, operation="coupon", pilot=1, brand_id=brand, application_id=app, shop_id=shop,
                employee_id="owner", task_id="a" * 32, result={"records": []})
    archive = {"inputs": {"state": "VERIFIED"}}
    document = dict(task_id=task["task_id"], employee_id="owner", revision=1)
    assert CorePilotState._payload(dict(task, _pilot_archive=archive)) == {"task": task, "archive": archive}
    old = {**task, "_chrome_coupon_binding": {"binding_id": "b" * 32}}
    document["payload"] = {"task": old, "archive": archive}
    restored = CorePilotState._task(document, (brand, app))
    assert restored == {**old, "revision": 1, "_pilot_archive": archive}
    payload = CorePilotState._payload(restored)
    key = pilot_state._COUPON_DETAILS
    packed = payload["task"][key]
    for changes in ({key: packed[:-4]}, {"result": {}}, {"operation": "price"}):
        document["payload"] = {"task": {**payload["task"], **changes}, "archive": archive}
        with pytest.raises(HTTPException, match="TASK_WORKSPACE_RESPONSE_INVALID"):
            CorePilotState._task(document, (brand, app))
    monkeypatch.setattr(pilot_state, "MAX_FILE_BYTES", 5)
    with pytest.raises(HTTPException, match="TASK_WORKSPACE_RESPONSE_INVALID"):
        CorePilotState._task({**document, "payload": payload}, (brand, app))
