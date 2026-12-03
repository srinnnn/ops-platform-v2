import React from 'react';
import { cleanup, render, screen, within, fireEvent } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { coreRequest, ApiError } from '../api/core';
import TaskSummary from './TaskSummary';

vi.mock('../api/core', async original => ({ ...await original<typeof import('../api/core')>(), coreRequest: vi.fn() }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });
const keys = ['created_task_count', 'queued_task_count', 'running_application_count'];
function sample() {
  const asOf = new Date();
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' }).format(asOf);
  const metrics = Object.fromEntries(keys.map(key => [key, 'AVAILABLE']));
  const sources = ['P1', 'P4'].map((module, i) => {
    const scope = { brand_id: 'brand', application_id: 'app-' + module, source: i ? 'ops-p4-review' : 'ops-p1-data' };
    return { ...scope, module_id: module, as_of: asOf.toISOString(), status: 'AVAILABLE',
      coverage: { ...scope, platform_wide: false, metrics: { ...metrics } },
      created_task_count: i, queued_task_count: 0, running_application_count: 0 };
  });
  return { timezone: 'Asia/Shanghai', date, sources, coverage: { platform_wide: false, metrics }, totals: sources[1] };
}
const cells = (name: string) => within(screen.getByRole('rowheader', { name }).closest('tr')!).getAllByRole('cell').map(el => el.textContent);
it('reads the Core superadmin summary and displays source counts including confirmed zero', async () => {
  vi.mocked(coreRequest).mockResolvedValue(sample());
  render(<TaskSummary/>);
  await screen.findByText('brand / app-P4');
  expect(coreRequest).toHaveBeenCalledWith('/statistics/task-summary', {signal: expect.any(AbortSignal)});
  expect(cells('P1').slice(-3)).toEqual(['0','0','0']);
  expect(cells('P4').slice(-3)).toEqual(['1','0','0']);
  expect(cells('两项试点合计')).toEqual(['1','0','0']);
});
it('keeps a healthy source when the other source is stale or missing', async () => {
  const data = sample();
  data.sources[0].as_of = new Date(Date.now() - 86400000).toISOString();
  vi.mocked(coreRequest).mockResolvedValue(data);
  render(<TaskSummary/>);
  await screen.findByText('brand / app-P4');
  expect(cells('P1').slice(-3)).toEqual(['待确认','待确认','待确认']);
  expect(cells('P4').slice(-3)).toEqual(['1','0','0']);
  expect(cells('两项试点合计')).toEqual(['待确认','待确认','待确认']);
});
it('rejects incomplete coverage per metric and removes prior numbers after loss of permission', async () => {
  const data = sample();
  data.sources[1].status = 'PARTIAL';
  data.sources[1].coverage.metrics.created_task_count = 'PARTIAL';
  vi.mocked(coreRequest).mockResolvedValueOnce(data).mockRejectedValueOnce(new ApiError(403,'PERMISSION_DENIED'));
  render(<TaskSummary/>);
  await screen.findByText('brand / app-P4');
  expect(cells('P4').slice(-3)).toEqual(['待确认','0','0']);
  fireEvent.click(screen.getByRole('button', {name:'刷新任务看板'}));
  expect((await screen.findByRole('alert')).textContent).toContain('权限');
  expect(cells('P4').slice(-3)).toEqual(['待确认','待确认','待确认']);
});

it('keeps the cockpit snapshot scoped to the selected brand and module after refresh', async () => {
  const data = sample();
  vi.mocked(coreRequest).mockResolvedValueOnce(data)
    .mockResolvedValueOnce({ ...data, sources: [{ ...data.sources[1], created_task_count: 2 }] });
  const view = render(<TaskSummary compact brand="brand" moduleId="P4"/>);
  await screen.findByText('1');
  expect(screen.queryByText('P1 数据')).toBeNull();
  fireEvent.click(screen.getByRole('button', {name:'刷新任务看板'}));
  await screen.findByText('2');
  view.rerender(<TaskSummary compact brand="other" moduleId="P4"/>);
  expect(screen.queryByText('2')).toBeNull();
  expect(screen.getByText('当前范围暂无已接入的任务统计。')).toBeTruthy();
});
