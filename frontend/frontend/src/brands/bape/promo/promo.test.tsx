import {cleanup, fireEvent, render, screen} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import type {WorkbenchLaunchContext} from '../../../workspace/appRegistry';
import {BAPE_BRAND_ID} from '../constants';
import {bapePromoRegistration} from '../registration';
import {confirm, download, type Preview, type Task} from './api';
import BapePromoLaunchPanel from './BapePromoLaunchPanel';
import {Archive} from './BapePromoTaskDetailPanel';
import PreviewView from './PreviewView';

const scope = {brand_id: BAPE_BRAND_ID, application_id: 'p3-bape-promo', shop_id: '22', read_only: true};
const result: Preview = {...scope, name: '冬季', kind: 'COUPON', status: 'PREVIEW_READY',
  observed_at: '2026-12-26T12:00:00+08:00', preview_sha256: '1'.repeat(64),
  summary: {input_rows: 1, added: 1, unchanged: 0, removed: 1}, issues: [], rows: [],
  delta: {removed: ['0001']}};
const task: Task = {...result, task_id: 'task', state: 'COMPLETED',
  bundle_file: {file_id: 'package', sha256: '2'.repeat(64), size: 10}};
const file = new File(['input'], '活动.xlsx');
const signal = new AbortController().signal;
afterEach(() => {cleanup(); vi.unstubAllGlobals();});

it('只匹配店铺对应的 P3 促销工作台', () => {
  const entry = {brandId: BAPE_BRAND_ID, applicationId: scope.application_id, moduleId: 'P3', entry: 'P3_CONFIG_WORKSPACE'};
  expect(bapePromoRegistration.matchEntry!(entry)).toBe(true);
  for (const key of Object.keys(entry)) {
    expect(bapePromoRegistration.matchEntry!({...entry, [key]: 'invalid'})).toBe(false);
  }
});

it('阻断异常显示在原表行旁，不能生成导入包', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({items: []}))
    .mockResolvedValueOnce(Response.json({...result, status: 'NEEDS_INPUT',
      issues: [{source_row: 20, message: '请核对原清单'}]}));
  vi.stubGlobal('fetch', fetcher);
  render(<BapePromoLaunchPanel {...{employee: 'owner'} as WorkbenchLaunchContext}/>);
  fireEvent.change(screen.getByLabelText(/活动原表/), {target: {files: [file]}});
  expect(await screen.findByText('请核对原清单')).toBeTruthy();
  expect(screen.getByText('20')).toBeTruthy();
  expect(screen.queryByText('确认并生成导入包')).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('确认携带同一预览摘要，下载授权不符时停止', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json(task))
    .mockResolvedValueOnce(Response.json({file_id: 'wrong', authorization_id: 'ticket'}));
  vi.stubGlobal('fetch', fetcher);
  await confirm(result, file, signal);
  const [path, request] = fetcher.mock.calls[0];
  expect(path).toBe('/api/p3/v1/bape/promo/tasks');
  expect(request.headers.get('Idempotency-Key')).toBe(result.preview_sha256);
  expect(request.body.get('preview_sha256')).toBe(result.preview_sha256);
  await expect(download(task, signal)).rejects.toThrow(/授权不符/);
  expect(fetcher.mock.calls[1][0]).toBe('/api/core/v1/files/package/access-authorizations');
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('直降显示差额，到期只留摘要', () => {
  const {rerender} = render(<PreviewView result={{...result, kind: 'PRICE', rows: [
    {source_row: 4, sku_code: '0001', state: 'CHANGE', difference: '-12.30'}]}}/>);
  expect(screen.getByText('-12.30')).toBeTruthy();
  rerender(<Archive task={{...task, retention_state: 'DETAIL_PRUNED'}}/>);
  expect(screen.getByText(/永久摘要/)).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
});
