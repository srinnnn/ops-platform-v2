"""Locked cross-layer E2E contract test for REQ-20261226-01: Extension -> Frontend -> P4 Backend."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
EXT_DIR = REPO_ROOT / "frontend" / "extensions" / "af-hco"
FUNCTIONS_DIR = REPO_ROOT / "functions"
REQUIREMENTS_CI = FUNCTIONS_DIR / "requirements-ci.txt"

NODE_PRODUCER_SCRIPT = r'''
import { collectReview } from './review.mjs';

function makeDetail({ bizId, cusServiceId, shop, beginTime, endTime, timingEndTime }) {
  const baseInfo = {
    bizId,
    storeCode: shop,
    beginTime,
    endTime,
    displayTag: 'TAG_LIVE_1',
    sharable: true,
    shareType: 'PRICE',
    promotionType: 2,
    subType: 'ITEM_ACTIVITY',
    status: 2,
    lastModifyTime: '2026-12-21 10:00:00 +0800',
    extensionInfo: JSON.stringify({
      rangeType: 'SELECTOR',
      excludeBrandSkuCode: [],
      excludeOriginSpuCode: [],
      excludeSpuCode: [],
      excludeExternalSkuCode: [],
      selectedExcludeSpuCode: [],
      showExcludeFilter: false,
      filterExcludeSpu: false,
    }),
  };
  if (cusServiceId !== undefined) baseInfo.cusServiceId = cusServiceId;
  if (timingEndTime !== undefined) baseInfo.timingEndTime = timingEndTime;
  return {
    tenantCode: 'ANF',
    baseInfo,
    baseLimit: {
      limitStoreCode: true,
      storeCode: shop,
      stores: [{ storeCode: shop }],
      limitAll: false,
      limitCategory: true,
      categories: [{ categoryId: 'CAT1' }],
      displayRange: ['specify_category'],
      excludeItems: {},
    },
  };
}

function makeFakeApi(listRows, details, spuCodes) {
  return {
    async request(url) {
      if (url.endsWith('/promotion/list')) {
        return { success: true, data: { total: listRows.length, content: listRows } };
      }
      if (url.endsWith('/products/search-list')) {
        return { success: true, data: { count: spuCodes.length, results: spuCodes.map(spuCode => ({ spuCode })) } };
      }
      throw new Error('Unexpected URL: ' + url);
    },
    async detail(id) {
      if (!details[id]) throw new Error('Missing detail: ' + id);
      return details[id];
    },
  };
}

// Mirror frontend collector.ts evidenceWindow sanitizer verbatim
function sanitizeCapture(capture) {
  const cleanWin = ({ effective_end, reason, ...rest }) => rest;
  return {
    ...capture,
    evidence: {
      ...capture.evidence,
      target: cleanWin(capture.evidence.target),
      peers: capture.evidence.peers.map(cleanWin),
      scan: capture.evidence.scan.map(cleanWin),
    },
  };
}

async function runCase(brand, shop, targetId, { timingList, timingDetail, cusList, cusDetail }) {
  const row = {
    bizId: targetId,
    beginTime: '2026-12-21 00:00:00 +0800',
    endTime: '2026-12-24 23:59:59 +0800',
    status: 2,
    finalStatus: 6,
    limitStoreCodes: [shop],
    subType: 'ITEM_ACTIVITY',
    promotionType: 2,
  };
  if (cusList !== undefined) row.cusServiceId = cusList;
  if (timingList !== undefined) row.timingEndTime = timingList;

  const peerNextDay = {
    bizId: 'P34598',
    cusServiceId: 'P34598',
    beginTime: '2026-12-23 00:00:00 +0800',
    endTime: '2026-12-24 23:59:59 +0800',
    status: 2,
    finalStatus: 2,
    limitStoreCodes: [shop],
    subType: 'ITEM_ACTIVITY',
    promotionType: 2,
  };

  const details = {
    [targetId]: makeDetail({
      bizId: targetId,
      cusServiceId: cusDetail,
      shop,
      beginTime: '2026-12-21 00:00:00',
      endTime: '2026-12-24 23:59:59',
      timingEndTime: timingDetail,
    }),
    P34598: makeDetail({
      bizId: 'P34598',
      cusServiceId: 'P34598',
      shop,
      beginTime: '2026-12-23 00:00:00',
      endTime: '2026-12-24 23:59:59',
    }),
  };

  const capture = await collectReview({
    brand,
    activityId: targetId,
    api: makeFakeApi([row, peerNextDay], details, ['00123456', '00007777']),
    now: () => Date.parse('2026-12-22T23:59:59+08:00'),
  });
  return sanitizeCapture(capture);
}

const out = {
  af_confirmed: await runCase('ANF', 'ANF0S01', 'P34408', {
    timingList: '2026-12-22 23:59:59 +0800',
    timingDetail: '2026-12-22 23:59:59 +0800',
    cusList: 'P34408',
    cusDetail: 'P34408',
  }),
  hco_confirmed: await runCase('HCO', 'HCO0S01', 'P34410', {
    timingList: '2026-12-22 23:59:59 +0800',
    timingDetail: '2026-12-22 23:59:59 +0800',
    cusList: 'P34410',
    cusDetail: 'P34410',
  }),
  af_original: await runCase('ANF', 'ANF0S01', 'P34816', {
    cusList: 'P34816',
    cusDetail: 'P34816',
  }),
  af_id_mismatch: await runCase('ANF', 'ANF0S01', 'P34408', {
    timingList: '2026-12-22 23:59:59 +0800',
    timingDetail: '2026-12-22 23:59:59 +0800',
    cusList: 'P99999',
    cusDetail: 'P99999',
  }),
  af_single_side_timing: await runCase('ANF', 'ANF0S01', 'P34408', {
    timingList: '2026-12-22 23:59:59 +0800',
    cusList: 'P34408',
    cusDetail: 'P34408',
  }),
  af_missing_cus_id: await runCase('ANF', 'ANF0S01', 'P34408', {
    timingList: '2026-12-22 23:59:59 +0800',
    timingDetail: '2026-12-22 23:59:59 +0800',
  }),
};

process.stdout.write(JSON.stringify(out));
'''

PY_CONSUMER_SCRIPT = r'''
import json
import sys
from p4.af_hco.jobs import BrowserCapture
from p4.af_hco.evidence import evaluate_evidence
from p4.af_hco.periods import check_periods

payloads = json.loads(sys.stdin.read())

# 1) Confirmed scheduled close for both AF & HCO must survive Extension -> Frontend -> P4 Backend!
for key, expected_id in (("af_confirmed", "P34408"), ("hco_confirmed", "P34410")):
    cap = BrowserCapture.model_validate(payloads[key])
    codes = cap.verified_codes()
    assert codes == ["00123456", "00007777"]
    assert cap.evidence.target.cus_service_id == expected_id
    res = evaluate_evidence(cap.evidence, expected_id, codes)
    assert res["deadline_review_status"] == "CONFIRMED", (key, res)
    assert res["activity"]["deadline_status"] == "SCHEDULED_CLOSE_CONFIRMED", (key, res)
    assert res["activity"]["end"] == "2026-12-22 23:59:59"
    assert res["activity"]["original_end"] == "2026-12-24 23:59:59"
    assert res["activity"]["timing_end"] == "2026-12-22 23:59:59"
    assert res["target_expired"] is False
    assert res["overlaps"] == []
    assert res["duplicate_check"]["unconfirmed_deadline_ids"] == []
    periods = check_periods([{"codes": codes, "periods": ["12.21-12.22", "12.21-12.22"]}], codes, cap.evidence.target)
    assert periods[0]["status"] == "MATCH"

# 2) Original (no timingEndTime) stays CONFIRMED + ORIGINAL
cap_orig = BrowserCapture.model_validate(payloads["af_original"])
res_orig = evaluate_evidence(cap_orig.evidence, "P34816", cap_orig.verified_codes())
assert res_orig["deadline_review_status"] == "CONFIRMED"
assert res_orig["activity"]["deadline_status"] == "ORIGINAL"
assert res_orig["activity"]["end"] == "2026-12-24 23:59:59"

# 3) ID mismatch, single-side timingEndTime, and missing cusServiceId MUST all remain UNCONFIRMED!
for key in ("af_id_mismatch", "af_single_side_timing", "af_missing_cus_id"):
    cap_u = BrowserCapture.model_validate(payloads[key])
    codes_u = cap_u.verified_codes()
    res_u = evaluate_evidence(cap_u.evidence, "P34408", codes_u)
    assert res_u["deadline_review_status"] == "UNCONFIRMED", (key, res_u)
    assert "P34408" in res_u["duplicate_check"]["unconfirmed_deadline_ids"], (key, res_u)
    periods_u = check_periods([{"codes": codes_u, "periods": ["12.21-12.22", "12.21-12.22"]}], codes_u, cap_u.evidence.target)
    assert periods_u[0]["status"] == "UNCONFIRMED", (key, periods_u)

print("CROSS_LAYER_E2E_CONTRACT_OK")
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


class TestREQ2026122601CrossLayerContract(unittest.TestCase):
    def test_extension_to_frontend_to_backend_scheduled_close_e2e_contract(self) -> None:
        node = shutil.which("node")
        self.assertIsNotNone(node, "node executable is required")
        temp_js = EXT_DIR / ".acceptance_req_20261226_01.mjs"
        temp_js.write_text(NODE_PRODUCER_SCRIPT, encoding="utf-8")
        try:
            prod = subprocess.run(
                [node, str(temp_js)],
                cwd=str(EXT_DIR),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=60,
            )
        finally:
            temp_js.unlink(missing_ok=True)
        if prod.returncode != 0:
            self.fail(f"Extension producer failed:\nSTDOUT:\n{prod.stdout}\nSTDERR:\n{prod.stderr}")

        python_exe = _ensure_acceptance_python()
        env = {
            **os.environ,
            "PYTHONPATH": os.pathsep.join([str(FUNCTIONS_DIR), str(REPO_ROOT)]),
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        cons = subprocess.run(
            [python_exe, "-B", "-c", PY_CONSUMER_SCRIPT],
            input=prod.stdout,
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60,
        )
        if cons.returncode != 0:
            self.fail(f"Backend consumer contract failed:\nSTDOUT:\n{cons.stdout}\nSTDERR:\n{cons.stderr}")
        self.assertIn("CROSS_LAYER_E2E_CONTRACT_OK", cons.stdout)


if __name__ == "__main__":
    unittest.main()
