import React from 'react';
import {createHash, webcrypto} from 'node:crypto';
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {coreRequest} from '../api/core';
import {apiFetch} from '../api/http.js';
import type {ReviewCollection} from '../api/reviewCollections';
import ReviewCollectionFiles from './ReviewCollectionFiles';

vi.mock('../api/core', () => ({coreRequest: vi.fn()}));
vi.mock('../api/http.js', () => ({apiFetch: vi.fn()}));
const chunk = 8 * 1024 * 1024;
const hash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const small = Uint8Array.of(1, 2, 3);
function response(data: Uint8Array<ArrayBuffer>, range?: string) {
  const headers = new Headers({'Content-Type': 'application/octet-stream'});
  if (range) headers.set('Content-Range', range);
  return new Response(data, {status: range ? 206 : 200, headers});
}
function show(digest = hash(small)) {
  const task = {task_id:'task', brand_id:'brand', application_id:'p4-anf-hco-review', standard_sha256:digest,
    file_archive:{state:'VERIFIED',inputs:{state:'VERIFIED',files:[{file_id:'input'}]},
      output:{state:'VERIFIED',files:[{file_id:'output'}]}}} as ReviewCollection;
  render(<ReviewCollectionFiles task={task} actorId="employee"/>);
}
const click = () => fireEvent.click(screen.getByRole('button', {name:'下载原表'}));
beforeEach(() => {
  sessionStorage.clear();
  vi.stubGlobal('crypto', webcrypto);
  vi.mocked(coreRequest).mockImplementation(async path => ({
    file_id:path.split('/')[2], authorization_id:'grant', expires_at:new Date(Date.now()+60000).toISOString(),
  }));
  URL.createObjectURL = vi.fn(() => 'blob:download');
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});
afterEach(() => {cleanup(); vi.restoreAllMocks(); vi.resetAllMocks(); vi.unstubAllGlobals();});

it('同一授权顺序取回原表，最后一片按已知长度截取，整表核对成功才下载', async () => {
  const file = new Uint8Array(chunk + 3);
  file.set(small, chunk);
  vi.mocked(apiFetch).mockResolvedValueOnce(response(file.slice(0,chunk), 'bytes 0-8388607/8388611'))
    .mockResolvedValueOnce(response(small, 'bytes 8388608-8388610/8388611'));
  show(hash(file)); click();
  await waitFor(() => expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledTimes(1));
  expect(coreRequest).toHaveBeenCalledTimes(1);
  expect(apiFetch).toHaveBeenCalledTimes(2);
  ['bytes=0-8388607','bytes=8388608-8388610'].forEach((Range,i) => {
    expect(apiFetch).toHaveBeenNthCalledWith(i+1,'/files/input/content?brand_id=brand&authorization_id=grant',
      expect.objectContaining({headers:{Range}}));
  });
  expect(URL.createObjectURL).toHaveBeenCalledWith(expect.objectContaining({size:file.length}));
});

it.each(['bytes 0-3/4','bytes 1-3/4','bytes 0-2/20971521','bytes 0-2/4','bytes 0-1/2','bytes 0-2/*'])(
  '拒绝截断、错位、超限或无效分片 %s', async range => {
    vi.mocked(apiFetch).mockResolvedValueOnce(response(small,range));
    show(); click();
    await screen.findByRole('alert');
    expect(apiFetch).toHaveBeenCalledTimes(1);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

it.each([undefined,'bytes 8388608-8388610/8388612','bytes 8388607-8388609/8388611'])(
  '拒绝后续整包、变更总长或重叠 %s', async range => {
    vi.mocked(apiFetch).mockResolvedValueOnce(response(new Uint8Array(chunk), 'bytes 0-8388607/8388611'))
      .mockResolvedValueOnce(response(small,range));
    show(); click();
    await screen.findByRole('alert');
    expect(apiFetch).toHaveBeenCalledTimes(2);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

it.each([undefined,'bytes 0-2/3'])('拒绝整表摘要不符 %s', async range => {
  vi.mocked(apiFetch).mockResolvedValueOnce(response(small,range));
  show('0'.repeat(64)); click();
  expect((await screen.findByRole('alert')).textContent).toContain('不一致');
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});

it.each([403, 206])('授权到期或断流后不自动重试，手动重下使用新编号，旧服务首包完整也可下载 %i', async status => {
  vi.mocked(apiFetch).mockResolvedValueOnce(response(new Uint8Array(chunk), 'bytes 0-8388607/8388611'))
    .mockResolvedValueOnce(status === 403 ? new Response(null,{status}) :
      response(small.slice(0,1), 'bytes 8388608-8388610/8388611')).mockResolvedValueOnce(response(small));
  show(); click();
  await screen.findByRole('alert');
  expect(coreRequest).toHaveBeenCalledTimes(1);
  expect(apiFetch).toHaveBeenCalledTimes(2);
  click();
  await waitFor(() => expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledTimes(1));
  const calls = vi.mocked(coreRequest).mock.calls;
  expect(calls[1][1]?.idempotencyKey).not.toBe(calls[0][1]?.idempotencyKey);
});

it('历史任务缺少校验信息时说明原因，不申请下载', async () => {
  show(''); click();
  expect((await screen.findByRole('alert')).textContent).toContain('缺少有效的原表校验信息');
  expect(coreRequest).not.toHaveBeenCalled();
});

it('结果包仍按整包下载', async () => {
  vi.mocked(apiFetch).mockResolvedValueOnce(response(small));
  show();
  fireEvent.click(screen.getByRole('button',{name:'下载结果包'}));
  await waitFor(() => expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledTimes(1));
  expect(apiFetch).toHaveBeenCalledWith('/files/output/content?brand_id=brand&authorization_id=grant',
    {signal:expect.any(AbortSignal)});
});
