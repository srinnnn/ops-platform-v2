// @vitest-environment jsdom
import React from 'react';
import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import App from '../App';
import {coreRequest} from '../api/core';
import {AuthProvider, useAuth} from './AuthProvider.jsx';

if (!HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function () {this.open = true;};
  HTMLDialogElement.prototype.close = function () {this.open = false;};
}
beforeEach(() => vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
});

const employee = {employee_id:'test-actor', name:'测试员工', status:'ACTIVE', is_superadmin:false, revision:1};
const marker = {status:'maintenance', business_available:false};
const json = (body, status = 200, marked = false) => new Response(JSON.stringify(body), {
  status, headers:marked ? {'X-Ops-Maintenance':'1'} : {},
});
const unavailable = () => json(marker, 503, true);
const dialog = () => screen.queryByRole('dialog', {name:'系统维护'});
const check = () => fireEvent.click(screen.getByRole('button', {name:'检查是否恢复'}));

function Session() {
  const {status, user, error} = useAuth();
  return <span>{status}|{user?.employee_id}|{error}</span>;
}

it('只识别同时具备维护状态码、响应头和明确业务不可用标记的响应', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(json(employee))
    .mockResolvedValueOnce(json(marker, 503))
    .mockResolvedValueOnce(json({...marker, business_available:true}, 503, true))
    .mockResolvedValueOnce(json(marker, 200, true));
  vi.stubGlobal('fetch', fetcher);
  render(<AuthProvider><Session/></AuthProvider>);
  await screen.findByText('authenticated|test-actor|');
  await expect(coreRequest('/brands', {method:'POST'})).rejects.toMatchObject({status:503, outcome:'UNKNOWN'});
  await expect(coreRequest('/brands')).rejects.toMatchObject({status:503});
  await coreRequest('/maintenance-status');
  expect(dialog()).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(4);
});

it.each([true, false])('反馈表单保留草稿，复核品牌授权后返回且不自动重提，品牌仍授权 %s', async allowed => {
  let release;
  let restoring = false;
  const fetcher = vi.fn(async (url, options) => {
    if (url.endsWith('/me')) return json(employee);
    if (url.endsWith('/brands')) return json({items:[{brand_id:'alpha', name:'甲品牌', status:'ACTIVE'}], next_cursor:null});
    if (url.includes('/me/permissions')) {
      if (restoring) return new Promise(resolve => {release = resolve;});
      return json({employee_id:employee.employee_id, brand_id:'alpha', permissions:[], authorization_revision:1});
    }
    if (options.method === 'POST') return unavailable();
    return json({items:[], next_cursor:null});
  });
  vi.stubGlobal('fetch', fetcher);
  window.history.replaceState({}, '', '/workspace/feedback?brand_id=alpha');
  render(<App/>);
  fireEvent.click(await screen.findByRole('button', {name:'提交反馈'}));
  const form = within(await screen.findByRole('dialog', {name:'提交反馈'}));
  const field = form.getByRole('textbox');
  fireEvent.change(field, {target:{value:'尚未送达的内容'}});
  await waitFor(() => expect(form.getByRole('button', {name:'提交反馈'}).disabled).toBe(false));
  fireEvent.click(form.getByRole('button', {name:'提交反馈'}));
  await screen.findByText('系统正在维护，请勿重复提交。恢复后将自动返回。');
  expect(dialog().open).toBe(true);
  restoring = true;
  check();
  await waitFor(() => expect(release).toBeTypeOf('function'));
  expect(dialog().open).toBe(true);
  check();
  await act(async () => release(allowed
    ? json({employee_id:employee.employee_id, brand_id:'alpha', permissions:[], authorization_revision:1})
    : json({error:{code:'PERMISSION_DENIED'}}, 403)));
  expect(dialog()).toBeNull();
  expect(Boolean(form.queryByText(/当前账号已无权读取该工作范围/))).toBe(!allowed);
  expect(screen.getByRole('textbox').value).toBe('尚未送达的内容');
  expect(location.search).toBe('?brand_id=alpha');
  expect(fetcher.mock.calls.filter(([,options]) => options.method !== 'GET')).toHaveLength(1);
  expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/me'))).toHaveLength(3);
});

it('员工和角色未变但版本更新时，先复核品牌授权，再重建页面且不显示旧范围', async () => {
  let revision = 1;
  let release;
  const denied = () => json({error:{code:'PERMISSION_DENIED'}}, 403);
  vi.stubGlobal('fetch', vi.fn(async url => {
    if (url.endsWith('/me')) return json({...employee, revision});
    if (url.endsWith('/brands')) return json({items:[{brand_id:'alpha', name:'甲品牌', status:'ACTIVE'}], next_cursor:null});
    if (url.includes('/me/permissions')) {
      if (revision === 1) return json({employee_id:employee.employee_id, brand_id:'alpha', permissions:[], authorization_revision:1});
      if (release) return denied();
      return new Promise(resolve => {release = resolve;});
    }
    if (url.endsWith('/me/platform-tasks')) return unavailable();
    return json({items:[], next_cursor:null});
  }));
  window.history.replaceState({}, '', '/workspace/feedback?brand_id=alpha');
  render(<App/>);
  const oldHeading = await screen.findByRole('heading', {name:'使用反馈'});
  await screen.findByText('甲品牌');
  await act(async () => {await expect(coreRequest('/me/platform-tasks')).rejects.toMatchObject({status:503});});
  revision = 2;
  check();
  await waitFor(() => expect(release).toBeTypeOf('function'));
  expect(dialog().open).toBe(true);
  await act(async () => release(denied()));
  expect(dialog()).toBeNull();
  expect(oldHeading.isConnected).toBe(false);
  await screen.findByText(/当前账号已无权读取该工作范围/);
  expect(screen.queryByText('甲品牌')).toBeNull();
});

it('首次打开即维护时自动退避至 30 秒上限，健康响应不能恢复业务', async () => {
  vi.useFakeTimers();
  const fetcher = vi.fn().mockResolvedValueOnce(unavailable()).mockResolvedValueOnce(unavailable())
    .mockImplementation(async () => json({status:'ok'}));
  vi.stubGlobal('fetch', fetcher);
  await act(async () => {render(<AuthProvider><Session/></AuthProvider>);});
  expect(dialog().getAttribute('closedby')).toBe('none');
  expect(fireEvent.keyDown(screen.getByRole('button', {name:'检查是否恢复'}), {key:'Escape', cancelable:true})).toBe(false);
  for (const seconds of [5,10,20,30,30]) {
    const calls = fetcher.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(seconds * 1000 - 1));
    expect(fetcher).toHaveBeenCalledTimes(calls);
    expect(dialog().open).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(fetcher).toHaveBeenCalledTimes(calls + 1);
  }
  fetcher.mockResolvedValueOnce(json(employee));
  await act(async () => check());
  expect(dialog()).toBeNull();
  expect(screen.getByText('authenticated|test-actor|')).toBeTruthy();
  expect(fetcher.mock.calls.every(([url,options]) => url === '/api/core/v1/me' && options.method === 'GET')).toBe(true);
});

it('恢复核对期间会话过期，延迟返回的旧身份不能恢复页面', async () => {
  let finish;
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(json(employee)).mockResolvedValueOnce(unavailable())
    .mockImplementationOnce(() => new Promise(resolve => {finish = resolve;})));
  render(<AuthProvider><Session/></AuthProvider>);
  await screen.findByText('authenticated|test-actor|');
  await act(async () => {await expect(coreRequest('/brands')).rejects.toMatchObject({status:503});});
  check();
  act(() => window.dispatchEvent(new CustomEvent('portal-auth-expired')));
  await act(async () => finish(json(employee)));
  expect(screen.getByText('anonymous||登录已失效，请重新登录。')).toBeTruthy();
  expect(dialog()).toBeNull();
});

it.each([
  [401, {}, 'anonymous||登录已失效，请重新登录。'],
  [403, {error:{code:'PERMISSION_DENIED'}}, 'error||没有此操作权限。'],
  [200, {...employee, status:'INACTIVE'}, 'error||没有此操作权限。'],
  [200, {...employee, employee_id:'other-actor'}, 'anonymous||登录账号已变更，请重新登录。'],
])('维护恢复时拒绝失效或变化的账号 %s %j', async (status, body, message) => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(json(employee)).mockResolvedValueOnce(unavailable())
    .mockResolvedValueOnce(json(body, status)));
  render(<AuthProvider><Session/></AuthProvider>);
  await screen.findByText('authenticated|test-actor|');
  await act(async () => {await expect(coreRequest('/brands')).rejects.toMatchObject({status:503});});
  expect(screen.getByText('authenticated|test-actor|')).toBeTruthy();
  const identities=[];
  const confirm=event=>identities.push(event.detail.employee_id);
  window.addEventListener('portal-auth-confirmed',confirm);
  try{
    window.dispatchEvent(new Event('portal-auth-check'));
    expect(identities).toEqual([]);
    check();
    await screen.findByText(message);
    expect(identities).toEqual(body?.employee_id==='other-actor'?['other-actor']:[]);
  }finally{window.removeEventListener('portal-auth-confirmed',confirm);}
  expect(dialog()).toBeNull();
  expect(screen.queryByText(/authenticated/)).toBeNull();
});

it('登录页面已打开后开始维护，点击登录停留在维护提示', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(json({error:{code:'UNAUTHENTICATED'}},401))
    .mockResolvedValueOnce(json(marker,200,true));
  vi.stubGlobal('fetch',fetcher);
  render(<App/>);
  fireEvent.click(await screen.findByRole('button',{name:'公司统一登录'}));
  await screen.findByRole('dialog',{name:'系统维护'});
  expect(fetcher.mock.calls.at(-1)[0]).toBe('/api/core/v1/maintenance-status');
});

it.each(['账号不匹配','复核期间换号','临时故障'])('恢复时拒绝不可信授权结果：%s', async kind => {
  let restoring = false;
  let switchAccount = false;
  vi.stubGlobal('fetch',vi.fn(async url => {
    if (url.endsWith('/me')) return json(switchAccount ? {...employee,employee_id:'other'} : employee);
    if (url.endsWith('/brands')) return json({items:[{brand_id:'alpha', name:'甲品牌', status:'ACTIVE'}],next_cursor:null});
    if (url.includes('/me/permissions')) {
      if (restoring && kind === '临时故障') return json({},503);
      if (restoring && kind === '复核期间换号') switchAccount = true;
      return json({employee_id:restoring && kind === '账号不匹配' ? 'other' : employee.employee_id,
        brand_id:'alpha',permissions:[],authorization_revision:1});
    }
    if (url.endsWith('/trigger')) return unavailable();
    return json({items:[],next_cursor:null});
  }));
  window.history.replaceState({}, '', '/workspace/feedback?brand_id=alpha');
  render(<App/>);
  await screen.findByText('甲品牌');
  const old = await screen.findByRole('heading',{name:'使用反馈'});
  await act(async () => {await expect(coreRequest('/trigger')).rejects.toMatchObject({status:503});});
  restoring = true;
  await act(async () => check());
  if (kind === '临时故障') {
    expect(dialog().open).toBe(true);
    expect(old.isConnected).toBe(true);
  } else {
    expect(dialog()).toBeNull();
    expect(old.isConnected).toBe(false);
    expect(screen.queryByText('甲品牌')).toBeNull();
  }
});

it.each(['历史','复查','切换标签页后的复查'])('员工版本未变、授权已过期时，恢复后重新读取%s，丢弃原结果', async kind => {
  const brand = 'e4df136a99874a164cf5910e8f8921c9';
  const actor = {...employee,employee_id:'employee-fixture'};
  const review = kind!=='历史';
  let secondCheck,meReads=0;
  let denied = false, reads = 0;
  vi.stubGlobal('fetch',vi.fn(async url=>{
    if(url.endsWith('/me')){
      if(denied && kind==='切换标签页后的复查' && ++meReads===2) return new Promise(resolve=>{secondCheck=resolve;});
      return json(actor);
    }
    if(url.endsWith('/trigger'))return unavailable();
    if(url.endsWith('/brands'))return json({items:[{brand_id:brand,name:'合成品牌',status:'ACTIVE'}],next_cursor:null});
    if(url.includes('/me/permissions'))return json({employee_id:actor.employee_id,brand_id:brand,permissions:[],authorization_revision:1});
    if(url.includes(review?'/me/review-collections/':'/me/platform-tasks')){
      ++reads;
      if(denied)return json({error:{code:'PERMISSION_DENIED'}},403);
      const row={task_id:'review-fixture',brand_id:brand,application_id:'p4-anf-hco-review',module_id:'P4'};
      return review ? json({...row,employee_id:actor.employee_id,revision:2,state:'COMPLETED',review_outcome:'FAIL',
        collection:{source_state:'NOT_CONNECTED',state:'UNKNOWN'}})
        : json({source:'core_executions',items:[{...row,execution_id:'dispatch-one',state:'FAILED',created_at:'2026-12-02T16:00:00Z'}],next_cursor:''});
    }
    return json({items:[],next_cursor:null});
  }));
  window.history.replaceState({},'',review?'/workspace/review-result?brand_id='+brand+'&task_id=review-fixture':'/workspace/history');
  render(<App/>);
  const previous=review ? await screen.findByRole('region',{name:'复查采集详情'}) : await screen.findByText('review-fixture');
  await act(async()=>{await expect(coreRequest('/trigger')).rejects.toMatchObject({status:503});});
  denied=true;
  const before=reads;
  await act(async()=>check());
  if(kind==='切换标签页后的复查'){
    expect(secondCheck).toBeTypeOf('function');
    const hidden=vi.spyOn(document,'hidden','get');
    try {
      hidden.mockReturnValue(true);
      fireEvent(document,new Event('visibilitychange'));
      hidden.mockReturnValue(false);
      fireEvent(document,new Event('visibilitychange'));
      await act(async()=>secondCheck(json(actor)));
      expect(dialog()?.open).toBe(true);
    } finally {
      hidden.mockRestore();
    }
    await act(async()=>check());
  }
  await waitFor(()=>expect(reads).toBeGreaterThan(before));
  expect(previous.isConnected).toBe(false);
  expect(dialog()).toBeNull();
  await screen.findByText(review?/无法查看这笔复查/:/当前账号无权查看此范围的派发记录/);
});
