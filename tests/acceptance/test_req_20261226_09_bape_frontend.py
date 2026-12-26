"""Locked acceptance tests for REQ-20261226-09: BAPE frontend workbench, L-001/L-005/L-006/L-007 & SIT nginx."""
from __future__ import annotations

from pathlib import Path
import re
import shutil
import subprocess
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
FRONTEND_DIR = REPO_ROOT / "frontend" / "frontend"
BAPE_FRONT_DIR = FRONTEND_DIR / "src" / "brands" / "bape"
DEPLOY_DIR = REPO_ROOT / "frontend" / "deploy"

OTHER_BRAND_TOKENS = (
    "af",
    "anf",
    "hco",
    "abercrombie",
    "hollister",
    "aape",
    "rapido",
    "rituals",
    "biore",
)

REQUIRED_FILES = (
    BAPE_FRONT_DIR / "constants.ts",
    BAPE_FRONT_DIR / "types.ts",
    BAPE_FRONT_DIR / "mapping.ts",
    BAPE_FRONT_DIR / "BapeMappingForm.tsx",
    BAPE_FRONT_DIR / "api.ts",
    BAPE_FRONT_DIR / "collector.ts",
    BAPE_FRONT_DIR / "recovery.ts",
    BAPE_FRONT_DIR / "BapeResultView.tsx",
    BAPE_FRONT_DIR / "BapeLaunchPanel.tsx",
    BAPE_FRONT_DIR / "BapeTaskDetailPanel.tsx",
    BAPE_FRONT_DIR / "registration.ts",
    BAPE_FRONT_DIR / "bape-review.css",
)

VITEST_ACCEPTANCE_SOURCE = r'''import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import EmployeeTaskDetail from '../../workspace/EmployeeTaskDetail';
import { resolveDetailRegistration, resolveLaunchRegistration } from '../../workspace/appRegistry';
import {
  BAPE_APPLICATION_ID,
  BAPE_BRAND_ID,
  BAPE_EXECUTION_CONTRACT,
  BAPE_SHOP_ID,
} from './constants';
import { suggestInitialChoices, validateMappingChoices } from './mapping';
import { canCancelBapeTask, isActiveBapeTask, resolveResumeAction } from './recovery';
import { BapeReviewError, RetentionExpiredError, bapeReviewApi, selectBapeResult, sha256Hex } from './api';
import { bapeWorkbenchRegistrations } from './registration';

vi.mock('../../auth/AuthProvider.jsx', () => ({
  useAuth: () => ({ user: { employee_id: 'emp-bape-1', revision: 1, is_superadmin: false } }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('REQ-20261226-09 locked acceptance: mapping, L-001 recovery, L-005 legacy compat, L-007 Core download', () => {
  it('validates mapping choices and rejects RRP/discount/duplicate columns and PLU product_column', () => {
    const inspection = {
      sha256: 'a'.repeat(64),
      mapping_confirmation_required: true,
      sheets: [
        {
          name: '价格表',
          rows: [
            { number: 1, values: ['PLU编码', '到手价', '吊牌价(RRP)', 'SKU编码'] },
            { number: 2, values: ['0012345678901', '1299', '1599', '001234567890101'] },
          ],
        },
      ],
    };
    const initial = suggestInitialChoices(inspection);
    expect(initial.sheet).toBe('价格表');
    expect(initial.header).toBe('1');
    expect(initial.grain).toBe('PLU');
    expect(initial.code).toBe('1');
    expect(initial.price).toBe('2');

    const ok = validateMappingChoices(inspection, initial);
    expect(ok.error).toBe('');
    expect(ok.mapping).toEqual({
      sheet: '价格表',
      header_row: 1,
      code_column: 1,
      price_column: 2,
      grain: 'PLU',
    });

    // Selecting RRP column as target price MUST fail
    const badPrice = validateMappingChoices(inspection, { ...initial, price: '3' });
    expect(badPrice.error).not.toBe('');

    // PLU grain with product_column MUST fail
    const badAux = validateMappingChoices(inspection, { ...initial, product: '4' });
    expect(badAux.error).not.toBe('');
  });

  it('enforces L-001 resume state machine and L-005 legacy compatibility without launch deadlock', () => {
    const base = {
      task_id: 'a'.repeat(32),
      employee_id: 'emp-bape-1',
      brand_id: BAPE_BRAND_ID,
      application_id: BAPE_APPLICATION_ID,
      shop_id: BAPE_SHOP_ID,
      created_at: '2026-12-26T10:00:00Z',
    };

    // Legacy retired desktop / old-contract records MUST NOT deadlock new launch (L-005)
    expect(isActiveBapeTask({ ...base, state: 'QUEUED' })).toBe(false);
    expect(isActiveBapeTask({ ...base, state: 'INCOMPLETE', execution_contract: 'legacy-v1' })).toBe(false);

    // New contract inflight tasks MUST block duplicate launch and pick safe resume action (L-001)
    const prepared = { ...base, execution_contract: BAPE_EXECUTION_CONTRACT, state: 'PREPARED' };
    expect(isActiveBapeTask(prepared)).toBe(true);
    expect(resolveResumeAction(prepared)).toBe('RUN_INVENTORY');
    expect(canCancelBapeTask(prepared)).toBe(true);

    const invReady = { ...base, execution_contract: BAPE_EXECUTION_CONTRACT, state: 'INVENTORY_READY' };
    expect(isActiveBapeTask(invReady)).toBe(true);
    expect(resolveResumeAction(invReady)).toBe('SUBMIT_EXPORT');
    expect(canCancelBapeTask(invReady)).toBe(true);

    // Once EXPORT_SUBMITTING or EXPORT_SUBMITTED, NEVER re-submit export and NEVER allow cancel (L-001)
    for (const st of ['EXPORT_SUBMITTING', 'EXPORT_SUBMITTED']) {
      const submitted = { ...base, execution_contract: BAPE_EXECUTION_CONTRACT, state: st };
      expect(isActiveBapeTask(submitted)).toBe(true);
      expect(resolveResumeAction(submitted)).toBe('POLL_AND_CAPTURE');
      expect(canCancelBapeTask(submitted)).toBe(false);
    }

    // Terminal new contract tasks are not active
    for (const st of ['COMPLETED', 'EXECUTION_COMPLETED', 'FAILED', 'CANCELLED']) {
      expect(isActiveBapeTask({ ...base, execution_contract: BAPE_EXECUTION_CONTRACT, state: st })).toBe(false);
    }
  });

  it('downloads original via Core employee file authorization API with fresh Idempotency-Key and SHA-256 verification (L-007)', async () => {
    const payload = new Uint8Array([80, 75, 3, 4, 1, 2, 3, 4]);
    const digest = await sha256Hex(payload.buffer);
    const seenKeys = [];
    const seenUrls = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      seenUrls.push(url);
      if (url.includes('/access-authorizations')) {
        const hdrs = new Headers(init?.headers);
        seenKeys.push(hdrs.get('Idempotency-Key'));
        return new Response(JSON.stringify({ file_id: 'file-legacy-1', authorization_id: 'auth-1' }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/files/file-legacy-1/content')) {
        return new Response(payload, {
          status: 200,
          headers: { 'Content-Disposition': "attachment; filename*=UTF-8''bape-target.xlsx" },
        });
      }
      throw new Error('Unexpected fetch URL: ' + url);
    });

    const api = bapeReviewApi(
      { brand: 'BAPE', brand_id: BAPE_BRAND_ID, application_id: BAPE_APPLICATION_ID, shop_id: BAPE_SHOP_ID },
      new AbortController().signal,
    );
    const legacyRow = {
      task_id: 'b'.repeat(32),
      employee_id: 'emp-bape-1',
      brand_id: BAPE_BRAND_ID,
      application_id: BAPE_APPLICATION_ID,
      shop_id: BAPE_SHOP_ID,
      state: 'EXECUTION_COMPLETED',
      file_archive: {
        inputs: {
          files: [{ file_id: 'file-legacy-1', name: 'bape-target.xlsx', size: payload.byteLength, sha256: digest }],
        },
      },
    };
    const r1 = await api.downloadOriginal(legacyRow);
    const r2 = await api.downloadOriginal(legacyRow);
    expect(r1.name).toBe('bape-target.xlsx');
    expect(r1.blob.size).toBe(payload.byteLength);
    expect(seenKeys.length).toBe(2);
    expect(seenKeys[0]).not.toBe(seenKeys[1]);
    expect(seenUrls.some((u) => u.includes('/api/p4/v1/bape/'))).toBe(false);

    // Tampered content MUST throw BapeReviewError
    fetchSpy.mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/access-authorizations')) {
        return new Response(JSON.stringify({ file_id: 'file-legacy-1', authorization_id: 'auth-2' }), { status: 201 });
      }
      return new Response(new Uint8Array([80, 75, 3, 4, 9, 9, 9, 9]), { status: 200 });
    });
    await expect(api.downloadOriginal(legacyRow)).rejects.toBeInstanceOf(BapeReviewError);

    // 410 FILE_RETENTION_EXPIRED MUST throw RetentionExpiredError
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ error: { code: 'FILE_RETENTION_EXPIRED' } }), { status: 410 }),
    );
    await expect(api.downloadOriginal(legacyRow)).rejects.toBeInstanceOf(RetentionExpiredError);

    // Unsafe file_id MUST be rejected before network call
    fetchSpy.mockClear();
    const badRow = {
      ...legacyRow,
      file_archive: { inputs: { files: [{ file_id: '../evil', name: 'x.xlsx', size: 8, sha256: digest }] } },
    };
    await expect(api.downloadOriginal(badRow)).rejects.toBeInstanceOf(BapeReviewError);
    expect(fetchSpy).not.toHaveBeenCalled();

    // selectBapeResult handles legacy & pruned records
    expect(selectBapeResult({ summary: { verification_result: 'PASS' } }, true)?.verification_result).toBe('PASS');
  });

  it('registers BAPE workbench slot cleanly and blocks unauthorized detail access', () => {
    const scope = {
      brandId: BAPE_BRAND_ID,
      moduleId: 'P4',
      applicationId: BAPE_APPLICATION_ID,
      entry: 'launch',
    };
    expect(resolveLaunchRegistration(scope, bapeWorkbenchRegistrations)?.id).toBe('bape-price-review');

    const row = {
      execution_id: 'exec-bape-1',
      task_id: 'c'.repeat(32),
      brand_id: BAPE_BRAND_ID,
      application_id: BAPE_APPLICATION_ID,
      state: 'EXECUTION_COMPLETED',
      created_at: '2026-12-26T00:00:00Z',
    };
    const app = {
      application_id: BAPE_APPLICATION_ID,
      module_id: 'P4',
      name: 'BAPE 核价复查',
      actions: ['view', 'execute'],
      active: true,
      revision: 1,
    };
    expect(resolveDetailRegistration(row, app, bapeWorkbenchRegistrations)?.id).toBe('bape-price-review');

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    render(
      <EmployeeTaskDetail
        row={row}
        brands={[{ brand_id: BAPE_BRAND_ID, name: 'BAPE', status: 'ACTIVE', access_epoch: 1, revision: 1 }]}
        apps={[{ ...app, actions: [] }]}
        registrations={bapeWorkbenchRegistrations}
      />,
    );
    expect(screen.getByText('当前账号无权查看此任务。')).toBeTruthy();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
'''


class TestREQ2026122609BapeFrontend(unittest.TestCase):
    def test_required_files_isolation_theme_l006_and_sit_nginx(self) -> None:
        other_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.IGNORECASE)
        for path in REQUIRED_FILES:
            self.assertTrue(path.is_file(), f"Missing BAPE frontend file: {path.relative_to(REPO_ROOT).as_posix()}")
            text = path.read_text(encoding="utf-8")
            match = other_re.search(text)
            self.assertIsNone(
                match,
                f"Cross-brand token {match.group(0) if match else ''} leaked into {path.relative_to(REPO_ROOT).as_posix()}",
            )

        # L-006: CSS must NEVER override host light theme via @media (prefers-color-scheme: dark)
        css_text = (BAPE_FRONT_DIR / "bape-review.css").read_text(encoding="utf-8")
        self.assertNotRegex(css_text, r"@media\s*\([^)]*prefers-color-scheme\s*:\s*dark")

        # SIT Nginx selectively routes /api/p4/v1/bape/ with 66m+ body limit while keeping default /api/p4/v1/ closed
        core_sit = (DEPLOY_DIR / "core-sit.location").read_text(encoding="utf-8")
        self.assertIn("/api/p4/v1/bape/", core_sit)
        self.assertRegex(core_sit, r"client_max_body_size\s+(?:6[6-9]|[7-9]\d|\d{3,})m")
        self.assertRegex(core_sit, r"location\s+\^~\s+/api/p4/v1/\s*\{\s*return\s+503;")

        ops_portal = (DEPLOY_DIR / "ops-portal").read_text(encoding="utf-8")
        self.assertIn("BAPE_SIT_SERVICE", ops_portal)

    def test_locked_vitest_acceptance_when_node_modules_present(self) -> None:
        if not (FRONTEND_DIR / "node_modules").is_dir():
            return
        pnpm = shutil.which("pnpm")
        if not pnpm:
            return
        temp_test = BAPE_FRONT_DIR / ".acceptance_req_20261226_09.test.tsx"
        temp_test.write_text(VITEST_ACCEPTANCE_SOURCE, encoding="utf-8")
        try:
            proc = subprocess.run(
                [
                    pnpm,
                    "exec",
                    "vitest",
                    "run",
                    "src/brands/bape/.acceptance_req_20261226_09.test.tsx",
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
                f"Locked REQ-20261226-09 Vitest acceptance suite failed (exit {proc.returncode}):\n"
                f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
            )


if __name__ == "__main__":
    unittest.main()
