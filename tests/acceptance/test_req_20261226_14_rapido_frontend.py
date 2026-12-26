"""Locked acceptance tests for REQ-20261226-14: RAPIDO 5-in-1 frontend workbench, L-001/L-005/L-006/L-007 & SIT nginx."""
from __future__ import annotations

from pathlib import Path
import re
import shutil
import subprocess
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
FRONTEND_DIR = REPO_ROOT / "frontend" / "frontend"
RAPIDO_FRONT_DIR = FRONTEND_DIR / "src" / "brands" / "rapido"
DEPLOY_DIR = REPO_ROOT / "frontend" / "deploy"

OTHER_BRAND_TOKENS = (
    "af",
    "anf",
    "hco",
    "abercrombie",
    "hollister",
    "bape",
    "aape",
    "rituals",
    "biore",
)

REQUIRED_FILES = (
    RAPIDO_FRONT_DIR / "constants.ts",
    RAPIDO_FRONT_DIR / "types.ts",
    RAPIDO_FRONT_DIR / "api.ts",
    RAPIDO_FRONT_DIR / "collector.ts",
    RAPIDO_FRONT_DIR / "recovery.ts",
    RAPIDO_FRONT_DIR / "RapidoExcelPanels.tsx",
    RAPIDO_FRONT_DIR / "RapidoCouponPanel.tsx",
    RAPIDO_FRONT_DIR / "RapidoPromotionPanel.tsx",
    RAPIDO_FRONT_DIR / "RapidoResultView.tsx",
    RAPIDO_FRONT_DIR / "RapidoLaunchPanel.tsx",
    RAPIDO_FRONT_DIR / "RapidoTaskDetailPanel.tsx",
    RAPIDO_FRONT_DIR / "registration.ts",
    RAPIDO_FRONT_DIR / "rapido-review.css",
)

VITEST_ACCEPTANCE_SOURCE = r'''import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import EmployeeTaskDetail from '../../workspace/EmployeeTaskDetail';
import { resolveDetailRegistration, resolveLaunchRegistration } from '../../workspace/appRegistry';
import {
  RAPIDO_APPLICATION_ID,
  RAPIDO_BRAND_ID,
  RAPIDO_EXECUTION_CONTRACT,
  RAPIDO_EXTENSION_NAMESPACE,
  RAPIDO_SHOP_ID,
} from './constants';
import {
  canCancelRapidoTask,
  clearIdempotencyKey,
  getOrCreateIdempotencyKey,
  isActiveRapidoTask,
} from './recovery';
import {
  RapidoReviewError,
  RetentionExpiredError,
  downloadCoreEmployeeFile,
  selectRapidoResult,
  sha256Hex,
} from './api';
import { rapidoWorkbenchRegistrations } from './registration';

vi.mock('../../auth/AuthProvider.jsx', () => ({
  useAuth: () => ({ user: { employee_id: 'emp-rapido-1', revision: 1, is_superadmin: false } }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe('REQ-20261226-14 locked acceptance: slot registration, L-001/L-005 recovery, L-007 Core download & auth', () => {
  it('registers RAPIDO workbench launch & detail slots without touching appRegistry', () => {
    const launch = resolveLaunchRegistration(
      {
        brandId: RAPIDO_BRAND_ID,
        moduleId: 'P4',
        applicationId: RAPIDO_APPLICATION_ID,
        entry: 'P4_COLLECTOR_REVIEW',
      },
      rapidoWorkbenchRegistrations,
    );
    expect(launch?.id).toBe(RAPIDO_EXTENSION_NAMESPACE);
    expect(launch?.LaunchPanel).toBeTruthy();

    const other = resolveLaunchRegistration(
      {
        brandId: '00000000000000000000000000000000',
        moduleId: 'P4',
        applicationId: RAPIDO_APPLICATION_ID,
        entry: 'P4_COLLECTOR_REVIEW',
      },
      rapidoWorkbenchRegistrations,
    );
    expect(other).toBeNull();
  });

  it('enforces L-005 legacy isolation and L-001 cancel/idempotency rules', () => {
    // Legacy contract task never blocks new unified extension workflow
    expect(isActiveRapidoTask({ state: 'PREPARED', operation: 'coupon', execution_contract: 'rapido-legacy-v1' })).toBe(false);
    expect(isActiveRapidoTask({ state: 'RUNNING', operation: 'coupon' })).toBe(false);

    // New contract non-terminal coupon / promotion_review tasks are active
    expect(isActiveRapidoTask({ state: 'PREPARED', operation: 'coupon', execution_contract: RAPIDO_EXECUTION_CONTRACT })).toBe(true);
    expect(isActiveRapidoTask({ state: 'REVIEWING', operation: 'coupon', execution_contract: RAPIDO_EXECUTION_CONTRACT })).toBe(true);
    expect(isActiveRapidoTask({ state: 'PREPARED', operation: 'promotion_review', execution_contract: RAPIDO_EXECUTION_CONTRACT })).toBe(true);
    expect(isActiveRapidoTask({ state: 'COMPLETED', operation: 'coupon', execution_contract: RAPIDO_EXECUTION_CONTRACT })).toBe(false);
    expect(isActiveRapidoTask({ state: 'CANCELLED', operation: 'coupon', execution_contract: RAPIDO_EXECUTION_CONTRACT })).toBe(false);

    // Cancel allowed ONLY in PREPARED state
    expect(canCancelRapidoTask({ state: 'PREPARED', operation: 'coupon', execution_contract: RAPIDO_EXECUTION_CONTRACT })).toBe(true);
    expect(canCancelRapidoTask({ state: 'REVIEWING', operation: 'coupon', execution_contract: RAPIDO_EXECUTION_CONTRACT })).toBe(false);
    expect(canCancelRapidoTask({ state: 'COMPLETED', operation: 'coupon', execution_contract: RAPIDO_EXECUTION_CONTRACT })).toBe(false);

    // Persistent idempotency key per scope/fingerprint
    const k1 = getOrCreateIdempotencyKey('emp-rapido-1', 'coupon', 'fp-1');
    const k2 = getOrCreateIdempotencyKey('emp-rapido-1', 'coupon', 'fp-1');
    expect(k1).toBe(k2);
    expect(k1.length).toBeGreaterThanOrEqual(8);
    clearIdempotencyKey('emp-rapido-1', 'coupon', 'fp-1');
    const k3 = getOrCreateIdempotencyKey('emp-rapido-1', 'coupon', 'fp-1');
    expect(k3).not.toBe(k1);
  });

  it('enforces L-007 Core employee file authorization download with size & SHA-256 verification and 410 retention error', async () => {
    const payload = new Uint8Array([80, 75, 3, 4, 1, 2, 3, 4]);
    const digest = await sha256Hex(payload);
    document.cookie = 'ops_csrf=test-csrf-token';

    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith('/access-authorizations')) {
        return new Response(
          JSON.stringify({ file_id: 'f-1', authorization_id: 'auth-1' }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/files/f-1/content')) {
        return new Response(payload, { status: 200 });
      }
      throw new Error('Unexpected fetch: ' + url);
    });

    const blob = await downloadCoreEmployeeFile({
      brandId: RAPIDO_BRAND_ID,
      fileId: 'f-1',
      expectedSize: payload.byteLength,
      expectedSha256: digest,
    });
    expect(blob.size).toBe(payload.byteLength);
    expect(calls[0]).toContain('/api/core/v1/files/f-1/access-authorizations');
    expect(calls[1]).toContain('/api/core/v1/files/f-1/content');

    // Mismatched SHA-256 must reject
    await expect(
      downloadCoreEmployeeFile({
        brandId: RAPIDO_BRAND_ID,
        fileId: 'f-1',
        expectedSize: payload.byteLength,
        expectedSha256: '0'.repeat(64),
      }),
    ).rejects.toThrow(RapidoReviewError);

    // 410 FILE_RETENTION_EXPIRED maps to RetentionExpiredError
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 'FILE_RETENTION_EXPIRED' }), { status: 410 }),
    );
    await expect(
      downloadCoreEmployeeFile({
        brandId: RAPIDO_BRAND_ID,
        fileId: 'f-expired',
        expectedSize: 10,
        expectedSha256: digest,
      }),
    ).rejects.toThrow(RetentionExpiredError);
  });

  it('selects result across new & legacy task shapes and blocks unauthorized employee detail reads with zero fetches', () => {
    expect(selectRapidoResult({ review_result: { counts: { 一致: 2 } } })).toEqual({ counts: { 一致: 2 } });
    expect(selectRapidoResult({ result: { counts: { 一致: 3 } } })).toEqual({ counts: { 一致: 3 } });

    const app = {
      application_id: RAPIDO_APPLICATION_ID,
      module_id: 'P4',
      name: 'RAPIDO 商品复核',
      actions: ['view', 'execute', 'file.upload'],
      active: true,
      revision: 1,
    };
    const row = {
      execution_id: 'exec-rapido-1',
      task_id: 'a'.repeat(32),
      brand_id: RAPIDO_BRAND_ID,
      module_id: 'P4',
      application_id: RAPIDO_APPLICATION_ID,
      shop_id: RAPIDO_SHOP_ID,
      state: 'COMPLETED',
      created_at: '2026-12-26T00:00:00Z',
      updated_at: '2026-12-26T00:01:00Z',
      revision: 1,
    };
    expect(resolveDetailRegistration(row, app, rapidoWorkbenchRegistrations)?.id).toBe(RAPIDO_EXTENSION_NAMESPACE);

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    render(
      <EmployeeTaskDetail
        row={row}
        brands={[{ brand_id: RAPIDO_BRAND_ID, name: 'RAPIDO', status: 'ACTIVE', access_epoch: 1, revision: 1 }]}
        apps={[{ ...app, actions: [] }]}
        registrations={rapidoWorkbenchRegistrations}
      />,
    );
    expect(screen.getByText('当前账号无权查看此任务。')).toBeTruthy();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
'''


class TestREQ2026122614RapidoFrontend(unittest.TestCase):
    def test_required_files_isolation_theme_l006_and_sit_nginx(self) -> None:
        other_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.IGNORECASE)
        for path in REQUIRED_FILES:
            self.assertTrue(path.is_file(), f"Missing RAPIDO frontend file: {path.relative_to(REPO_ROOT).as_posix()}")
            text = path.read_text(encoding="utf-8")
            match = other_re.search(text)
            self.assertIsNone(
                match,
                f"Cross-brand token {match.group(0) if match else ''} leaked into {path.relative_to(REPO_ROOT).as_posix()}",
            )

        # L-006: CSS must NEVER override host light theme via @media (prefers-color-scheme: dark)
        css_text = (RAPIDO_FRONT_DIR / "rapido-review.css").read_text(encoding="utf-8")
        self.assertNotRegex(css_text, r"@media\s*\([^)]*prefers-color-scheme\s*:\s*dark")

        # SIT Nginx selectively routes /api/p4/v1/rapido/ with >= 32m body limit while keeping default /api/p4/v1/ closed
        core_sit = (DEPLOY_DIR / "core-sit.location").read_text(encoding="utf-8")
        self.assertIn("/api/p4/v1/rapido/", core_sit)
        self.assertRegex(core_sit, r"client_max_body_size\s+(?:3[2-9]|[4-9]\d|\d{3,})m")
        self.assertRegex(core_sit, r"location\s+\^~\s+/api/p4/v1/\s*\{\s*return\s+503;")

        ops_portal = (DEPLOY_DIR / "ops-portal").read_text(encoding="utf-8")
        self.assertIn("RAPIDO_SIT_SERVICE", ops_portal)

    def test_locked_vitest_acceptance_when_node_modules_present(self) -> None:
        if not (FRONTEND_DIR / "node_modules").is_dir():
            return
        pnpm = shutil.which("pnpm")
        if not pnpm:
            return
        temp_test = RAPIDO_FRONT_DIR / ".acceptance_req_20261226_14.test.tsx"
        temp_test.write_text(VITEST_ACCEPTANCE_SOURCE, encoding="utf-8")
        try:
            proc = subprocess.run(
                [
                    pnpm,
                    "exec",
                    "vitest",
                    "run",
                    "src/brands/rapido/.acceptance_req_20261226_14.test.tsx",
                ],
                cwd=str(FRONTEND_DIR),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=180,
            )
        finally:
            temp_test.unlink(missing_ok=True)
        if proc.returncode != 0:
            self.fail(
                f"Locked REQ-20261226-14 Vitest acceptance suite failed (exit {proc.returncode}):\n"
                f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
            )


if __name__ == "__main__":
    unittest.main()
