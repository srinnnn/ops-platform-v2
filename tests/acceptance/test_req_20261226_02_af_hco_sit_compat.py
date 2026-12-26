"""Locked acceptance tests for REQ-20261226-02: AF/HCO SIT legacy compatibility, recovery, download integrity & theme."""
from __future__ import annotations

from pathlib import Path
import re
import shutil
import subprocess
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
FRONTEND_DIR = REPO_ROOT / "frontend" / "frontend"
AF_HCO_FRONT_DIR = FRONTEND_DIR / "src" / "brands" / "af-hco"

VITEST_ACCEPTANCE_SOURCE = r'''import { webcrypto } from 'node:crypto';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import EmployeeTaskDetail from '../../workspace/EmployeeTaskDetail';
import { AF_BRAND_ID, AF_HCO_APPLICATION_ID, HCO_BRAND_ID, scopeFor } from './constants';
import { afHcoWorkbenchRegistrations } from './registration';
import { reviewApi } from './api';
import { runReview } from './recovery';

vi.mock('../../auth/AuthProvider.jsx', () => ({
  useAuth: () => ({ user: { employee_id: 'jm042403', revision: 1, is_superadmin: false } }),
}));

const afScope = scopeFor(AF_BRAND_ID);
const hcoScope = scopeFor(HCO_BRAND_ID);
const owner = 'jm042403';
const monitor = { message: vi.fn(), onStop: vi.fn() };

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('navigator', {
    locks: { request: (_: string, _options: object, work: (lock: object) => unknown) => work({}) },
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderDetail(brandId: string, state: string, taskId: string, executionId: string) {
  const scope = scopeFor(brandId);
  const row = {
    ...scope,
    task_id: taskId,
    execution_id: executionId,
    state,
    created_at: '2026-12-22T10:19:10Z',
  };
  const app = {
    application_id: AF_HCO_APPLICATION_ID,
    module_id: 'P4',
    name: '活动复查',
    active: true,
    revision: 1,
    actions: ['view', 'file.download'],
  };
  const brand = {
    brand_id: brandId,
    name: brandId === AF_BRAND_ID ? 'Abercrombie & Fitch' : 'Hollister',
    status: 'ACTIVE',
    access_epoch: 1,
    revision: 1,
  };
  return render(
    <EmployeeTaskDetail
      row={row}
      apps={[app]}
      brands={[brand]}
      registrations={afHcoWorkbenchRegistrations}
    />,
  );
}

describe('REQ-20261226-02 locked acceptance: legacy history recovery & L-001 safety', () => {
  it('allows new review creation when history only contains legacy af-hco-review-v1 completed/draft/desktop tasks', async () => {
    const legacyItems = [
      {
        ...afScope,
        task_id: 'legacy-browser-done-1',
        employee_id: owner,
        state: 'INCOMPLETE',
        preparation_state: 'FROZEN',
        execution_device: 'browser',
        execution_contract: 'af-hco-review-v1',
        execution_id: 'exec-1',
        browser_job: {
          preparation_id: 'legacy-browser-done-1',
          activity_id: 'P34596',
          preview_sha256: 'a'.repeat(64),
          brand: 'ANF',
          task_name: 'P34596',
          execution_id: 'exec-1',
          status: 'COMPLETED',
          stage: 'COMPLETED',
          read: 653,
          total: 653,
        },
      },
      {
        ...afScope,
        task_id: 'legacy-browser-done-2',
        employee_id: owner,
        state: 'AWAITING_ORIGINAL',
        preparation_state: 'DRAFT',
        execution_contract: 'af-hco-review-v1',
        browser_job: {
          preparation_id: 'legacy-browser-done-2',
          activity_id: 'P33660',
          preview_sha256: 'b'.repeat(64),
          brand: 'ANF',
          task_name: 'AF 活动复查 P33660',
          status: 'COMPLETED',
          stage: 'COMPLETED',
          read: 5091,
          total: 5091,
        },
      },
      {
        ...afScope,
        task_id: 'legacy-draft-1',
        employee_id: owner,
        state: 'AWAITING_ORIGINAL',
        preparation_state: 'DRAFT',
        execution_contract: 'af-hco-review-v1',
      },
      {
        ...afScope,
        task_id: 'legacy-desktop-queued',
        employee_id: owner,
        state: 'QUEUED',
        preparation_state: 'FROZEN',
        execution_contract: 'af-hco-review-v1',
      },
      {
        ...afScope,
        task_id: 'legacy-no-contract-desktop',
        employee_id: owner,
        state: 'QUEUED',
      },
    ];
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ items: legacyItems, next_cursor: null }),
    );
    const outcome = await runReview(reviewApi(afScope, new AbortController().signal), owner, monitor);
    expect(outcome).toEqual({ kind: 'ready' });
  });

  it('blocks new creation when a legacy browser job is still QUEUED/RUNNING or when paired-review-v1 has active records', async () => {
    // 1) Legacy browser job still RUNNING -> must NOT be ready
    const legacyRunning = {
      ...afScope,
      task_id: 'legacy-browser-running',
      employee_id: owner,
      state: 'INCOMPLETE',
      preparation_state: 'FROZEN',
      execution_device: 'browser',
      execution_contract: 'af-hco-review-v1',
      execution_id: 'exec-run',
      browser_job: {
        preparation_id: 'legacy-browser-running',
        activity_id: 'P34596',
        preview_sha256: 'a'.repeat(64),
        brand: 'ANF',
        task_name: 'P34596',
        execution_id: 'exec-run',
        status: 'RUNNING',
        stage: 'READ',
        read: 100,
        total: 653,
      },
    };
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ items: [legacyRunning], next_cursor: null }))
      .mockResolvedValueOnce(Response.json(legacyRunning));
    await expect(
      runReview(reviewApi(afScope, new AbortController().signal), owner, monitor),
    ).rejects.toThrow();

    // 2) Two new paired-review-v1 drafts/active tasks -> must strictly report multi-active error (L-001)
    vi.restoreAllMocks();
    const pairedDrafts = [
      { ...afScope, task_id: 'new-1', employee_id: owner, state: 'AWAITING_ORIGINAL', execution_contract: 'paired-review-v1' },
      { ...afScope, task_id: 'new-2', employee_id: owner, state: 'FROZEN', execution_contract: 'paired-review-v1' },
    ];
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ items: pairedDrafts, next_cursor: null }),
    );
    await expect(
      runReview(reviewApi(afScope, new AbortController().signal), owner, monitor),
    ).rejects.toThrow(/多条在途记录/);
  });
});

describe('REQ-20261226-02 locked acceptance: legacy detail display, Req B copy & download integrity', () => {
  it('enables Req B copy for legacy completed browser tasks (P34596 & HCO) with zero network requests', async () => {
    const taskPayload = {
      ...afScope,
      task_id: 'p34596-task',
      employee_id: owner,
      state: 'INCOMPLETE',
      execution_contract: 'af-hco-review-v1',
      execution_device: 'browser',
      execution_id: 'exec-p34596',
      browser_job: {
        preparation_id: 'p34596-task',
        activity_id: 'P34596',
        preview_sha256: 'c'.repeat(64),
        brand: 'ANF',
        task_name: 'P34596',
        execution_id: 'exec-p34596',
        status: 'COMPLETED',
        stage: 'COMPLETED',
        read: 653,
        total: 653,
      },
      result: {
        activity_id: 'P34596',
        total: 653,
        sheets: [
          {
            sheet_name: '资料表',
            status: 'MISMATCH',
            matched_count: 303,
            missing_in_activity: ['000123', 'KIC_104-26000-00016-900'],
            extra_in_activity: [],
            file_duplicate_count: 0,
          },
        ],
      },
    };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(taskPayload));
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', {
      locks: { request: (_: string, _options: object, work: (lock: object) => unknown) => work({}) },
      clipboard: { writeText },
    });

    renderDetail(AF_BRAND_ID, 'EXECUTION_COMPLETED', 'p34596-task', 'exec-p34596');
    const copyBtn = await screen.findByRole<HTMLButtonElement>('button', { name: /复制活动中缺少的商品编号/ });
    expect(copyBtn.disabled).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(copyBtn);
    expect(await screen.findByText('已复制 2 个商品编号')).toBeTruthy();
    expect(writeText).toHaveBeenCalledExactlyOnceWith('000123\nKIC_104-26000-00016-900');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps Req B copy disabled when legacy browser task is incomplete/cancelled or new contract state is INCOMPLETE', async () => {
    const partialLegacy = {
      ...hcoScope,
      task_id: 'hco-partial',
      employee_id: owner,
      state: 'INCOMPLETE',
      execution_contract: 'af-hco-review-v1',
      execution_device: 'browser',
      execution_id: 'exec-partial',
      browser_job: {
        preparation_id: 'hco-partial',
        activity_id: 'P33659',
        preview_sha256: 'd'.repeat(64),
        brand: 'HCO',
        task_name: 'HCO部分完成',
        execution_id: 'exec-partial',
        status: 'COMPLETED',
        stage: 'COMPLETED',
        read: 100,
        total: 653,
      },
      result: {
        activity_id: 'P33659',
        total: 653,
        sheets: [{ sheet_name: '资料表', status: 'MISMATCH', missing_in_activity: ['0001'] }],
      },
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(partialLegacy));
    renderDetail(HCO_BRAND_ID, 'EXECUTION_COMPLETED', 'hco-partial', 'exec-partial');
    const btn1 = await screen.findByRole<HTMLButtonElement>('button', { name: /复制活动中缺少的商品编号/ });
    expect(btn1.disabled).toBe(true);

    cleanup();
    const newIncomplete = {
      ...afScope,
      task_id: 'new-incomplete',
      employee_id: owner,
      state: 'INCOMPLETE',
      execution_contract: 'paired-review-v1',
      execution_device: 'browser',
      execution_id: 'exec-new-inc',
      browser_job: {
        preparation_id: 'new-incomplete',
        activity_id: 'P34596',
        preview_sha256: 'e'.repeat(64),
        brand: 'ANF',
        task_name: '新契约异常',
        execution_id: 'exec-new-inc',
        status: 'COMPLETED',
        stage: 'COMPLETED',
        read: 10,
        total: 10,
      },
      result: {
        activity_id: 'P34596',
        total: 10,
        sheets: [{ sheet_name: '资料表', status: 'MISMATCH', missing_in_activity: ['0001'] }],
      },
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(newIncomplete));
    renderDetail(AF_BRAND_ID, 'EXECUTION_COMPLETED', 'new-incomplete', 'exec-new-inc');
    const btn2 = await screen.findByRole<HTMLButtonElement>('button', { name: /复制活动中缺少的商品编号/ });
    expect(btn2.disabled).toBe(true);
  });

  it('prefers legacy desktop review_result over summary-only result and enforces archive completeness', async () => {
    const legacyDesktop = {
      ...afScope,
      task_id: 'desktop-done',
      employee_id: owner,
      state: 'ARCHIVE_PENDING',
      execution_contract: 'af-hco-review-v1',
      execution_id: 'exec-desktop',
      result: {
        outcome: 'FAIL',
        complete: true,
        output_sha256: 'f'.repeat(64),
        output_size: 79934,
      },
      review_result: {
        complete: true,
        outcome: 'FAIL',
        products: {
          complete: true,
          truncated: false,
          sheets_total: 1,
          sheets: [
            {
              sheet_name: 'Sheet2',
              status: 'MISMATCH',
              matched_count: 151,
              file_duplicate_count: 0,
              missing_in_activity: { total: 1, items: ['KIC_152-6257-00186-430'], truncated: false },
              extra_in_activity: { total: 4940, items: ['X1'], truncated: true },
            },
          ],
        },
        labels: { status: 'CLEAR', conflicts_total: 0, complete: true, truncated: false },
      },
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(legacyDesktop));
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', {
      locks: { request: (_: string, _options: object, work: (lock: object) => unknown) => work({}) },
      clipboard: { writeText },
    });

    renderDetail(AF_BRAND_ID, 'EXECUTION_COMPLETED', 'desktop-done', 'exec-desktop');
    expect(await screen.findByText(/Sheet2/)).toBeTruthy();
    expect(screen.getByText(/活动标签冲突 0 处/)).toBeTruthy();
    const copyBtn = screen.getByRole<HTMLButtonElement>('button', { name: /复制活动中缺少的商品编号/ });
    expect(copyBtn.disabled).toBe(false);
    fireEvent.click(copyBtn);
    await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith('KIC_152-6257-00186-430'));
  });

  it('verifies legacy file_archive.inputs.files size and SHA-256 on original download and rejects tampered payload', async () => {
    const rawBytes = new TextEncoder().encode('real-xlsx-bytes');
    const digestBuf = await webcrypto.subtle.digest('SHA-256', rawBytes);
    const expectedSha = Array.from(new Uint8Array(digestBuf), b => b.toString(16).padStart(2, '0')).join('');
    const legacyArchiveTask = {
      ...afScope,
      task_id: 'legacy-archive-dl',
      employee_id: owner,
      state: 'INCOMPLETE',
      execution_contract: 'af-hco-review-v1',
      execution_id: 'exec-dl',
      file_archive: {
        inputs: {
          state: 'VERIFIED',
          files: [{ name: '原表模板.xlsx', size: rawBytes.byteLength, sha256: expectedSha }],
        },
      },
    };

    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL() { return 'blob:ok'; }
      static revokeObjectURL() {}
    });

    // Tampered response with wrong content (same length -> SHA-256 mismatch) must be rejected!
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(legacyArchiveTask))
      .mockResolvedValueOnce(new Response('FAKE-xlsx-bytes'));
    renderDetail(AF_BRAND_ID, 'EXECUTION_COMPLETED', 'legacy-archive-dl', 'exec-dl');
    fireEvent.click(await screen.findByRole('button', { name: /下载原表/ }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(clickSpy).not.toHaveBeenCalled();

    // Exact matching bytes must succeed!
    cleanup();
    vi.restoreAllMocks();
    const clickOk = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(legacyArchiveTask))
      .mockResolvedValueOnce(new Response(rawBytes));
    renderDetail(AF_BRAND_ID, 'EXECUTION_COMPLETED', 'legacy-archive-dl', 'exec-dl');
    fireEvent.click(await screen.findByRole('button', { name: /下载原表/ }));
    await waitFor(() => expect(clickOk).toHaveBeenCalledOnce());
  });
});
'''


class TestREQ2026122602AfHcoSitCompat(unittest.TestCase):
    def test_css_follows_host_theme_without_os_prefers_color_scheme_override(self) -> None:
        css_path = AF_HCO_FRONT_DIR / "af-hco-review.css"
        css_text = css_path.read_text(encoding="utf-8")
        self.assertIsNone(
            re.search(r"@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)", css_text, re.IGNORECASE),
            "af-hco-review.css must not override light-mode Portal variables via @media (prefers-color-scheme: dark)",
        )
        self.assertIn("data-theme", css_text, "af-hco-review.css should scope dark overrides to host data-theme")

    def test_locked_vitest_sit_compat_acceptance(self) -> None:
        if not (FRONTEND_DIR / "node_modules").is_dir():
            return
        pnpm = shutil.which("pnpm")
        if not pnpm:
            return
        temp_test = AF_HCO_FRONT_DIR / ".acceptance_req_20261226_02.test.tsx"
        temp_test.write_text(VITEST_ACCEPTANCE_SOURCE, encoding="utf-8")
        try:
            proc = subprocess.run(
                [
                    pnpm,
                    "exec",
                    "vitest",
                    "run",
                    "src/brands/af-hco/.acceptance_req_20261226_02.test.tsx",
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
                f"Locked REQ-20261226-02 Vitest acceptance suite failed (exit {proc.returncode}):\n"
                f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
            )


if __name__ == "__main__":
    unittest.main()
