"""Locked acceptance tests for REQ-20261226-03: AF/HCO Core employee original download (legacy + 180d)."""
from __future__ import annotations

from pathlib import Path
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

vi.mock('../../auth/AuthProvider.jsx', () => ({
  useAuth: () => ({ user: { employee_id: 'jm042403', revision: 1, is_superadmin: false } }),
}));

const owner = 'jm042403';

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  document.cookie = '__Host-ops-core-csrf=csrf-token-test';
});

afterEach(() => {
  cleanup();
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

async function shaHex(bytes: Uint8Array) {
  const buf = await webcrypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
}

describe('REQ-20261226-03 Core employee original download', () => {
  it('downloads legacy af-hco-review-v1 archived file via Core access-authorizations + content with SHA-256 check', async () => {
    const rawBytes = new TextEncoder().encode('PK-fake-xlsx-content-for-p34596');
    const digest = await shaHex(rawBytes);
    const fileId = 'ac6649cc4476edec8636b2abb937bef2';
    const task = {
      ...scopeFor(AF_BRAND_ID),
      task_id: '65b7077f43df4e87aeec8cea1460deb1',
      employee_id: owner,
      state: 'INCOMPLETE',
      execution_contract: 'af-hco-review-v1',
      execution_id: 'exec-p34596',
      file_archive: {
        inputs: {
          state: 'VERIFIED',
          files: [{
            file_id: fileId,
            name: 'AF-HCO-标准核验模板 -ANF活动PP34596.xlsx',
            mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            size: rawBytes.byteLength,
            sha256: digest,
          }],
        },
      },
    };

    let downloadedName = '';
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloadedName = this.download;
    });
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL() { return 'blob:core-legacy-ok'; }
      static revokeObjectURL() {}
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(task))
      .mockResolvedValueOnce(Response.json(
        { authorization_id: 'auth-legacy-001', file_id: fileId, expires_at: '2026-12-26T04:00:00Z' },
        { status: 201 },
      ))
      .mockResolvedValueOnce(new Response(rawBytes, {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment' },
      }));

    renderDetail(AF_BRAND_ID, 'EXECUTION_COMPLETED', task.task_id, task.execution_id);
    fireEvent.click(await screen.findByRole('button', { name: /下载原表/ }));

    await waitFor(() => expect(clickSpy).toHaveBeenCalledOnce());
    expect(downloadedName).toBe('AF-HCO-标准核验模板 -ANF活动PP34596.xlsx');
    expect(screen.queryByRole('alert')).toBeNull();

    // Must call Core access-authorizations & content, NEVER /tasks/.../original
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    const [authUrl, authInit] = fetchSpy.mock.calls[1];
    expect(String(authUrl)).toBe(`/api/core/v1/files/${fileId}/access-authorizations`);
    expect(authInit?.method).toBe('POST');
    const authHeaders = new Headers(authInit?.headers);
    expect(authHeaders.get('Idempotency-Key')).toBeTruthy();
    const authBody = JSON.parse(String(authInit?.body));
    expect(authBody.brand_id).toBe(AF_BRAND_ID);
    expect(authBody.operation).toBe('DOWNLOAD');
    expect(typeof authBody.reason).toBe('string');
    expect(authBody.reason.trim().length).toBeGreaterThan(0);

    const [contentUrl] = fetchSpy.mock.calls[2];
    expect(String(contentUrl)).toBe(
      `/api/core/v1/files/${fileId}/content?brand_id=${AF_BRAND_ID}&authorization_id=auth-legacy-001`,
    );
  });

  it('downloads paired-review-v1 original_file via Core and uses a fresh Idempotency-Key on repeated clicks', async () => {
    const rawBytes = new TextEncoder().encode('PK-hco-paired-v1-day-120');
    const digest = await shaHex(rawBytes);
    const fileId = 'file-hco-day120';
    const task = {
      ...scopeFor(HCO_BRAND_ID),
      task_id: 'hco-task-day120',
      employee_id: owner,
      state: 'COMPLETED',
      execution_contract: 'paired-review-v1',
      execution_id: 'exec-hco-120',
      original_file: {
        file_id: fileId,
        name: 'HCO-120天历史原表.xlsx',
        size: rawBytes.byteLength,
        sha256: digest,
      },
    };

    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL() { return 'blob:core-paired-ok'; }
      static revokeObjectURL() {}
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(task))
      .mockResolvedValueOnce(Response.json({ authorization_id: 'auth-hco-1', file_id: fileId }, { status: 201 }))
      .mockResolvedValueOnce(new Response(rawBytes, { status: 200 }))
      .mockResolvedValueOnce(Response.json({ authorization_id: 'auth-hco-2', file_id: fileId }, { status: 201 }))
      .mockResolvedValueOnce(new Response(rawBytes, { status: 200 }));

    renderDetail(HCO_BRAND_ID, 'EXECUTION_COMPLETED', task.task_id, task.execution_id);
    const btn = await screen.findByRole<HTMLButtonElement>('button', { name: /下载原表/ });
    fireEvent.click(btn);
    await waitFor(() => expect(clickSpy).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(btn.disabled).toBe(false));
    fireEvent.click(btn);
    await waitFor(() => expect(clickSpy).toHaveBeenCalledTimes(2));

    const key1 = new Headers(fetchSpy.mock.calls[1][1]?.headers).get('Idempotency-Key');
    const key2 = new Headers(fetchSpy.mock.calls[3][1]?.headers).get('Idempotency-Key');
    expect(key1).toBeTruthy();
    expect(key2).toBeTruthy();
    expect(key1).not.toBe(key2);
    expect(String(fetchSpy.mock.calls[2][0])).toContain(`brand_id=${HCO_BRAND_ID}`);
  });

  it('handles 410 FILE_RETENTION_EXPIRED from Core access-authorizations by showing retention notice and disabling buttons', async () => {
    const fileId = 'expired-file-180d';
    const task = {
      ...scopeFor(AF_BRAND_ID),
      task_id: 'task-expired-180d',
      employee_id: owner,
      state: 'COMPLETED',
      execution_contract: 'paired-review-v1',
      execution_id: 'exec-expired',
      original_file: { file_id: fileId, name: 'old.xlsx', size: 10, sha256: 'a'.repeat(64) },
      summary: {
        total: 10,
        sheets: [{ sheet_name: '资料表', status: 'DIFF', matched_count: 8, missing_count: 2 }],
      },
    };

    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(task))
      .mockResolvedValueOnce(Response.json(
        { error: { code: 'FILE_RETENTION_EXPIRED', message: 'FILE_RETENTION_EXPIRED' } },
        { status: 410 },
      ));

    renderDetail(AF_BRAND_ID, 'EXECUTION_COMPLETED', task.task_id, task.execution_id);
    fireEvent.click(await screen.findByRole('button', { name: /下载原表/ }));

    expect((await screen.findByRole('status')).textContent).toContain('180 天');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getAllByRole<HTMLButtonElement>('button').every(b => b.disabled)).toBe(true);
  });

  it('rejects tampered Core content, mismatched auth receipt file_id, and unsafe path-traversal file_id', async () => {
    const rawBytes = new TextEncoder().encode('real-bytes-001');
    const digest = await shaHex(rawBytes);
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL() { return 'blob:should-not-use'; }
      static revokeObjectURL() {}
    });

    // 1) Unsafe file_id rejected before calling Core /files/
    const unsafeTask = {
      ...scopeFor(AF_BRAND_ID),
      task_id: 'task-unsafe-fid',
      employee_id: owner,
      state: 'COMPLETED',
      execution_id: 'exec-unsafe',
      original_file: { file_id: '../etc/passwd', name: 'x.xlsx', size: rawBytes.byteLength, sha256: digest },
    };
    const spy1 = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(unsafeTask));
    renderDetail(AF_BRAND_ID, 'EXECUTION_COMPLETED', unsafeTask.task_id, unsafeTask.execution_id);
    fireEvent.click(await screen.findByRole('button', { name: /下载原表/ }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(spy1).toHaveBeenCalledTimes(1);
    expect(clickSpy).not.toHaveBeenCalled();

    // 2) Mismatched file_id in authorization receipt
    cleanup();
    vi.restoreAllMocks();
    const click2 = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const validTask = {
      ...scopeFor(AF_BRAND_ID),
      task_id: 'task-mismatch-auth',
      employee_id: owner,
      state: 'COMPLETED',
      execution_id: 'exec-mismatch',
      original_file: { file_id: 'fid-expected', name: 'x.xlsx', size: rawBytes.byteLength, sha256: digest },
    };
    const spy2 = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(validTask))
      .mockResolvedValueOnce(Response.json({ authorization_id: 'auth-bad', file_id: 'fid-OTHER' }, { status: 201 }));
    renderDetail(AF_BRAND_ID, 'EXECUTION_COMPLETED', validTask.task_id, validTask.execution_id);
    fireEvent.click(await screen.findByRole('button', { name: /下载原表/ }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(spy2).toHaveBeenCalledTimes(2);
    expect(click2).not.toHaveBeenCalled();

    // 3) Tampered content bytes (same length, wrong SHA-256)
    cleanup();
    vi.restoreAllMocks();
    const click3 = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(validTask))
      .mockResolvedValueOnce(Response.json({ authorization_id: 'auth-ok', file_id: 'fid-expected' }, { status: 201 }))
      .mockResolvedValueOnce(new Response('FAKE-bytes-001', { status: 200 }));
    renderDetail(AF_BRAND_ID, 'EXECUTION_COMPLETED', validTask.task_id, validTask.execution_id);
    fireEvent.click(await screen.findByRole('button', { name: /下载原表/ }));
    expect((await screen.findByRole('alert')).textContent).toContain('原表完整性');
    expect(click3).not.toHaveBeenCalled();
  });
});
'''


class TestREQ2026122603AfHcoOriginalDownload(unittest.TestCase):
    def test_locked_vitest_core_original_download_acceptance(self) -> None:
        if not (FRONTEND_DIR / "node_modules").is_dir():
            return
        pnpm = shutil.which("pnpm")
        if not pnpm:
            return
        temp_test = AF_HCO_FRONT_DIR / ".acceptance_req_20261226_03.test.tsx"
        temp_test.write_text(VITEST_ACCEPTANCE_SOURCE, encoding="utf-8")
        try:
            proc = subprocess.run(
                [
                    pnpm,
                    "exec",
                    "vitest",
                    "run",
                    "src/brands/af-hco/.acceptance_req_20261226_03.test.tsx",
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
                f"Locked REQ-20261226-03 Vitest acceptance suite failed (exit {proc.returncode}):\n"
                f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
            )


if __name__ == "__main__":
    unittest.main()
