"""Combined enrollment, synthetic credentials and no live shop access."""
import json

from fastapi.testclient import TestClient
import pytest

from p4 import cli
from p4.biore_collection import SCOPE as BIORE
from p4.collector_stop_receipts import nespresso_scope
from p4.tests.test_aape_collection import ROW as AAPE, PRICE
from p4.tests.test_enrolled_review_profile import enrolled, secret
from p4.tests.test_nespresso_enrollment import ROW as NESPRESSO, PATH
from p4.web_device_worker import ExecutionReconciliationRequired, Worker


def test_three_enrollments_on_one_listener(monkeypatch):
    _, cfg, trust, launched = enrolled(monkeypatch)
    for index, row in enumerate((BIORE, AAPE, NESPRESSO), 81):
        cfg["review_pilots"].append(row)
        prefix = "OPS_P4_" + row["brand"].upper()
        if row is not BIORE:
            monkeypatch.setenv(prefix + "_BRAND_ID", row["brand_id"])
            monkeypatch.setenv(prefix + "_SHOP_ID", row["shop_id"])
        key = prefix + "_STOP_PROOF_SECRET"
        trust.append(dict(key_id="synthetic-" + row["tool"], secret_env=key, brand_id=row["brand_id"],
                          application_id=row["application_id"], store_id=row["shop_id"]))
        monkeypatch.setenv(row["workspace_secret_env"], secret(index))
        monkeypatch.setenv(key, secret(index + 10))
    monkeypatch.setenv("OPS_FIRST_PILOTS_CONFIG_JSON", json.dumps(cfg))
    monkeypatch.setenv("OPS_P4_STOP_PROOF_TRUST_JSON", json.dumps(trust))
    cli.main()
    assert len(launched) == 1
    with TestClient(launched[0]) as client:
        proof = client.get("/api/health").json()["portable_stop_proof"]
        assert all(proof[k] for k in ("aape", "biore", "nespresso", "bape"))
        paths = [route.path for route in launched[0].routes if "POST" in route.methods]
        for path in (PRICE, PATH + "/tasks", "/api/p4/v2/tasks/{tid}/collector-captures"):
            assert paths.count(path) == 1
    monkeypatch.setenv("OPS_P4_NESPRESSO_BRAND_ID", AAPE["brand_id"])
    with pytest.raises(ValueError):
        nespresso_scope()


@pytest.mark.parametrize("row", [BIORE, NESPRESSO, AAPE])
def test_resume_requires_original_execution_and_aape_report(row, tmp_path):
    worker = Worker(None, None, None, "device", 1, tmp_path / "journal",
                    scope=(row["brand_id"], row["application_id"]))
    worker.resume_execution_id = "expected"
    with pytest.raises(ExecutionReconciliationRequired):
        worker.check_resume({"assignment": {"execution_id": "other"}})
    pending = {"assignment": {"execution_id": "expected"}}
    if row is AAPE:
        with pytest.raises(ExecutionReconciliationRequired):
            worker.check_resume(pending)
        pending["report"] = {"result_id": "receipt"}
    worker.check_resume(pending)
