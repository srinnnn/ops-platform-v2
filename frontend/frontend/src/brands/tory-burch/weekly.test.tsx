import {afterEach, expect, it, vi} from 'vitest';
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {latestWeek, weekOf} from './api';
import {WeeklyPanel} from './ToryBurchLaunchPanel';
import {toryBurchRegistration} from './registration';

const scope = {brand_id: '1'.repeat(32), application_id: 'p1-tb-channel-weekly',
  execution_contract: 'tory-burch-weekly-v2'};
const task = {...scope, ...latestWeek(), task_id: 'a'.repeat(32), employee_id: 'employee', state: 'PREPARED'};
const panel = <WeeklyPanel employee="employee" brand={scope.brand_id}/>;
const reply = (data: object) => ({status: 200, json: async () => data});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it('matches only this P1 report and selects a Sunday–Saturday week across years', () => {
  const entry = {brandId: scope.brand_id, moduleId: 'P1', entry: 'P1_REPORT_WORKSPACE', applicationId: scope.application_id};
  expect(toryBurchRegistration.matchEntry?.(entry)).toBe(true);
  expect(toryBurchRegistration.matchEntry?.({...entry, entry: 'OTHER'})).toBe(false);
  expect(toryBurchRegistration.matchEntry?.({...entry, moduleId: 'P4'})).toBe(false);
  expect(weekOf('2026-01-01')).toEqual({week_start: '2025-12-28', week_end: '2026-01-03'});
});

it('recovers a lost creation by key without another write, even after remount', async () => {
  let key = '';
  const writes: string[] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/config')) return reply(scope);
    if (init.method === 'POST') {
      writes.push(url);
      key = (init.headers as Headers).get('Idempotency-Key')!;
      throw Error('lost');
    }
    if (url.endsWith(task.task_id)) return reply(task);
    if (url.includes('idempotency_key=') && url.endsWith(key)) return reply({items: [task], next_cursor: null});
    return reply({items: [], next_cursor: null});
  });
  vi.stubGlobal('fetch', fetch);
  const view = render(panel);
  fireEvent.click(await screen.findByText('创建单周周报'));
  await screen.findByText('核对原单');
  expect(key).toBeTruthy();
  view.unmount();
  render(panel);
  await screen.findByText('上传并生成两份 Excel');
  expect(writes).toHaveLength(1);
  expect(fetch.mock.calls.some(([url]) => url.includes('idempotency_key=' + key))).toBe(true);
});

it('does not replay an uncertain submission when only PREPARED is visible', async () => {
  let writes = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'POST') { writes++; throw Error('lost'); }
    if (url.endsWith('/config')) return reply(scope);
    return reply(url.endsWith(task.task_id) ? task : {items: [task], next_cursor: null});
  });
  render(panel);
  for (const label of ['二级渠道明细', '引流渠道明细']) {
    fireEvent.change(await screen.findByLabelText(label), {target: {files: [new File(['[]'], 'test.json')]}});
  }
  fireEvent.click(screen.getByText('上传并生成两份 Excel'));
  fireEvent.click(await screen.findByText('核对原单'));
  await waitFor(() => expect(screen.queryByText('正在核对原单…')).toBeNull());
  expect(writes).toBe(1);
  expect((screen.getByText('上传并生成两份 Excel') as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByText('创建单周周报')).toBeNull();
});

it('keeps the summary and hides downloads after pruning', async () => {
  vi.stubGlobal('fetch', async (url: string) => reply(url.endsWith('/config') ? scope :
    {...task, state: 'COMPLETED', retention_state: 'DETAIL_PRUNED', counts: {uv: 12, paid: 8}}));
  render(<WeeklyPanel employee="employee" brand={scope.brand_id} taskId={task.task_id}/>);
  await screen.findByText(/180 天保留期/);
  expect(screen.getByText(/二级渠道 12 行/)).toBeTruthy();
  expect(screen.queryByText(/下载引流渠道明细/)).toBeNull();
});
