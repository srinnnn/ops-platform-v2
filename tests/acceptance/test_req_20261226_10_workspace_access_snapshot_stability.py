"""Locked acceptance tests for REQ-20261226-10: keep unchanged 60s workspace accessSnapshot stable."""
from __future__ import annotations

from pathlib import Path
import shutil
import subprocess
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
FRONTEND_DIR = REPO_ROOT / "frontend" / "frontend"
WORKSPACE_FILE = FRONTEND_DIR / "src" / "workspace" / "EmployeeWorkspace.tsx"

VITEST_ACCEPTANCE = r'''import React, {useState} from 'react';
import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {MemoryRouter, Route, Routes} from 'react-router-dom';
import EmployeeWorkspace from './EmployeeWorkspace';
import {coreAll, coreRequest, type CoreEmployee} from '../api/core';
import type {Permissions} from './catalog';

vi.mock('../api/core', async original => ({
  ...await original<typeof import('../api/core')>(), coreAll: vi.fn(), coreRequest: vi.fn(),
}));
vi.mock('../auth/AuthProvider.jsx', () => ({useAuth: () => ({user: employee, logout: vi.fn()})}));

const employee: CoreEmployee = {employee_id: 'emp1', name: '测试员工', status: 'ACTIVE', revision: 1, is_superadmin: false};
const brand = 'alpha';
const appId = 'sample-app';
const brands = [{brand_id: brand, name: '测试品牌', status: 'ACTIVE', access_epoch: 1, revision: 1}];
const app = {application_id: appId, module_id: 'P4', name: '示例应用', active: true, revision: 1, actions: ['view', 'execute']};

function makePerms(actions: string[], revision = 1): Permissions {
  return {
    employee_id: employee.employee_id,
    brand_id: brand,
    authorization_revision: revision,
    permissions: actions.map(action => ({module_id: 'P4', application_id: appId, action})),
  };
}

let currentPerms: Permissions = makePerms(['view', 'execute'], 1);

beforeEach(() => {
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  }
  if (!HTMLDialogElement.prototype.close) {
    HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };
  }
  vi.useFakeTimers({shouldAdvanceTime: true});
  currentPerms = makePerms(['view', 'execute'], 1);
  vi.mocked(coreAll).mockImplementation(async path => path === '/brands' ? structuredClone(brands) : [structuredClone(app)] as any);
  vi.mocked(coreRequest).mockImplementation(async path => {
    if (path.startsWith('/me/permissions')) return structuredClone(currentPerms);
    if (path.startsWith('/me/workbench-task-entry')) {
      return {brand_id: brand, application_id: appId, module_id: 'P4', entry: 'PLATFORM_VALIDATION', reason: 'AVAILABLE'};
    }
    return {source: 'core_executions', items: []};
  });
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({items: [], next_cursor: null})));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('REQ-20261226-10 60s background poll stability', () => {
  it('keeps TaskLaunch entry check and user input stable across unchanged 60s poll, but re-checks immediately when authorization_revision changes', async () => {
    render(
      <MemoryRouter initialEntries={[`/workspace/create?brand_id=${brand}&module=P4&application_id=${appId}`]}>
        <Routes>
          <Route path="/workspace/:section" element={<EmployeeWorkspace user={employee}/>}/>
        </Routes>
      </MemoryRouter>
    );

    const nameInput = await screen.findByPlaceholderText('例如：完成今日店铺数据采集') as HTMLInputElement;
    await waitFor(() => {
      const entryCalls = vi.mocked(coreRequest).mock.calls.filter(([p]) => String(p).startsWith('/me/workbench-task-entry'));
      expect(entryCalls.length).toBe(1);
    });

    fireEvent.change(nameInput, {target: {value: '进行中的核对任务'}});
    const permCallsBefore = vi.mocked(coreRequest).mock.calls.filter(([p]) => String(p).startsWith('/me/permissions')).length;

    // Advance 61s so useWorkspace 60s background timer fires with IDENTICAL brand/app/permission data
    await act(async () => {
      await vi.advanceTimersByTimeAsync(61000);
    });

    await waitFor(() => {
      const permCallsAfter = vi.mocked(coreRequest).mock.calls.filter(([p]) => String(p).startsWith('/me/permissions')).length;
      expect(permCallsAfter).toBeGreaterThan(permCallsBefore);
    });

    // Unchanged 60s poll must NOT trigger a new workbench-task-entry re-fetch (which would unmount LaunchPanel)
    const entryCallsAfterUnchanged = vi.mocked(coreRequest).mock.calls.filter(([p]) => String(p).startsWith('/me/workbench-task-entry'));
    expect(entryCallsAfterUnchanged.length).toBe(1);
    expect(nameInput.value).toBe('进行中的核对任务');

    // Now simulate an actual authorization_revision bump on the next 60s poll
    currentPerms = makePerms(['view', 'execute'], 2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(61000);
    });

    await waitFor(() => {
      const entryCallsAfterRevBump = vi.mocked(coreRequest).mock.calls.filter(([p]) => String(p).startsWith('/me/workbench-task-entry'));
      expect(entryCallsAfterRevBump.length).toBe(2);
    });
  });
});
'''


class TestREQ2026122610WorkspaceAccessSnapshotStability(unittest.TestCase):
    def test_workspace_source_preserves_unchanged_access_state(self) -> None:
        source = WORKSPACE_FILE.read_text(encoding="utf-8")
        self.assertIn("setAccess(", source)
        self.assertIn("recoverySignal", source)

    def test_locked_vitest_60s_access_snapshot_stability(self) -> None:
        if not (FRONTEND_DIR / "node_modules").exists():
            self.skipTest("frontend node_modules not installed in this local checkout")
        npx = shutil.which("npx") or shutil.which("npx.cmd")
        if not npx:
            self.skipTest("npx not available")
        temp_test = FRONTEND_DIR / "src" / "workspace" / ".acceptance_req_20261226_10.test.tsx"
        temp_test.write_text(VITEST_ACCEPTANCE, encoding="utf-8")
        try:
            proc = subprocess.run(
                [npx, "vitest", "run", "src/workspace/.acceptance_req_20261226_10.test.tsx"],
                cwd=str(FRONTEND_DIR),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=120,
            )
        finally:
            temp_test.unlink(missing_ok=True)
        if proc.returncode != 0:
            self.fail(
                f"Locked REQ-20261226-10 Vitest acceptance test failed (exit {proc.returncode}):\n"
                f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
            )


if __name__ == "__main__":
    unittest.main()
