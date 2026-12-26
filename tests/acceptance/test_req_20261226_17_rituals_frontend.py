"""Locked acceptance tests for REQ-20261226-17: Rituals frontend workbench, L-001/L-005/L-006/L-007/L-009 & SIT nginx."""
from __future__ import annotations

from pathlib import Path
import re
import shutil
import subprocess
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
FRONTEND_DIR = REPO_ROOT / "frontend" / "frontend"
RITUALS_FRONT_DIR = FRONTEND_DIR / "src" / "brands" / "rituals"
DEPLOY_DIR = REPO_ROOT / "frontend" / "deploy"

OTHER_BRAND_TOKENS = (
    "af",
    "anf",
    "hco",
    "abercrombie",
    "hollister",
    "bape",
    "aape",
    "rapido",
    "biore",
)

REQUIRED_FILES = (
    RITUALS_FRONT_DIR / "constants.ts",
    RITUALS_FRONT_DIR / "types.ts",
    RITUALS_FRONT_DIR / "standard.ts",
    RITUALS_FRONT_DIR / "recovery.ts",
    RITUALS_FRONT_DIR / "api.ts",
    RITUALS_FRONT_DIR / "collector.ts",
    RITUALS_FRONT_DIR / "RitualsStandardForm.tsx",
    RITUALS_FRONT_DIR / "RitualsResultView.tsx",
    RITUALS_FRONT_DIR / "RitualsLaunchPanel.tsx",
    RITUALS_FRONT_DIR / "RitualsTaskDetailPanel.tsx",
    RITUALS_FRONT_DIR / "registration.ts",
    RITUALS_FRONT_DIR / "rituals-review.css",
)

VITEST_ACCEPTANCE_SOURCE = r'''import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import EmployeeTaskDetail from '../../workspace/EmployeeTaskDetail';
import { resolveDetailRegistration, resolveLaunchRegistration } from '../../workspace/appRegistry';
import {
  RITUALS_APPLICATION_ID,
  RITUALS_BRAND_ID,
  RITUALS_EXECUTION_CONTRACT,
  RITUALS_EXTENSION_NAMESPACE,
  RITUALS_SHOP_ID,
  isRitualsScope,
} from './constants';
import { buildConfirmationReview, formatMinorYuan, parseDecimalFen, validateBatchId } from './standard';
import { canCancelRitualsTask, isActiveRitualsTask, resolveRitualsResumeAction } from './recovery';
import { RetentionExpiredError, RitualsReviewError, ritualsReviewApi, selectRitualsResult, sha256Hex } from './api';
import { describePauseMessage } from './collector';
import { ritualsWorkbenchRegistrations } from './registration';

vi.mock('../../auth/AuthProvider.jsx', () => ({
  useAuth: () => ({ user: { employee_id: 'emp-rituals-1', revision: 1, is_superadmin: false } }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('REQ-20261226-17 locked acceptance: standard confirmation, L-001/L-005/L-007 & auth boundary', () => {
  it('parses decimal prices accurately and validates PDF standard confirmation rules', () => {
    expect(isRitualsScope(RITUALS_BRAND_ID, RITUALS_APPLICATION_ID)).toBe(true);
    expect(RITUALS_EXTENSION_NAMESPACE).toBe('rituals-price-audit');
    expect(parseDecimalFen('185')).toBe(18500);
    expect(parseDecimalFen('185.5')).toBe(18550);
    expect(parseDecimalFen('0.05')).toBe(5);
    expect(parseDecimalFen('185.555')).toBeNull();
    expect(parseDecimalFen('-10')).toBeNull();
    expect(formatMinorYuan(18550)).toBe('185.50');
    expect(validateBatchId('20261226-LAUNCH')).toBe('');
    expect(validateBatchId('bad batch')).not.toBe('');

    const sha = 'a'.repeat(64);
    const docs = [
      {
        sha256: sha,
        name: 'launch.pdf',
        page_count: 2,
        selected_pages: [1, 2],
        page_reviews: [
          { page: 1, text_chars: 120, image_count: 0, candidate_count: 1, reasons: [] },
          { page: 2, text_chars: 0, image_count: 1, candidate_count: 0, reasons: ['TEXT_UNAVAILABLE_MANUAL_REVIEW_REQUIRED'] },
        ],
      },
    ];
    const row = {
      code: '1105678',
      name: 'Sakura Cream',
      specification: '200ml',
      price_minor: 18500,
      currency: 'CNY' as const,
      price_field: 'base_sale_price' as const,
      channels: ['mini_program', 'wechat_shop'] as ('mini_program' | 'wechat_shop')[],
      source_regions: [{ document_sha256: sha, page: 1, bbox: [0.1, 0.1, 0.9, 0.2] as [number, number, number, number], text: '1105678 185.00', method: 'text' as const }],
      confirmation_note: '已核对',
    };

    // Missing image page review note MUST block
    const missingNote = buildConfirmationReview({
      batchId: '20261226-LAUNCH',
      documents: docs,
      selectedPages: { [sha]: [1, 2] },
      scopeAttested: { [sha]: true },
      reviewedPages: { [sha]: [1, 2] },
      pageNotes: { [sha]: { '1': '已查看' } },
      candidateCodes: ['1105678'],
      decisions: { '1105678': { kind: 'include', row } },
    });
    expect(missingNote.error).not.toBe('');

    // Missing candidate code decision MUST block
    const missingCode = buildConfirmationReview({
      batchId: '20261226-LAUNCH',
      documents: docs,
      selectedPages: { [sha]: [1, 2] },
      scopeAttested: { [sha]: true },
      reviewedPages: { [sha]: [1, 2] },
      pageNotes: { [sha]: { '1': '已查看', '2': '图片页已人工核对无新增款号' } },
      candidateCodes: ['1105678', '1105679'],
      decisions: { '1105678': { kind: 'include', row } },
    });
    expect(missingCode.error).not.toBe('');

    // Complete confirmation succeeds
    const valid = buildConfirmationReview({
      batchId: '20261226-LAUNCH',
      documents: docs,
      selectedPages: { [sha]: [1, 2] },
      scopeAttested: { [sha]: true },
      reviewedPages: { [sha]: [1, 2] },
      pageNotes: { [sha]: { '1': '已查看', '2': '图片页已人工核对无新增款号' } },
      candidateCodes: ['1105678', '1105679'],
      decisions: {
        '1105678': { kind: 'include', row },
        '1105679': { kind: 'exclude', reason: '非本期上新' },
      },
    });
    expect(valid.error).toBe('');
    expect(valid.review?.rows).toHaveLength(1);
    expect(valid.review?.excluded_codes).toEqual({ '1105679': '非本期上新' });
  });

  it('enforces L-001 recovery & cancellation lock and L-005 legacy task compatibility', () => {
    const base = {
      task_id: 'b'.repeat(32),
      employee_id: 'emp-rituals-1',
      brand_id: RITUALS_BRAND_ID,
      application_id: RITUALS_APPLICATION_ID,
      shop_id: RITUALS_SHOP_ID,
      created_at: '2026-12-26T10:00:00Z',
    };

    // Legacy tasks must NOT deadlock new launch (L-005)
    expect(isActiveRitualsTask({ ...base, state: 'QUEUED' })).toBe(false);
    expect(isActiveRitualsTask({ ...base, state: 'INCOMPLETE', execution_contract: 'legacy-v1' })).toBe(false);

    // New contract PREPARED -> active, cancellable, COLLECT
    const prepared = { ...base, execution_contract: RITUALS_EXECUTION_CONTRACT, state: 'PREPARED' };
    expect(isActiveRitualsTask(prepared)).toBe(true);
    expect(canCancelRitualsTask(prepared)).toBe(true);
    expect(resolveRitualsResumeAction(prepared)).toBe('COLLECT');

    // COLLECTING -> active, NOT cancellable, WAIT_COLLECTING (L-001)
    const collecting = { ...base, execution_contract: RITUALS_EXECUTION_CONTRACT, state: 'COLLECTING' };
    expect(isActiveRitualsTask(collecting)).toBe(true);
    expect(canCancelRitualsTask(collecting)).toBe(false);
    expect(resolveRitualsResumeAction(collecting)).toBe('WAIT_COLLECTING');

    // PAUSED without result -> active, cancellable, RETRY_AFTER_PAUSE
    const paused = { ...base, execution_contract: RITUALS_EXECUTION_CONTRACT, state: 'PAUSED' };
    expect(isActiveRitualsTask(paused)).toBe(true);
    expect(canCancelRitualsTask(paused)).toBe(true);
    expect(resolveRitualsResumeAction(paused)).toBe('RETRY_AFTER_PAUSE');

    // Pause description preserves sanitized reason
    const msg = describePauseMessage({ channel: 'wechat_shop', reason: 'ACCESS', stage: 'products', issue: 'FORBIDDEN' });
    expect(msg).toMatch(/微信小店/);
  });

  it('enforces L-007 Core employee file download integrity and 180d retention expiry handling', async () => {
    document.cookie = 'ops_csrf=test-csrf-token; path=/';
    const contentBytes = new TextEncoder().encode('%PDF-1.4 sample');
    const goodHash = await sha256Hex(contentBytes.buffer);
    const badHash = '0'.repeat(64);

    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('/access-authorizations')) {
        return Response.json({ file_id: 'file-ok', authorization_id: 'auth-1' }, { status: 200 });
      }
      if (url.includes('/content')) {
        return new Response(contentBytes, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }));

    const api = ritualsReviewApi({ employee: 'emp-rituals-1', brandId: RITUALS_BRAND_ID });
    const downloaded = await api.downloadArchivedFile({
      file_id: 'file-ok',
      name: 'launch.pdf',
      size: contentBytes.byteLength,
      sha256: goodHash,
    });
    expect(downloaded.byteLength).toBe(contentBytes.byteLength);
    expect(calls.some(u => u.includes('/api/core/v1/files/file-ok/access-authorizations'))).toBe(true);

    // Tampered hash MUST throw RitualsReviewError
    await expect(
      api.downloadArchivedFile({
        file_id: 'file-ok',
        name: 'launch.pdf',
        size: contentBytes.byteLength,
        sha256: badHash,
      }),
    ).rejects.toBeInstanceOf(RitualsReviewError);

    // 410 FILE_RETENTION_EXPIRED -> RetentionExpiredError
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'FILE_RETENTION_EXPIRED' }, { status: 410 })));
    await expect(
      api.downloadArchivedFile({
        file_id: 'file-old',
        name: 'old.pdf',
        size: 100,
        sha256: goodHash,
      }),
    ).rejects.toBeInstanceOf(RetentionExpiredError);

    // Pruned task retains permanent summary via selectRitualsResult
    const summary = selectRitualsResult(
      {
        task_id: 'c'.repeat(32),
        state: 'COMPLETED',
        review_outcome: 'PASS',
        retention_state: 'DETAIL_PRUNED',
        result: { status: 'PASS', total: 2, counts: { PASS: 2, FAIL: 0, INCOMPLETE: 0 }, rows: [] },
      },
      true,
    );
    expect(summary?.status).toBe('PASS');
  });

  it('registers launch & detail slots and blocks unauthorized users before any P4 request', () => {
    const launchReg = resolveLaunchRegistration(
      { brandId: RITUALS_BRAND_ID, moduleId: 'P4', applicationId: RITUALS_APPLICATION_ID, entry: 'RITUALS_REVIEW' },
      ritualsWorkbenchRegistrations,
    );
    expect(launchReg?.id).toBeTruthy();

    const row = {
      execution_id: 'exec-1',
      task_id: 'd'.repeat(32),
      brand_id: RITUALS_BRAND_ID,
      module_id: 'P4',
      application_id: RITUALS_APPLICATION_ID,
      state: 'COMPLETED',
      created_at: '2026-12-26T10:00:00Z',
    } as any;
    const app = {
      application_id: RITUALS_APPLICATION_ID,
      module_id: 'P4',
      name: 'Rituals 上新核价',
      active: true,
      revision: 1,
      actions: ['view'],
    };
    const detailReg = resolveDetailRegistration(row, app, ritualsWorkbenchRegistrations);
    expect(detailReg?.id).toBeTruthy();

    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    render(
      <EmployeeTaskDetail
        row={row}
        brands={[{ brand_id: RITUALS_BRAND_ID, name: 'Rituals', status: 'ACTIVE', access_epoch: 1, revision: 1 }]}
        apps={[{ ...app, actions: [] }]}
        registrations={ritualsWorkbenchRegistrations}
      />,
    );
    expect(screen.getByText('当前账号无权查看此任务。')).toBeTruthy();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
'''


class TestREQ2026122617RitualsFrontend(unittest.TestCase):
    def test_required_files_isolation_theme_l006_l009_and_sit_nginx(self) -> None:
        other_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.IGNORECASE)
        for path in REQUIRED_FILES:
            self.assertTrue(path.is_file(), f"Missing Rituals frontend file: {path.relative_to(REPO_ROOT).as_posix()}")
            text = path.read_text(encoding="utf-8")
            match = other_re.search(text)
            self.assertIsNone(
                match,
                f"Cross-brand token {match.group(0) if match else ''} leaked into {path.relative_to(REPO_ROOT).as_posix()}",
            )

        # L-006: CSS must NEVER override host light theme via @media (prefers-color-scheme: dark)
        css_text = (RITUALS_FRONT_DIR / "rituals-review.css").read_text(encoding="utf-8")
        self.assertNotRegex(css_text, r"@media\s*\([^)]*prefers-color-scheme\s*:\s*dark")

        # L-009: EmployeeWorkspace keeps defaultWorkbenchRegistrations merged with ritualsWorkbenchRegistrations
        ws_text = (FRONTEND_DIR / "src" / "workspace" / "EmployeeWorkspace.tsx").read_text(encoding="utf-8")
        self.assertIn("ritualsWorkbenchRegistrations", ws_text)
        self.assertIn("defaultWorkbenchRegistrations", ws_text)

        # SIT Nginx selectively routes /api/p4/v1/rituals/ with 30m+ body limit & 120s+ timeout while keeping default /api/p4/v1/ closed
        core_sit = (DEPLOY_DIR / "core-sit.location").read_text(encoding="utf-8")
        self.assertIn("/api/p4/v1/rituals/", core_sit)
        self.assertRegex(core_sit, r"client_max_body_size\s+(?:[3-9]\d|\d{3,})m")
        self.assertRegex(core_sit, r"proxy_read_timeout\s+(?:1[2-9]\d|[2-9]\d\d|\d{4,})s")
        self.assertRegex(core_sit, r"location\s+\^~\s+/api/p4/v1/\s*\{\s*return\s+503;")

        ops_portal = (DEPLOY_DIR / "ops-portal").read_text(encoding="utf-8")
        self.assertIn("RITUALS_SIT_SERVICE", ops_portal)

    def test_locked_vitest_acceptance_when_node_modules_present(self) -> None:
        if not (FRONTEND_DIR / "node_modules").is_dir():
            return
        pnpm = shutil.which("pnpm")
        if not pnpm:
            return
        temp_test = RITUALS_FRONT_DIR / ".acceptance_req_20261226_17.test.tsx"
        temp_test.write_text(VITEST_ACCEPTANCE_SOURCE, encoding="utf-8")
        try:
            proc = subprocess.run(
                [
                    pnpm,
                    "exec",
                    "vitest",
                    "run",
                    "src/brands/rituals/.acceptance_req_20261226_17.test.tsx",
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
                f"Locked REQ-20261226-17 Vitest acceptance suite failed (exit {proc.returncode}):\n"
                f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
            )


if __name__ == "__main__":
    unittest.main()
