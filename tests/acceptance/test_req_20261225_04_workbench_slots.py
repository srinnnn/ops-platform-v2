"""Acceptance tests for REQ-20261225-04: zero-brand frontend workbench slot registry."""
from __future__ import annotations

from pathlib import Path
import re
import shutil
import subprocess
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
FRONTEND_DIR = REPO_ROOT / "frontend" / "frontend"
WORKSPACE_DIR = FRONTEND_DIR / "src" / "workspace"

APP_REGISTRY = WORKSPACE_DIR / "appRegistry.ts"
APP_REGISTRY_TEST = WORKSPACE_DIR / "appRegistry.test.tsx"
TASK_LAUNCH = WORKSPACE_DIR / "TaskLaunch.tsx"
TASK_DETAIL = WORKSPACE_DIR / "EmployeeTaskDetail.tsx"

FORBIDDEN_BRAND_TOKENS = (
    "anf",
    "abercrombie",
    "hco",
    "hollister",
    "bape",
    "aape",
    "rapido",
    "rituals",
    "biore",
)

FORBIDDEN_CORPORATE_LITERALS = (
    "rscsiyu-sit.baozun.com",
    "10.90.2.10",
    "rsc-1zu-ops-p1-data.sit.svc.cluster.local",
)

VITEST_ACCEPTANCE_SOURCE = r'''import React, { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { coreAll, coreRequest } from '../api/core';
import EmployeeTaskDetail from './EmployeeTaskDetail';
import TaskLaunch from './TaskLaunch';
import {
  defaultWorkbenchRegistrations,
  resolveDetailRegistration,
  resolveLaunchRegistration,
  type WorkbenchAppRegistration,
} from './appRegistry';

vi.mock('../auth/AuthProvider.jsx', () => ({
  useAuth: () => ({ user: { employee_id: 'emp-owner', revision: 1, is_superadmin: false } }),
}));
vi.mock('../api/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/core')>()),
  coreAll: vi.fn(),
  coreRequest: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(coreAll).mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const brandA = { brand_id: 'brand-a', name: '品牌甲', status: 'ACTIVE', access_epoch: 1, revision: 1 };
const brandB = { brand_id: 'brand-b', name: '品牌乙', status: 'ACTIVE', access_epoch: 1, revision: 1 };
const appReview = {
  application_id: 'p4-demo-review',
  module_id: 'P4',
  name: '示例复查',
  actions: ['view', 'execute', 'file.upload'],
  active: true,
  revision: 2,
};

describe('REQ-20261225-04 locked workbench slot acceptance', () => {
  it('keeps defaultWorkbenchRegistrations empty and rejects duplicate or ambiguous registrations', () => {
    expect(defaultWorkbenchRegistrations).toEqual([]);
    expect(Object.isFrozen(defaultWorkbenchRegistrations)).toBe(true);

    const DummyLaunch = () => <div>dummy</div>;
    const reg1: WorkbenchAppRegistration = {
      id: 'demo-one',
      matchEntry: (s) => s.entry === 'PAIRED_REVIEW',
      LaunchPanel: DummyLaunch,
    };
    const reg2: WorkbenchAppRegistration = {
      id: 'demo-two',
      matchEntry: (s) => s.entry === 'PAIRED_REVIEW',
      LaunchPanel: DummyLaunch,
    };
    const dupId: WorkbenchAppRegistration = {
      id: 'demo-one',
      matchEntry: () => false,
      LaunchPanel: DummyLaunch,
    };
    const scope = { brandId: 'brand-a', moduleId: 'P4', applicationId: 'p4-demo-review', entry: 'PAIRED_REVIEW' };

    expect(resolveLaunchRegistration(scope, [])).toBeNull();
    expect(resolveLaunchRegistration(scope, [reg1])).toBe(reg1);
    expect(() => resolveLaunchRegistration(scope, [reg1, reg2])).toThrow();
    expect(() => resolveLaunchRegistration(scope, [reg1, dupId])).toThrow();
  });

  it('mounts registered LaunchPanel for AVAILABLE entry, resets state across brands, and still rejects unregistered entries', async () => {
    const StatefulLaunchPanel = ({ brandId, entry }: { brandId: string; entry: string }) => {
      const [note, setNote] = useState('');
      return (
        <div data-testid="custom-launch">
          <span>{`${brandId}:${entry}`}</span>
          <input aria-label="槽位草稿" value={note} onChange={(e) => setNote(e.target.value)} />
        </div>
      );
    };

    const regs: WorkbenchAppRegistration[] = [
      {
        id: 'paired-demo',
        matchEntry: (s) => s.entry === 'PAIRED_REVIEW' && s.moduleId === 'P4',
        LaunchPanel: StatefulLaunchPanel,
      },
    ];

    vi.mocked(coreRequest).mockImplementation(async (url: string) => {
      if (url.includes('brand_id=brand-a')) {
        return { brand_id: 'brand-a', module_id: 'P4', application_id: 'p4-demo-review', entry: 'PAIRED_REVIEW', reason: 'AVAILABLE' };
      }
      return { brand_id: 'brand-b', module_id: 'P4', application_id: 'p4-demo-review', entry: 'PAIRED_REVIEW', reason: 'AVAILABLE' };
    });

    const { rerender } = render(
      <MemoryRouter initialEntries={['/workspace/create?brand_id=brand-a&module=P4&application_id=p4-demo-review']}>
        <TaskLaunch brand="brand-a" apps={[appReview]} employee="emp-owner" registrations={regs} />
      </MemoryRouter>,
    );

    expect(await screen.findByText('brand-a:PAIRED_REVIEW')).toBeTruthy();
    const input = screen.getByLabelText('槽位草稿') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'brand-a-secret' } });
    expect(input.value).toBe('brand-a-secret');

    // Switching brand must unmount/remount LaunchPanel with fresh state (no cross-brand state leak)
    rerender(
      <MemoryRouter initialEntries={['/workspace/create?brand_id=brand-b&module=P4&application_id=p4-demo-review']}>
        <TaskLaunch brand="brand-b" apps={[appReview]} employee="emp-owner" registrations={regs} />
      </MemoryRouter>,
    );
    expect(await screen.findByText('brand-b:PAIRED_REVIEW')).toBeTruthy();
    expect((screen.getByLabelText('槽位草稿') as HTMLInputElement).value).toBe('');

    // Unregistered entry must still fail closed with alert
    cleanup();
    vi.mocked(coreRequest).mockResolvedValue({
      brand_id: 'brand-a',
      module_id: 'P4',
      application_id: 'p4-demo-review',
      entry: 'UNREGISTERED_ENTRY',
      reason: 'AVAILABLE',
    });
    render(
      <MemoryRouter initialEntries={['/workspace/create?brand_id=brand-a&module=P4&application_id=p4-demo-review']}>
        <TaskLaunch brand="brand-a" apps={[appReview]} employee="emp-owner" registrations={regs} />
      </MemoryRouter>,
    );
    expect((await screen.findByRole('alert')).textContent).toContain('暂时无法核对应用状态');
    expect(screen.queryByTestId('custom-launch')).toBeNull();
  });

  it('mounts registered TaskDetailPanel only after view authorization passes', async () => {
    const mounted = vi.fn();
    const CustomDetail = ({ row }: { row: { task_id: string } }) => {
      mounted(row.task_id);
      return <div data-testid="custom-detail">{`detail:${row.task_id}`}</div>;
    };
    const regs: WorkbenchAppRegistration[] = [
      {
        id: 'detail-demo',
        matchTask: (_row, app) => app.application_id === 'p4-demo-review',
        TaskDetailPanel: CustomDetail,
      },
    ];
    const row = {
      execution_id: 'exec-1',
      task_id: 'task-1',
      brand_id: 'brand-a',
      application_id: 'p4-demo-review',
      state: 'EXECUTION_COMPLETED',
      created_at: '2026-12-25T00:00:00Z',
    };

    // Denied user: must NOT mount TaskDetailPanel
    render(
      <EmployeeTaskDetail
        row={row}
        brands={[brandA, brandB]}
        apps={[{ ...appReview, actions: [] }]}
        registrations={regs}
      />,
    );
    expect(screen.getByText('当前账号无权查看此任务。')).toBeTruthy();
    expect(screen.queryByTestId('custom-detail')).toBeNull();
    expect(mounted).not.toHaveBeenCalled();

    // Authorized user: mounts TaskDetailPanel
    cleanup();
    expect(resolveDetailRegistration(row, appReview, regs)).toBe(regs[0]);
    render(
      <EmployeeTaskDetail
        row={row}
        brands={[brandA, brandB]}
        apps={[appReview]}
        registrations={regs}
      />,
    );
    expect(await screen.findByTestId('custom-detail')).toBeTruthy();
    expect(screen.getByText('detail:task-1')).toBeTruthy();
    expect(mounted).toHaveBeenCalledWith('task-1');
  });
});
'''


class TestReq2026122504WorkbenchSlots(unittest.TestCase):
    def test_registry_files_exist_zero_brand_and_default_empty(self) -> None:
        brand_re = re.compile(r"\b(?:" + "|".join(FORBIDDEN_BRAND_TOKENS) + r")\b", re.IGNORECASE)
        for path in (APP_REGISTRY, APP_REGISTRY_TEST, TASK_LAUNCH, TASK_DETAIL):
            self.assertTrue(path.is_file(), f"Missing required file: {path.relative_to(REPO_ROOT)}")
            src = path.read_text(encoding="utf-8")
            self.assertIsNone(
                brand_re.search(src),
                f"Brand keyword leaked into {path.relative_to(REPO_ROOT)}",
            )
            for literal in FORBIDDEN_CORPORATE_LITERALS:
                self.assertNotIn(literal, src, f"Hardcoded host '{literal}' in {path.relative_to(REPO_ROOT)}")

        reg_src = APP_REGISTRY.read_text(encoding="utf-8")
        for symbol in (
            "WorkbenchEntryScope",
            "WorkbenchLaunchContext",
            "WorkbenchDetailContext",
            "WorkbenchAppRegistration",
            "defaultWorkbenchRegistrations",
            "resolveLaunchRegistration",
            "resolveDetailRegistration",
        ):
            self.assertIn(symbol, reg_src, f"Missing required export '{symbol}' in appRegistry.ts")
        self.assertRegex(
            reg_src,
            r"defaultWorkbenchRegistrations[^=]*=\s*(?:Object\.freeze\(\s*\[\s*\]\s*\)|\[\s*\])",
            "defaultWorkbenchRegistrations must default to an empty list on main",
        )

    def test_task_launch_and_detail_delegate_to_registry(self) -> None:
        launch_src = TASK_LAUNCH.read_text(encoding="utf-8")
        detail_src = TASK_DETAIL.read_text(encoding="utf-8")

        self.assertIn("resolveLaunchRegistration", launch_src)
        self.assertIn("defaultWorkbenchRegistrations", launch_src)
        self.assertIn("resolveDetailRegistration", detail_src)
        self.assertIn("defaultWorkbenchRegistrations", detail_src)

    def test_locked_frontend_vitest_acceptance_when_node_modules_present(self) -> None:
        if not (FRONTEND_DIR / "node_modules").is_dir():
            return
        pnpm = shutil.which("pnpm")
        if not pnpm:
            return
        temp_test = WORKSPACE_DIR / ".acceptance_req_20261225_04.test.tsx"
        temp_test.write_text(VITEST_ACCEPTANCE_SOURCE, encoding="utf-8")
        try:
            proc = subprocess.run(
                [
                    pnpm,
                    "exec",
                    "vitest",
                    "run",
                    "src/workspace/.acceptance_req_20261225_04.test.tsx",
                    "src/workspace/appRegistry.test.tsx",
                    "src/workspace/TaskLaunch.test.tsx",
                    "src/workspace/EmployeeTaskDetail.test.tsx",
                ],
                cwd=str(FRONTEND_DIR),
                capture_output=True,
                text=True,
            )
        finally:
            temp_test.unlink(missing_ok=True)
        if proc.returncode != 0:
            self.fail(
                f"Locked frontend workbench slot Vitest suite failed (exit {proc.returncode}).\n"
                f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
            )


if __name__ == "__main__":
    unittest.main()
