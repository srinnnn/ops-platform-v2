"""Locked acceptance tests for REQ-20261225-09: AF/HCO frontend workbench, Req A/B, and SIT nginx."""
from __future__ import annotations

from pathlib import Path
import re
import shutil
import subprocess
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
FRONTEND_DIR = REPO_ROOT / "frontend" / "frontend"
AF_HCO_FRONT_DIR = FRONTEND_DIR / "src" / "brands" / "af-hco"
DEPLOY_DIR = REPO_ROOT / "frontend" / "deploy"

OTHER_BRAND_TOKENS = (
    "bape",
    "aape",
    "rapido",
    "rituals",
    "biore",
)

REQUIRED_FILES = (
    AF_HCO_FRONT_DIR / "constants.ts",
    AF_HCO_FRONT_DIR / "missingCodes.ts",
    AF_HCO_FRONT_DIR / "CopyMissingCodesButton.tsx",
    AF_HCO_FRONT_DIR / "DeadlineBadge.tsx",
    AF_HCO_FRONT_DIR / "api.ts",
    AF_HCO_FRONT_DIR / "recovery.ts",
    AF_HCO_FRONT_DIR / "AfHcoLaunchPanel.tsx",
    AF_HCO_FRONT_DIR / "AfHcoTaskDetailPanel.tsx",
    AF_HCO_FRONT_DIR / "registration.ts",
    AF_HCO_FRONT_DIR / "af-hco-review.css",
)

VITEST_ACCEPTANCE_SOURCE = r'''import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import EmployeeTaskDetail from '../../workspace/EmployeeTaskDetail';
import {
  AF_BRAND_ID,
  AF_HCO_APPLICATION_ID,
  HCO_BRAND_ID,
} from './constants';
import {
  copyTextWithClipboard,
  evaluateSheetCopyState,
  formatMissingProductCodes,
} from './missingCodes';
import CopyMissingCodesButton from './CopyMissingCodesButton';
import DeadlineBadge from './DeadlineBadge';
import { afHcoWorkbenchRegistrations } from './registration';
import { resolveDetailRegistration, resolveLaunchRegistration } from '../../workspace/appRegistry';

vi.mock('../../auth/AuthProvider.jsx', () => ({
  useAuth: () => ({ user: { employee_id: 'emp-ops-1', revision: 1, is_superadmin: false } }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('REQ-20261225-09 locked acceptance: Req B copy missing KIC codes', () => {
  it('preserves leading zeros and original order with newline separation and handles 5000+ codes', () => {
    const sample = ['00123456', '00007777', '90881122'];
    expect(formatMissingProductCodes(sample)).toBe('00123456\n00007777\n90881122');

    const bulk = Array.from({ length: 5005 }, (_, i) => String(i).padStart(8, '0'));
    const bulkState = evaluateSheetCopyState({ missing_in_activity: bulk, complete: true, truncated: false });
    expect(bulkState.canCopy).toBe(true);
    expect(bulkState.count).toBe(5005);
    const lines = bulkState.text.split('\n');
    expect(lines.length).toBe(5005);
    expect(lines[0]).toBe('00000000');
    expect(lines[5004]).toBe('00005004');
  });

  it('disables copy cleanly for empty, incomplete, truncated, and 180d DETAIL_PRUNED states', () => {
    const emptyState = evaluateSheetCopyState({ missing_in_activity: [], complete: true, truncated: false });
    expect(emptyState.canCopy).toBe(false);
    expect(emptyState.disabledReason).toContain('无缺少');

    const incompleteState = evaluateSheetCopyState({ missing_in_activity: ['00123456'], complete: false, truncated: false });
    expect(incompleteState.canCopy).toBe(false);
    expect(incompleteState.disabledReason).toBeTruthy();

    const truncatedState = evaluateSheetCopyState({ missing_in_activity: ['00123456'], complete: true, truncated: true });
    expect(truncatedState.canCopy).toBe(false);
    expect(truncatedState.disabledReason).toBeTruthy();

    const prunedState = evaluateSheetCopyState(
      { missing_in_activity: ['00123456'], complete: true, truncated: false },
      { retentionState: 'DETAIL_PRUNED' },
    );
    expect(prunedState.canCopy).toBe(false);
    expect(prunedState.disabledReason).toContain('180');
  });

  it('copies only the target sheet codes with zero network calls and falls back cleanly on clipboard rejection', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const writes: string[] = [];
    const okClipboard = { writeText: vi.fn(async (v: string) => { writes.push(v); }) };

    render(
      <div>
        <CopyMissingCodesButton
          sheetName="男装主会场"
          missingCodes={['00123456', '00007777']}
          complete={true}
          truncated={false}
          clipboard={okClipboard}
        />
        <CopyMissingCodesButton
          sheetName="女装主会场"
          missingCodes={['00999888']}
          complete={true}
          truncated={false}
          clipboard={okClipboard}
        />
      </div>,
    );

    const buttons = screen.getAllByRole('button', { name: /复制活动中缺少的商品编号/ });
    expect(buttons.length).toBe(2);
    fireEvent.click(buttons[0]);

    await waitFor(() => {
      expect(writes).toEqual(['00123456\n00007777']);
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await screen.findByText(/已复制\s*2\s*个/)).toBeTruthy();

    // Clipboard error -> must NOT falsely claim success, must show alert + fallback textarea
    cleanup();
    const failClipboard = { writeText: vi.fn(async () => { throw new Error('NotAllowedError'); }) };
    const directRes = await copyTextWithClipboard('00123456', failClipboard);
    expect(directRes.ok).toBe(false);

    render(
      <CopyMissingCodesButton
        sheetName="男装主会场"
        missingCodes={['00123456', '00007777']}
        complete={true}
        truncated={false}
        clipboard={failClipboard}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /复制活动中缺少的商品编号/ }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    const fallbackBox = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(fallbackBox.value).toBe('00123456\n00007777');
  });
});

describe('REQ-20261225-09 locked acceptance: Req A timed-close display & legacy compatibility', () => {
  it('renders struck-through original end + confirmed timing end, UNCONFIRMED warning, and legacy record cleanly', () => {
    // 1) Confirmed scheduled close
    const { container } = render(
      <DeadlineBadge
        end="2026-12-22 23:59:59"
        originalEnd="2026-12-24 23:59:59"
        timingEnd="2026-12-22 23:59:59"
        deadlineStatus="SCHEDULED_CLOSE_CONFIRMED"
      />,
    );
    const strike = container.querySelector('s, del');
    expect(strike).toBeTruthy();
    expect(strike?.textContent).toContain('2026-12-24 23:59:59');
    expect(container.textContent).toContain('2026-12-22 23:59:59');

    // 2) UNCONFIRMED deadline -> explicit 待核实 and unconfirmed IDs
    cleanup();
    render(
      <DeadlineBadge
        end="2026-12-24 23:59:59"
        originalEnd="2026-12-24 23:59:59"
        deadlineStatus="UNCONFIRMED"
        unconfirmedIds={['P34998']}
      />,
    );
    expect(screen.getByText(/待核实/)).toBeTruthy();
    expect(screen.getByText(/P34998/)).toBeTruthy();

    // 3) Legacy record without deadlineStatus/originalEnd/timingEnd
    cleanup();
    const legacy = render(<DeadlineBadge end="2026-12-24 23:59:59" />);
    expect(legacy.container.textContent).toContain('2026-12-24 23:59:59');
    expect(legacy.container.querySelector('s, del')).toBeNull();
  });
});

describe('REQ-20261225-09 locked acceptance: slot registration scope & permission gating', () => {
  it('matches only AF/HCO p4-anf-hco-review scopes and keeps denied users blocked in EmployeeTaskDetail', () => {
    const afScope = { brandId: AF_BRAND_ID, moduleId: 'P4', applicationId: AF_HCO_APPLICATION_ID, entry: 'ANF_BROWSER_REVIEW' };
    const hcoScope = { brandId: HCO_BRAND_ID, moduleId: 'P4', applicationId: AF_HCO_APPLICATION_ID, entry: 'ANF_BROWSER_REVIEW' };
    const otherBrandScope = { brandId: 'other-brand-id', moduleId: 'P4', applicationId: AF_HCO_APPLICATION_ID, entry: 'ANF_BROWSER_REVIEW' };

    expect(resolveLaunchRegistration(afScope, afHcoWorkbenchRegistrations)?.id).toBe('af-hco-review');
    expect(resolveLaunchRegistration(hcoScope, afHcoWorkbenchRegistrations)?.id).toBe('af-hco-review');
    expect(resolveLaunchRegistration(otherBrandScope, afHcoWorkbenchRegistrations)).toBeNull();

    const row = {
      execution_id: 'exec-af-1',
      task_id: 'task-af-1',
      brand_id: AF_BRAND_ID,
      application_id: AF_HCO_APPLICATION_ID,
      state: 'EXECUTION_COMPLETED',
      created_at: '2026-12-25T00:00:00Z',
    };
    const app = {
      application_id: AF_HCO_APPLICATION_ID,
      module_id: 'P4',
      name: 'AF/HCO 活动复查',
      actions: ['view', 'execute'],
      active: true,
      revision: 1,
    };
    expect(resolveDetailRegistration(row, app, afHcoWorkbenchRegistrations)?.id).toBe('af-hco-review');

    // Denied user must NEVER mount AfHcoTaskDetailPanel or hit P4 API
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    render(
      <EmployeeTaskDetail
        row={row}
        brands={[{ brand_id: AF_BRAND_ID, name: 'AF', status: 'ACTIVE', access_epoch: 1, revision: 1 }]}
        apps={[{ ...app, actions: [] }]}
        registrations={afHcoWorkbenchRegistrations}
      />,
    );
    expect(screen.getByText('当前账号无权查看此任务。')).toBeTruthy();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
'''


class TestREQ2026122509AfHcoFrontend(unittest.TestCase):
    def test_required_files_isolation_and_sit_nginx_selective_routing(self) -> None:
        other_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.IGNORECASE)
        for path in REQUIRED_FILES:
            self.assertTrue(path.is_file(), f"Missing AF/HCO frontend file: {path.relative_to(REPO_ROOT).as_posix()}")
            match = other_re.search(path.read_text(encoding="utf-8"))
            self.assertIsNone(
                match,
                f"Cross-brand token {match.group(0) if match else ''} leaked into {path.relative_to(REPO_ROOT).as_posix()}",
            )

        # Verify SIT Nginx selectively enables AF/HCO routes while keeping default /api/p4/v1/ closed
        core_sit = (DEPLOY_DIR / "core-sit.location").read_text(encoding="utf-8")
        self.assertIn("/api/p4/v1/anf/", core_sit)
        self.assertIn("/api/p4/v1/pilot-shops", core_sit)
        self.assertIn("/api/p4/v1/tasks", core_sit)
        self.assertRegex(core_sit, r"client_max_body_size\s+2[1-9]m")
        self.assertRegex(core_sit, r"location\s+\^~\s+/api/p4/v1/\s*\{\s*return\s+503;")

        ops_portal = (DEPLOY_DIR / "ops-portal").read_text(encoding="utf-8")
        self.assertIn("AF_HCO_SIT_SERVICE", ops_portal)

    def test_locked_vitest_acceptance_when_node_modules_present(self) -> None:
        if not (FRONTEND_DIR / "node_modules").is_dir():
            return
        pnpm = shutil.which("pnpm")
        if not pnpm:
            return
        temp_test = AF_HCO_FRONT_DIR / ".acceptance_req_20261225_09.test.tsx"
        temp_test.write_text(VITEST_ACCEPTANCE_SOURCE, encoding="utf-8")
        try:
            proc = subprocess.run(
                [
                    pnpm,
                    "exec",
                    "vitest",
                    "run",
                    "src/brands/af-hco/.acceptance_req_20261225_09.test.tsx",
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
                f"Locked REQ-20261225-09 Vitest acceptance suite failed (exit {proc.returncode}):\n"
                f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
            )


if __name__ == "__main__":
    unittest.main()
