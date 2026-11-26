import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ReviewArchive from './ReviewArchive';
import { coreRequest } from '../api/core';
import { apiFetch } from '../api/http.js';

vi.mock('../api/core', () => ({ coreRequest: vi.fn() }));
vi.mock('../api/http.js', () => ({ apiFetch: vi.fn() }));
const task = {
  task_id: 't1', brand_id: 'b1', employee_id: 'e1', application_id: 'a1',
  archive_state: 'ARCHIVED', original_file_id: 'file-1', result_file_id: 'file-2',
};
function show(patch: Record<string, unknown> = {}) {
  return render(<ReviewArchive task={{ ...task, ...patch }} brandId="b1" applicationId="a1"/>);
}

describe('employee review archive', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    vi.mocked(coreRequest).mockImplementation(async path => {
      const file = path.split('/')[2];
      return { file_id: file, authorization_id: 'auth-' + file, expires_at: new Date(Date.now() + 60_000).toISOString() };
    });
    vi.mocked(apiFetch).mockImplementation(async () => new Response(new Blob(['sample']), {
      headers: { 'Content-Type': 'application/octet-stream' },
    }));
    URL.createObjectURL = vi.fn(() => 'blob:review');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it('downloads each artifact with its own grant and current employee session', async () => {
    show();
    expect(screen.getByText('归档状态 · 已归档')).toBeTruthy();
    for (const [label, file] of [['原表', 'file-1'], ['结果包', 'file-2']]) {
      fireEvent.click(screen.getByRole('button', { name: '下载' + label }));
      await waitFor(() => expect(apiFetch).toHaveBeenCalledWith(
        '/files/' + file + '/content?brand_id=b1&authorization_id=auth-' + file,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      ));
      expect(coreRequest).toHaveBeenCalledWith('/files/' + file + '/access-authorizations', expect.objectContaining({
        body: { brand_id: 'b1', operation: 'DOWNLOAD', reason: '下载本人复查任务的' + label },
        idempotencyKey: expect.any(String),
      }));
    }
    await waitFor(() => expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledTimes(2));
    expect(vi.mocked(coreRequest).mock.calls[0][1]?.idempotencyKey)
      .not.toBe(vi.mocked(coreRequest).mock.calls[1][1]?.idempotencyKey);
  });

  it('shows the missing item in a partial receipt', () => {
    show({ archive_state: 'PARTIAL', result_file_id: null });
    expect(screen.getByText('结果包').nextElementSibling?.textContent).toBe('待补传');
    expect(screen.getByText('原表').nextElementSibling?.textContent).toBe('已收到');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it.each([{ brand_id: 'another' }, { application_id: 'another' }, { result_file_id: 'file-1' },
    { result_file_id: null }, { archive_state: 'UNKNOWN' }, { original_file_id: '../other' }])
  ('rejects inconsistent scope or archive references %j', patch => {
    show(patch);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('recovers an uncertain grant using its original key after reopening the task', async () => {
    vi.mocked(coreRequest).mockRejectedValueOnce(new Error('结果未知'));
    show();
    fireEvent.click(screen.getByRole('button', { name: '下载原表' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    const first = vi.mocked(coreRequest).mock.calls[0][1]?.idempotencyKey;
    cleanup();
    show();
    fireEvent.click(screen.getByRole('button', { name: '下载原表' }));
    await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(1));
    expect(vi.mocked(coreRequest).mock.calls[1][1]?.idempotencyKey).toBe(first);
  });

  it('rejects grant file mismatch before content read', async () => {
    vi.mocked(coreRequest).mockResolvedValueOnce({ file_id: 'another' });
    show();
    fireEvent.click(screen.getByRole('button', { name: '下载原表' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('shows the Core denial without saving an error as a file', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(null, { status: 403 }));
    show();
    fireEvent.click(screen.getByRole('button', { name: '下载结果包' }));
    expect((await screen.findByRole('alert')).textContent).toContain('没有文件下载权限');
    expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
  });
});
