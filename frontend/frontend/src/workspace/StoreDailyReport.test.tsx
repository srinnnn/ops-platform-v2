import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import StoreDailyReport from './StoreDailyReport';

const brand = 'e4df136a99874a164cf5910e8f8921c9';
const app = {application_id:'p1-anf-hco-daily-report', module_id:'P1', name:'报数', active:true, revision:1};
const base = '/p1/' + brand + '/' + app.application_id + '/api/daily-reports';
const original = {task_id:'original', brand:'ANF', report_date:'2035-01-01', state:'PENDING', archive_status:'PENDING'};
const actions = ['view','execute','file.upload'];
function open(permissions = actions) {
  return render(<StoreDailyReport brand={brand} app={{...app, actions:permissions}} employee="sample"/>);
}
afterEach(() => {cleanup();sessionStorage.clear();vi.unstubAllGlobals();});

it.each(['PENDING','COMPLETED'])('resumes the original %s record after reopening', async state => {
  let archived = false;
  const completed = {...original,state:'COMPLETED',archive_status:'ARCHIVED'};
  const transport = vi.fn((path:string, init:RequestInit) => {
    if (path === base && !init.method) return Promise.resolve(Response.json({items:[archived ? completed : {...original,state}]}));
    expect([path,init.method]).toEqual([base+'/original/resume','POST']);
    archived = true;
    return Promise.resolve(Response.json(completed));
  });
  vi.stubGlobal('fetch',transport);
  open();
  fireEvent.click(await screen.findByText('继续处理原任务'));
  await screen.findByText('已归档');
  expect(screen.queryByText('继续处理原任务')).toBeNull();
  expect(transport.mock.calls.filter(([,init])=>init.method === 'POST')).toHaveLength(1);
});

it.each([['view'],['view','execute'],['view','file.upload']])('requires both write actions for recovery (%s)', async (...permissions:string[]) => {
  vi.stubGlobal('fetch',vi.fn(async () => Response.json({items:[original]})));
  open(permissions);
  await screen.findByText(/等待处理/);
  expect(screen.queryByText('继续处理原任务')).toBeNull();
  expect(screen.queryByText('生成报数')).toBeNull();
});

it.each([
  ['DAILY_STORE_CONFIGURATION_CHANGED','店铺配置已变更，请核对原任务的退款店铺配置。',false],
  ['TASK_WORKSPACE_IDEMPOTENCY_CONFLICT','原提交编号已用于其他输入。请先核对我的报数记录。',true],
])('distinguishes submission conflict %s', async (detail,message,allowNewKey) => {
  vi.stubGlobal('fetch',vi.fn(async (_path:string,init:RequestInit) => init.method==='POST'
    ? Response.json({detail},{status:409}) : Response.json({items:[]})));
  open();
  await screen.findByText('当前范围没有符合条件的报数记录。');
  fireEvent.change(screen.getByRole('textbox'),{target:{value:JSON.stringify({current:{traffic:[],orders:'orders'}})}});
  fireEvent.change(screen.getByLabelText('orders'),{target:{files:[new File(['sample'],'orders.xlsx')]}});
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByText('生成报数'));
  await screen.findByText(String(message));
  expect(Boolean(screen.queryByText('核对后使用新提交编号'))).toBe(allowNewKey);
});
