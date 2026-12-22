"""The employee browser and the legacy Windows collector have separate authority."""
from datetime import datetime, timedelta, timezone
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
