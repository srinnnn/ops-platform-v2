"""Locked acceptance tests for REQ-20261225-07: AF/HCO P4 review backend module."""
from __future__ import annotations

import hashlib
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
FUNCTIONS_DIR = REPO_ROOT / "functions"
AF_HCO_DIR = FUNCTIONS_DIR / "p4" / "af_hco"
REQUIREMENTS_CI = FUNCTIONS_DIR / "requirements-ci.txt"

# Cross-brand isolation: brand/af-hco may contain AF/ANF/HCO, NEVER other brands.
OTHER_BRAND_TOKENS = (
    "bape",
    "aape",
    "rapido",
    "rituals",
    "biore",
)

REQUIRED_FILES = (
    AF_HCO_DIR / "__init__.py",
    AF_HCO_DIR / "domain.py",
    AF_HCO_DIR / "workbooks.py",
    AF_HCO_DIR / "periods.py",
    AF_HCO_DIR / "evidence.py",
    AF_HCO_DIR / "service.py",
    AF_HCO_DIR / "sit_runtime.py",
    FUNCTIONS_DIR / "Dockerfile.af-hco",
    FUNCTIONS_DIR / "Dockerfile.af-hco.dockerignore",
)

PYTEST_ACCEPTANCE_SCRIPT = r'''
from __future__ import annotations

from io import BytesIO
import json
import openpyxl
import pytest
from fastapi.testclient import TestClient
import httpx

from p4.core_files import FileArchiveError, digest
from p4.core_service_files import CoreServiceFileTransport
from p4.runtime_base import ReviewServiceConfig, create_review_service_app
from p4.workspace_store import CoreWorkspaceStore, ReviewFileGateway
from platform_task_workspace import TaskWorkspaceClient

from p4.af_hco.domain import (
    AF_BRAND_ID,
    APPLICATION_ID,
    BRAND_SHOPS,
    HCO_BRAND_ID,
    compare_products,
)
from p4.af_hco.workbooks import inspect_workbook, read_selected_sheets
from p4.af_hco.periods import check_periods
from p4.af_hco.evidence import Promotion, ReviewEvidence, ScanRow, evaluate_evidence
from p4.af_hco.service import AfHcoReviewModule
from p4.af_hco.sit_runtime import filter_af_hco_stop_proof_trust, load_sit_config


def _make_workbook_bytes(sheets: dict[str, list[list[object]]]) -> bytes:
    wb = openpyxl.Workbook()
    first = True
    for name, rows in sheets.items():
        ws = wb.active if first else wb.create_sheet(title=name)
        ws.title = name
        first = False
        for r_idx, row in enumerate(rows, 1):
            for c_idx, val in enumerate(row, 1):
                cell = ws.cell(row=r_idx, column=c_idx, value=val)
                if isinstance(val, str):
                    cell.number_format = "@"
    buf = BytesIO()
    wb.save(buf)
    return buf.getvalue()


def test_leading_zeros_and_workbook_parsing():
    assert BRAND_SHOPS == {"ANF": "ANF0S01", "HCO": "HCO0S01"}
    data = _make_workbook_bytes({
        "男装主会场": [
            ["商品编号", "价格标", "促销生效时间"],
            ["00123456", "正价", "12.21-12.22"],
            ["00999888", "折扣", "12.21-12.22"],
            ["00007777", "正价", "12.21-12.22"],
        ]
    })
    info = inspect_workbook(data)
    assert info is not None

    diff = compare_products("男装主会场", ["00123456", "00007777", "00123456"], ["00123456", "00888888"])
    assert diff["status"] == "MISMATCH"
    assert diff["missing_in_activity"] == ["00007777"]
    assert diff["extra_in_activity"] == ["00888888"]
    assert diff["file_duplicates"] == {"00123456": 2}


def _make_promo(
    pid: str,
    start: str,
    end: str,
    *,
    original_end: str | None = None,
    timing_end: str | None = None,
    deadline_status: str | None = None,
    cus_service_id: str | None = None,
    codes: list[str] | None = None,
    all_products: bool = False,
) -> Promotion:
    kwargs = dict(
        id=pid,
        start=start,
        end=end,
        label="TAG_1",
        sharable=True,
        shareType="PRICE",
        kind=2,
        all_products=all_products,
    )
    if codes is not None:
        kwargs["codes"] = codes
    if original_end is not None:
        kwargs["original_end"] = original_end
    if timing_end is not None:
        kwargs["timing_end"] = timing_end
    if deadline_status is not None:
        kwargs["deadline_status"] = deadline_status
    if cus_service_id is not None:
        kwargs["cus_service_id"] = cus_service_id
    return Promotion(**kwargs)


def _make_scan(
    pid: str,
    shop: str,
    start: str,
    end: str,
    *,
    status: int = 2,
    final_status: int = 6,
    original_end: str | None = None,
    timing_end: str | None = None,
    deadline_status: str | None = None,
    cus_service_id: str | None = None,
) -> ScanRow:
    kwargs = dict(
        id=pid,
        shop=shop,
        sub_type="ITEM_ACTIVITY",
        kind=2,
        start=start,
        end=end,
        status=status,
        final_status=final_status,
    )
    if original_end is not None:
        kwargs["original_end"] = original_end
    if timing_end is not None:
        kwargs["timing_end"] = timing_end
    if deadline_status is not None:
        kwargs["deadline_status"] = deadline_status
    if cus_service_id is not None:
        kwargs["cus_service_id"] = cus_service_id
    return ScanRow(**kwargs)


@pytest.mark.parametrize("shop", ["ANF0S01", "HCO0S01"])
def test_scheduled_close_five_scenarios_for_af_and_hco(shop):
    # Scenario 1: No scheduled close -> original end applies
    target_orig = _make_promo("P34816", "2026-12-21 00:00:00", "2026-12-24 23:59:59")
    scan_orig = _make_scan("P34816", shop, "2026-12-21 00:00:00", "2026-12-24 23:59:59")
    ev1 = ReviewEvidence(
        target=target_orig,
        peers=[],
        list_total=1,
        elapsed_ms=50,
        scan=[scan_orig],
        checked_at="2026-12-22 12:00:00",
    )
    res1 = evaluate_evidence(ev1, "P34816", ["00123456"])
    assert res1["deadline_review_status"] == "CONFIRMED"
    assert res1["target_expired"] is False
    p1 = check_periods([{"codes": ["00123456"], "periods": ["12.21-12.24"]}], ["00123456"], target_orig)
    assert p1[0]["status"] == "MATCH"

    # Scenario 2: Scheduled close confirmed, still active at last second (2026-12-22 23:59:59)
    # Peer starting 2026-12-23 00:00:00 must NOT overlap!
    target_sc = _make_promo(
        "P34408",
        "2026-12-21 00:00:00",
        "2026-12-22 23:59:59",
        original_end="2026-12-24 23:59:59",
        timing_end="2026-12-22 23:59:59",
        deadline_status="SCHEDULED_CLOSE_CONFIRMED",
        cus_service_id="P34408",
    )
    scan_sc = _make_scan(
        "P34408",
        shop,
        "2026-12-21 00:00:00",
        "2026-12-22 23:59:59",
        original_end="2026-12-24 23:59:59",
        timing_end="2026-12-22 23:59:59",
        deadline_status="SCHEDULED_CLOSE_CONFIRMED",
        cus_service_id="P34408",
    )
    peer_next_day_scan = _make_scan(
        "P34598",
        shop,
        "2026-12-23 00:00:00",
        "2026-12-24 23:59:59",
        status=2,
        final_status=2,
    )
    ev2 = ReviewEvidence(
        target=target_sc,
        peers=[],
        list_total=2,
        elapsed_ms=60,
        scan=[scan_sc, peer_next_day_scan],
        checked_at="2026-12-22 23:59:59",
    )
    res2 = evaluate_evidence(ev2, "P34408", ["00123456"])
    assert res2["deadline_review_status"] == "CONFIRMED"
    assert res2["target_expired"] is False
    assert res2["overlaps"] == []
    assert res2["duplicate_check"]["pending_ids"] == []
    # Workbook period check uses new effective end 12.22, preserving original workbook value
    p2_match = check_periods([{"codes": ["00123456"], "periods": ["12.21-12.22"]}], ["00123456"], target_sc)
    assert p2_match[0]["status"] == "MATCH" and p2_match[0]["value"] == "12.21-12.22"
    p2_mismatch = check_periods([{"codes": ["00123456"], "periods": ["12.21-12.24"]}], ["00123456"], target_sc)
    assert p2_mismatch[0]["status"] == "MISMATCH" and p2_mismatch[0]["value"] == "12.21-12.24"

    # Scenario 3: Past new scheduled close (2026-12-23 00:00:00), before original end (2026-12-24 23:59:59)
    # Target is expired; and another activity past its own timing_end is excluded from overlap!
    ev3_target_expired = ReviewEvidence(
        target=target_sc,
        peers=[],
        list_total=1,
        elapsed_ms=55,
        scan=[scan_sc],
        checked_at="2026-12-23 00:00:00",
    )
    res3 = evaluate_evidence(ev3_target_expired, "P34408", ["00123456"])
    assert res3["target_expired"] is True

    # Peer expired via timing_end before checked_at must NOT be counted as overlapping
    active_target = _make_promo("P34598", "2026-12-22 00:00:00", "2026-12-24 23:59:59")
    active_target_scan = _make_scan("P34598", shop, "2026-12-22 00:00:00", "2026-12-24 23:59:59")
    ev3_peer_expired = ReviewEvidence(
        target=active_target,
        peers=[],
        list_total=2,
        elapsed_ms=55,
        scan=[active_target_scan, scan_sc],
        checked_at="2026-12-23 00:00:00",
    )
    res3_peer = evaluate_evidence(ev3_peer_expired, "P34598", ["00123456"])
    assert res3_peer["overlaps"] == []
    assert res3_peer["duplicate_check"]["pending_ids"] == []

    # Scenario 5: UNCONFIRMED deadline (ambiguous attribution or conflicting times)
    # Must NEVER report MATCH on periods or clean CONFIRMED on overlaps!
    target_unconf = _make_promo(
        "P34999",
        "2026-12-21 00:00:00",
        "2026-12-24 23:59:59",
        original_end="2026-12-24 23:59:59",
        deadline_status="UNCONFIRMED",
    )
    scan_unconf = _make_scan(
        "P34999",
        shop,
        "2026-12-21 00:00:00",
        "2026-12-24 23:59:59",
        original_end="2026-12-24 23:59:59",
        deadline_status="UNCONFIRMED",
    )
    ev5 = ReviewEvidence(
        target=target_unconf,
        peers=[],
        list_total=1,
        elapsed_ms=40,
        scan=[scan_unconf],
        checked_at="2026-12-22 10:00:00",
    )
    res5 = evaluate_evidence(ev5, "P34999", ["00123456"])
    assert res5["deadline_review_status"] == "UNCONFIRMED"
    p5 = check_periods([{"codes": ["00123456"], "periods": ["12.21-12.24"]}], ["00123456"], target_unconf)
    assert p5[0]["status"] == "UNCONFIRMED"

    # Unconfirmed peer must stay flagged in unconfirmed_deadline_ids
    peer_unconf_scan = _make_scan(
        "P34998",
        shop,
        "2026-12-21 00:00:00",
        "2026-12-22 23:59:59",
        original_end="2026-12-24 23:59:59",
        deadline_status="UNCONFIRMED",
    )
    ev5_peer = ReviewEvidence(
        target=active_target,
        peers=[],
        list_total=2,
        elapsed_ms=40,
        scan=[active_target_scan, peer_unconf_scan],
        checked_at="2026-12-23 00:00:00",
    )
    res5_peer = evaluate_evidence(ev5_peer, "P34598", ["00123456"])
    assert res5_peer["deadline_review_status"] == "UNCONFIRMED"
    assert "P34998" in res5_peer["duplicate_check"]["unconfirmed_deadline_ids"]


def test_sit_five_store_trust_filtering():
    raw_config = json.dumps({
        "public_origin": "https://portal.example.invalid",
        "biore_archive_core_origin": "https://core.example.invalid",
        "review_pilots": [
            {
                "brand": "ANF",
                "brand_id": AF_BRAND_ID,
                "application_id": APPLICATION_ID,
                "shop_id": "ANF0S01",
                "tool": "anf",
                "operation": "activity_review",
                "workspace_secret_env": "OPS_P4_ANF_WORKSPACE_SECRET",
            },
            {
                "brand": "HCO",
                "brand_id": HCO_BRAND_ID,
                "application_id": APPLICATION_ID,
                "shop_id": "HCO0S01",
                "tool": "anf",
                "operation": "activity_review",
                "workspace_secret_env": "OPS_P4_HCO_WORKSPACE_SECRET",
            },
        ],
    })
    env = {
        "ENV_ORIGIN": "sit",
        "OPS_AF_HCO_REVIEW_CONFIG_JSON": raw_config,
        "OPS_P4_ANF_WORKSPACE_SECRET": "a" * 64,
        "OPS_P4_HCO_WORKSPACE_SECRET": "b" * 64,
        "OPS_P4_ANF_STOP_PROOF_SECRET": "c" * 64,
        "OPS_P4_HCO_STOP_PROOF_SECRET": "d" * 64,
        "OPS_BUSINESS_CORE_WORKLOAD_SECRET": "e" * 64,
    }
    loaded = load_sit_config(env)
    assert len(loaded["review_pilots"]) == 2

    five_store_trust = json.dumps([
        {"key_id": "k-af", "secret_env": "OPS_P4_ANF_STOP_PROOF_SECRET", "brand_id": AF_BRAND_ID, "application_id": APPLICATION_ID, "store_id": "ANF0S01"},
        {"key_id": "k-hco", "secret_env": "OPS_P4_HCO_STOP_PROOF_SECRET", "brand_id": HCO_BRAND_ID, "application_id": APPLICATION_ID, "store_id": "HCO0S01"},
        {"key_id": "k-3", "secret_env": "OPS_P4_OTHER_3_SECRET", "brand_id": "3" * 32, "application_id": "p4-other-3", "store_id": "S3"},
        {"key_id": "k-4", "secret_env": "OPS_P4_OTHER_4_SECRET", "brand_id": "4" * 32, "application_id": "p4-other-4", "store_id": "S4"},
        {"key_id": "k-5", "secret_env": "OPS_P4_OTHER_5_SECRET", "brand_id": "5" * 32, "application_id": "p4-other-5", "store_id": "S5"},
    ])
    filtered = filter_af_hco_stop_proof_trust(five_store_trust, loaded["review_pilots"])
    assert len(filtered) == 2
    assert {item["store_id"] for item in filtered} == {"ANF0S01", "HCO0S01"}


def test_memory_preview_does_not_upload_and_cross_brand_isolation_and_410():
    class FakeAuthorizer:
        def __init__(self, allowed_brands):
            self.allowed = set(allowed_brands)

        def authenticate(self, request, *, brand_id, application_id, actions):
            if brand_id not in self.allowed:
                from fastapi import HTTPException
                raise HTTPException(403, "PERMISSION_DENIED")
            return "emp-af-only"

    class CountingFiles:
        def __init__(self):
            self.uploads = 0

        def upload_archived(self, task, item, content):
            self.uploads += 1
            return f"file-{self.uploads}"

        def recover_receipt(self, task, item):
            return None

        def download_original(self, task, *, operation_id, expected_size, expected_sha256):
            raise FileArchiveError("FILE_RETENTION_EXPIRED")

    class FakeStore:
        def __init__(self):
            self.tasks = {
                "pruned-task-1": {
                    "task_id": "pruned-task-1",
                    "employee_id": "emp-af-only",
                    "brand_id": AF_BRAND_ID,
                    "application_id": APPLICATION_ID,
                    "shop_id": "ANF0S01",
                    "state": "COMPLETED",
                    "retention_state": "DETAIL_PRUNED",
                    "detail_pruned_at": "2027-06-15T12:00:00Z",
                    "original_file": {
                        "operation_id": "op-old-1",
                        "size": 128,
                        "sha256": "f" * 64,
                        "name": "old.xlsx",
                    },
                }
            }

        def create(self, *, scope, owner, idempotency_key, fields, projector=None):
            tid = "task-new-1"
            rec = {**fields, "task_id": tid, "employee_id": owner, "brand_id": scope[0], "application_id": scope[1], "revision": 1}
            self.tasks[tid] = rec
            return rec

        def get(self, task_id, *, scope):
            rec = self.tasks.get(task_id)
            if not rec or (rec["brand_id"], rec["application_id"]) != scope:
                from fastapi import HTTPException
                raise HTTPException(404, "TASK_NOT_FOUND")
            return dict(rec)

        def list(self, *, scope, owner, cursor="0", idempotency_key=None):
            return {"items": [t for t in self.tasks.values() if (t["brand_id"], t["application_id"]) == scope], "next_cursor": None}

        def mutate(self, task_id, *, scope, transition, projector=None):
            rec = self.get(task_id, scope=scope)
            transition(rec)
            self.tasks[task_id] = rec
            return rec

    files = CountingFiles()
    store = FakeStore()
    cfg = ReviewServiceConfig(
        public_origin="https://portal.example.invalid",
        core_origin="https://core.example.invalid",
        allowed_scopes=frozenset({(AF_BRAND_ID, APPLICATION_ID), (HCO_BRAND_ID, APPLICATION_ID)}),
    )
    app = create_review_service_app(
        cfg,
        modules=(AfHcoReviewModule(),),
        authorizer=FakeAuthorizer({AF_BRAND_ID}),
        store=store,
        files=files,
    )
    wb = _make_workbook_bytes({
        "活动表": [
            ["商品编号", "价格标", "促销生效时间"],
            ["00123456", "正价", "12.21-12.22"],
        ]
    })
    with TestClient(app) as client:
        # 1) Memory-only inspection for AF succeeds with ZERO file uploads
        resp = client.post(
            f"/api/p4/v1/anf/workbook-inspections?brand_id={AF_BRAND_ID}&application_id={APPLICATION_ID}&shop_id=ANF0S01",
            files={"file": ("promo.xlsx", wb, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            headers={"Origin": "https://portal.example.invalid"},
        )
        assert resp.status_code == 200, resp.text
        assert files.uploads == 0

        # 2) AF-only user blocked from HCO inspection (strict isolation)
        resp_hco = client.post(
            f"/api/p4/v1/anf/workbook-inspections?brand_id={HCO_BRAND_ID}&application_id={APPLICATION_ID}&shop_id=HCO0S01",
            files={"file": ("promo.xlsx", wb, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            headers={"Origin": "https://portal.example.invalid"},
        )
        assert resp_hco.status_code == 403

        # 3) 180d pruned task readable & expired original download maps cleanly to 410 FILE_RETENTION_EXPIRED
        resp_task = client.get(
            f"/api/p4/v1/tasks/pruned-task-1?brand_id={AF_BRAND_ID}&application_id={APPLICATION_ID}",
        )
        assert resp_task.status_code == 200, resp_task.text
        assert resp_task.json().get("retention_state") == "DETAIL_PRUNED"

        resp_orig = client.get(
            f"/api/p4/v1/tasks/pruned-task-1/original?brand_id={AF_BRAND_ID}&application_id={APPLICATION_ID}",
        )
        assert resp_orig.status_code == 410
        assert "FILE_RETENTION_EXPIRED" in resp_orig.text
'''


def _has_p4_runtime_deps(python_exe: str) -> bool:
    probe = subprocess.run(
        [python_exe, "-c", "import fastapi, httpx, pydantic, openpyxl, pytest"],
        capture_output=True,
        text=True,
    )
    return probe.returncode == 0


def _ensure_acceptance_python() -> str:
    override = os.environ.get("P4_ACCEPTANCE_PYTHON")
    if override and Path(override).is_file() and _has_p4_runtime_deps(override):
        return override
    if _has_p4_runtime_deps(sys.executable):
        return sys.executable
    req_hash = hashlib.sha256(REQUIREMENTS_CI.read_bytes()).hexdigest()[:12]
    venv_dir = Path(tempfile.gettempdir()) / f"ops-p4-acceptance-venv-{req_hash}"
    venv_python = venv_dir / ("Scripts" if os.name == "nt" else "bin") / ("python.exe" if os.name == "nt" else "python")
    if not (venv_python.is_file() and _has_p4_runtime_deps(str(venv_python))):
        subprocess.run([sys.executable, "-m", "venv", str(venv_dir)], check=True)
        subprocess.run(
            [str(venv_python), "-m", "pip", "install", "--disable-pip-version-check", "--quiet", "-r", str(REQUIREMENTS_CI)],
            check=True,
        )
    return str(venv_python)


class TestREQ2026122507AfHcoP4Backend(unittest.TestCase):
    def test_required_files_and_cross_brand_isolation(self) -> None:
        other_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.IGNORECASE)
        for path in REQUIRED_FILES:
            self.assertTrue(path.is_file(), f"Missing required AF/HCO module file: {path.relative_to(REPO_ROOT).as_posix()}")
            text = path.read_text(encoding="utf-8")
            # Ignore the legacy config key name "biore_archive_core_origin" only in sit_runtime.py if referenced for Bee SIT env compatibility
            sanitized = text.replace("biore_archive_core_origin", "archive_core_origin") if path.name == "sit_runtime.py" else text
            match = other_re.search(sanitized)
            self.assertIsNone(
                match,
                f"Cross-brand token {match.group(0) if match else ''} leaked into {path.relative_to(REPO_ROOT).as_posix()}",
            )

    def test_af_hco_p4_backend_behavioral_acceptance(self) -> None:
        python_exe = _ensure_acceptance_python()
        with tempfile.TemporaryDirectory(prefix="req_20261225_07_") as tmp:
            suite = Path(tmp) / "test_req_07_suite.py"
            suite.write_text(PYTEST_ACCEPTANCE_SCRIPT, encoding="utf-8")
            env = {
                **os.environ,
                "PYTHONPATH": os.pathsep.join([str(FUNCTIONS_DIR), str(REPO_ROOT)]),
                "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1",
                "PYTHONDONTWRITEBYTECODE": "1",
            }
            proc = subprocess.run(
                [python_exe, "-B", "-m", "pytest", "-q", "-p", "no:cacheprovider", "--rootdir", tmp, str(suite)],
                cwd=tmp,
                env=env,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=180,
            )
            if proc.returncode != 0:
                self.fail(
                    f"AF/HCO P4 backend acceptance suite failed (exit {proc.returncode}):\n"
                    f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
                )


if __name__ == "__main__":
    unittest.main()
