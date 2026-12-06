// @vitest-environment jsdom
import { webcrypto } from 'node:crypto';
import React from 'react';
import { act, cleanup, fireEvent, render as renderComponent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/core';
import { OperationGuard } from './OperationGuard';
const render = ui => renderComponent(ui, { wrapper: ({children}) => <MemoryRouter><OperationGuard>{children}</OperationGuard></MemoryRouter> });
import AdminPage from './AdminPage';
import {MemoryRouter} from 'react-router-dom';

const requests = vi.hoisted(() => ({ request: vi.fn(), all: vi.fn(), list: vi.fn() }));
vi.mock('../api/core', async importOriginal => ({
  ...await importOriginal(), coreRequest: requests.request, coreAll: requests.all, coreList: requests.list,
}));
vi.mock('../auth/AuthProvider.jsx', () => ({ useAuth: () => ({ user: { is_superadmin: true, employee_id: 'synthetic-admin' } }) }));
vi.mock('../ui/StatefulButton.jsx', () => ({
  default: ({ children, busy, disabled, ...props }) => <button {...props} disabled={busy || disabled}>{children}</button>,
}));

const metadata = { file_id: 'file-one', brand_id: 'brand-one', original_name: 'synthetic.txt', version: 2 };

beforeEach(() => {
    // These recovery cases exercise the pre-receipt session record.
    vi.stubEnv('VITE_CORE_OPERATION_RECEIPTS', 'false');
    vi.stubEnv('VITE_CORE_OPERATION_RECEIPT_UPLOADS', 'false');

  vi.resetAllMocks();
  vi.stubGlobal('crypto', webcrypto);
  requests.all.mockImplementation(async path => path === '/admin/brands'
    ? [{ brand_id: 'brand-one', status: 'ACTIVE', name: '合成品牌' }]
    : [{ application_id: 'file-app', module_id: 'P1', active: true, actions: ['file.upload'], name: '文件应用' }]);
});

afterEach(() => {
  cleanup(); sessionStorage.clear();
  vi.unstubAllGlobals(); vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function prepareUpload(fileName = 'synthetic.txt') {
  render(<AdminPage section="files" />);
  await screen.findByRole('option', { name: '文件应用 · P1' });
  fireEvent.change(screen.getByLabelText('所属品牌'), { target: { value: 'brand-one' } });
  fireEvent.change(screen.getByLabelText('所属应用'), { target: { value: 'file-app' } });
  const file = new File(['test'], fileName);
  Object.defineProperty(file, 'arrayBuffer', { value: async () => new TextEncoder().encode('test').buffer });
  fireEvent.change(screen.getByLabelText('文件', { exact: true }), { target: { files: [file] } });
  return screen.getByRole('button', { name: '上传并读取文件元数据' });
}

async function prepareDownload() {
  render(<AdminPage section="files" />);
  fireEvent.change(screen.getByLabelText('文件编号'), { target: { value: 'file-one' } });
  fireEvent.change(screen.getByLabelText('品牌编号'), { target: { value: 'brand-one' } });
  fireEvent.click(screen.getByRole('button', { name: '查询详情' }));
  await screen.findByText('synthetic.txt');
  fireEvent.change(screen.getByLabelText('下载原因'), { target: { value: '合成文件验证' } });
  return screen.getByRole('button', { name: '申请下载授权' });
}

describe('Core file workflow', () => {
  it('sends every multipart metadata field before the file and reads the returned version', async () => {
    requests.request.mockResolvedValue(metadata);
    const save = await prepareUpload();
    fireEvent.change(screen.getByLabelText('关联任务编号（可选）'), { target: { value: 'task-one' } });
    fireEvent.change(screen.getByLabelText('上一文件编号（仅新增版本时填写）'), { target: { value: 'previous-file' } });
    fireEvent.submit(save.closest('form'));
    await screen.findByText('synthetic.txt');
    const [path, request] = requests.request.mock.calls[0];
    expect(path).toBe('/files');
    expect(request.idempotencyKey).toBeTruthy();
    expect([...request.body.keys()]).toEqual(['brand_id', 'module_id', 'application_id', 'task_id', 'previous_file_id', 'file']);
    expect(request.body.get('previous_file_id')).toBe('previous-file');
    expect(requests.request.mock.calls[1][0]).toBe('/files/file-one/metadata?brand_id=brand-one');
    expect(screen.getByText('2')).toBeTruthy();
  });

  it('uploads with separate receipt and replay IDs and reads back metadata when both receipt flags are enabled', async () => {
    vi.stubEnv('VITE_CORE_OPERATION_RECEIPTS', 'true');
    vi.stubEnv('VITE_CORE_OPERATION_RECEIPT_UPLOADS', 'true');
    requests.list.mockResolvedValue({items:[],next_cursor:null});
    requests.request.mockImplementation(async path => {
      if (path === '/files' || path === '/files/file-one/metadata?brand_id=brand-one') return metadata;
      throw new Error('Unexpected request: '+path);
    });
    const submit = await prepareUpload('合成%2F.txt');
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.submit(submit.closest('form'));
    await screen.findByText('synthetic.txt');
    const writes = requests.request.mock.calls.filter(([, options]) => options?.method === 'POST');
    expect(writes).toHaveLength(1);
    const [path,request] = writes[0];
    expect(path).toBe('/files');
    expect(request.operationId).toMatch(/^[a-f0-9-]{36}$/);
    expect(request.idempotencyKey).toMatch(/^[a-f0-9-]{36}$/);
    expect(request.operationId).not.toBe(request.idempotencyKey);
    expect(request.body.get('file').name).toBe('合成%252F.txt');
    expect(requests.request.mock.calls.some(([path]) => path === '/files/file-one/metadata?brand_id=brand-one')).toBe(true);
  });

  it('rejects a dot file name before uploading', async () => {
    const save = await prepareUpload('.');
    fireEvent.submit(save.closest('form'));
    expect((await screen.findByRole('alert')).textContent).toContain('文件名');
    expect(requests.request).not.toHaveBeenCalled();
  });

  it('preserves confirmed upload identity after metadata failure and retries only the GET', async () => {
    requests.request.mockResolvedValueOnce(metadata)
      .mockRejectedValueOnce(new ApiError(503, 'DEPENDENCY_UNAVAILABLE', 'metadata-read'))
      .mockResolvedValueOnce(metadata);
    const save = await prepareUpload();
    fireEvent.submit(save.closest('form'));
    const retry = await screen.findByRole('button', { name: '重新读取已保存结果' });
    expect(screen.getByRole('status').textContent).toContain('file-one');
    expect(screen.getByRole('alert').textContent).toContain('metadata-read');
    fireEvent.submit(save.closest('form'));
    expect(requests.request).toHaveBeenCalledTimes(2);
    fireEvent.click(retry);
    expect(await screen.findByText('synthetic.txt')).toBeTruthy();
    expect(requests.request.mock.calls.map(call => call[0])).toEqual([
      '/files', '/files/file-one/metadata?brand_id=brand-one', '/files/file-one/metadata?brand_id=brand-one',
    ]);
  });

  it.each([
    [403, 'PERMISSION_DENIED', '没有此操作权限'], [408, 'UPLOAD_TIMEOUT', '上传超时'],
    [409, 'REVISION_CONFLICT', '输入已保留'], [413, 'FILE_TOO_LARGE', '文件超过'],
    [422, 'VALIDATION_ERROR', '检查'], [503, 'UPLOAD_CAPACITY_UNAVAILABLE', '上传容量'],
  ])('displays %s %s and waits for explicit retry', async (status, code, hint) => {
    requests.request.mockRejectedValue(new ApiError(status, code, 'upload-request'));
    const save = await prepareUpload();
    fireEvent.submit(save.closest('form'));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain(hint));
    expect(screen.getByRole('status').textContent).toContain('upload-request');
    expect(requests.request).toHaveBeenCalledTimes(1);
  });

  it('does not replay an upload with UNKNOWN outcome', async () => {
    requests.request.mockRejectedValue(new ApiError(503, 'DEPENDENCY_UNAVAILABLE', 'unknown-upload', 'UNKNOWN', true));
    const save = await prepareUpload();
    fireEvent.submit(save.closest('form'));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('提交结果未知'));
    fireEvent.submit(save.closest('form'));
    expect(requests.request).toHaveBeenCalledTimes(1);
  });

  it('offers explicit renewal when an authorization receipt is already expired', async () => {
    requests.request.mockResolvedValueOnce(metadata)
      .mockResolvedValueOnce({ authorization_id: 'authorization-one', file_id: 'file-one', expires_at: '2001-01-01T00:00:00Z' });
    fireEvent.click(await prepareDownload());
    expect(await screen.findByText(/授权已过期/)).toBeTruthy();
    expect(screen.queryByRole('link', { name: '下载已授权文件' })).toBeNull();
    expect(requests.request).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: '重新申请下载授权' })).toBeTruthy();
  });

  it('removes the same-origin link at expiry and requests a new authorization only on click', async () => {
    const time = new Date('2026-11-12T01:00:00Z').getTime();
    const now = vi.spyOn(Date, 'now').mockReturnValue(time);
    requests.request.mockResolvedValueOnce(metadata)
      .mockResolvedValueOnce({ authorization_id: 'authorization-one', file_id: 'file-one', expires_at: new Date(time + 1000).toISOString() })
      .mockResolvedValueOnce({ authorization_id: 'authorization-two', file_id: 'file-one', expires_at: new Date(time + 60000).toISOString() });
    const authorize = await prepareDownload();
    fireEvent.click(authorize);
    const link = await screen.findByRole('link', { name: '下载已授权文件' });
    expect(link.getAttribute('href')).toBe('/api/core/v1/files/file-one/content?brand_id=brand-one&authorization_id=authorization-one');
    now.mockReturnValue(time + 1001);
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(screen.queryByRole('link', { name: '下载已授权文件' })).toBeNull();
    expect(requests.request).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: '重新申请下载授权' }));
    expect((await screen.findByRole('link', { name: '下载已授权文件' })).getAttribute('href')).toContain('authorization-two');
    expect(requests.request.mock.calls[2][1].idempotencyKey).not.toBe(requests.request.mock.calls[1][1].idempotencyKey);
  });
});
