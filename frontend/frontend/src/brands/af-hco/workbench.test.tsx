import {webcrypto} from 'node:crypto';
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import type {WorkbenchLaunchContext} from '../../workspace/appRegistry';
import {AF_BRAND_ID, HCO_BRAND_ID, scopeFor} from './constants';
import AfHcoLaunchPanel from './AfHcoLaunchPanel';
import {reviewApi} from './api';
import {collect, rpc} from './collector';
import {runReview, type Submission} from './recovery';

const scope = scopeFor(AF_BRAND_ID);
const employee = 'owner';
const context: WorkbenchLaunchContext = {
  employee, brandId: AF_BRAND_ID, isSuperadmin: false, entry: 'PAIRED_REVIEW', templateId: '',
  taskName: '冬季复查', plannedTime: null, reminderTime: null, notify: false, sensitive: false,
  application: {application_id: scope.application_id, module_id: 'P4', name: '活动复查', active: true,
    revision: 1, actions: ['view','execute','file.upload']},
};
const key = 'af-hco-review:' + employee + ':' + AF_BRAND_ID;
const file = new File(['book'], 'book.xlsx');
const hash = 'a'.repeat(64);
const preview_sha256 = 'b'.repeat(64);
const book = {scope, standard_sha256: hash, file_name: file.name, sheets: ['冬季','秋季'].map(name => ({
  name, valid: true, fields: {flag: 1}, header_row: 2, price_flag_options: [{value: 'RL', count: 8}, {value: 'FP', count: 1}],
  headers: [{index: 1, label: 'Price Flag', letter: 'B'}, {index: 2, label: '类别', letter: 'C'}],
}))};
const preparation = {task_id: 'task1', employee_id: employee, original_state: 'VERIFIED', file_id: 'original', key: 'k'};
const input: Submission = {
  file, fingerprint: hash, setup: {display_name: context.taskName, notification: null},
  plan: {dispatch_issued_at: new Date().toISOString(), execution_device: 'browser', preview_sha256, header_row: 2,
    parameters: {sheets: ['冬季'], baseline_sheet: null, filters: [], product_source: 'DATA_QUERY', activity_id: 'P9'}},
};
const draft = {...scope, task_id: 'task1', employee_id: employee, standard_sha256: hash,
  execution_contract: 'paired-review-v1', state: 'DRAFT', preparation_state: 'DRAFT'};
const frozen = {...draft, ...input.plan, state: 'FROZEN', preparation_state: 'FROZEN'};
const binding = {preparation_id: 'task1', activity_id: 'P9', preview_sha256};
const receipt = {task_id: 'task1', execution_id: 'exec1', dispatch_state: 'QUEUED'};
const queued = {...binding, brand: scope.brand, task_name: context.taskName, execution_id: 'exec1', stage: 'QUEUED', status: 'QUEUED', read: 0, total: 0};
const running = {...queued, status: 'RUNNING', stage: 'READ'};
const result = {activity_id: 'P9', sheets: [{sheet_name: '冬季', missing_in_activity: ['001'], status: 'MISMATCH'}]};
const completed = {...running, status: 'COMPLETED', result};
const target = {id: 'P9', deadline_status: 'UNCONFIRMED', reason: 'ID_MISMATCH', effective_end: null};
const capture = {brand: scope.brand, shop_id: scope.shop_id, activity_id: 'P9', total: 1,
  pages: [{number: 1, codes: ['001']}], first_codes: ['001'], last_codes: ['001'],
  evidence: {target, peers: [{...target, id: 'P8'}], scan: [target]}};
const monitor = {message: vi.fn(), onStop: vi.fn()};
const api = () => reviewApi(scope, new AbortController().signal);

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('navigator', {locks: {request: (_: string, options: object, work: (lock: object) => unknown) => work({})}});
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function bridge(callback: (action: string) => object | undefined) {
  return vi.spyOn(window, 'postMessage').mockImplementation(request => {
    const data = callback(request.action);
    if (!data) return;
    const reply = {kind: 'OPS_WORKSTATION_RPC_RESULT_V1', namespace: request.namespace,
      requestId: request.requestId, ok: true, data};
    window.dispatchEvent(new MessageEvent('message', {origin: location.origin, source: window, data: reply}));
  });
}
function backend(previewHeaders?: HeadersInit) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const path = new URL(String(url), location.origin).pathname;
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    switch (path.split('/').at(-1)) {
      case 'pilot-shops': return Response.json({items: [{shop_id: scope.shop_id, label: 'AF'}]});
      case 'tasks': return Response.json({items: [], next_cursor: null});
      case 'workbook-inspections': return Response.json(book);
      case 'workbook-filter-values': return Response.json({...book, sheet_name: '冬季', column_index: 2,
        header: '类别', values: [{label: '外套', key: 's:外套', count: 2}]});
      case 'workbook-previews': return Response.json({...book, preview_sha256, sheets: [
        {sheet_name: '冬季', matched_rows: 2, unique_count: 2, periods: [{value: '12/1-12/22', count: 2}]},
      ]}, {headers: previewHeaders});
      case 'workbook-preparations': return Response.json({...book, preparation: {...preparation, key: headers.get('Idempotency-Key')}});
      case 'freeze': return Response.json({...frozen, ...body});
      case 'my-review-executions': return Response.json(receipt, {status: 202});
      case 'browser-comparisons': {
        switch (headers.get('X-Anf-Job')) {
          case 'create': return Response.json(queued);
          case 'claim': return Response.json({...running, claim_id: body.claim_id});
          case 'finish': return Response.json(completed);
        }
      }
    }
    throw Error('意外请求 ' + path);
  });
}
async function selectBook(selected = file) {
  const upload = await screen.findByLabelText(/Excel 原表/);
  await waitFor(() => expect(upload.matches(':disabled')).toBe(false));
  fireEvent.change(upload, {target: {files: [selected]}});
  fireEvent.change(screen.getByLabelText('表头行'), {target: {value: '2'}});
  fireEvent.click(screen.getByText('识别工作表'));
}
it('内存预览、基准、逐列筛选、冻结、执行绑定和插件采集只用同一原单', async () => {
  const get = backend();
  const send = bridge(action => action === 'preflight' ? {ok: true} : capture);
  render(<AfHcoLaunchPanel {...context}/>);
  await selectBook();
  fireEvent.click(await screen.findByLabelText(/冬季/));
  fireEvent.change(screen.getByLabelText(/添加筛选列/), {target: {value: '2'}});
  fireEvent.click(await screen.findByLabelText(/外套/));
  fireEvent.change(screen.getByLabelText(/阶段累计基准/), {target: {value: '秋季'}});
  fireEvent.click(screen.getByText('预览核对范围'));
  await screen.findByText(/12\/1-12\/22/);
  expect(get.mock.calls.every(([url]) => !String(url).includes('preparations'))).toBe(true);
  const find = (part: string) => get.mock.calls.find(([url]) => String(url).includes(part))![1]!;
  const form = find('workbook-previews').body as FormData;
  expect(form.get('header_row')).toBe('2');
  const selection = JSON.parse(String(form.get('selection')));
  expect(selection).toMatchObject({sheets: ['冬季'], baseline_sheet: '秋季', filters: [
    {price_flags: ['RL'], columns: [{column_index: 2, values: ['s:外套']}]}, {sheet_name: '秋季'},
  ]});
  fireEvent.change(screen.getByLabelText('活动编号'), {target: {value: 'p9'}});
  fireEvent.click(screen.getByText('冻结原表并创建任务'));
  expect(await screen.findByText(/复制活动中缺少/)).toBeTruthy();
  const freeze = JSON.parse(String(find('/freeze').body));
  expect(freeze.parameters).toEqual({...selection, activity_id: 'P9', product_source: 'DATA_QUERY'});
  expect(new Headers(find('workbook-preparations').headers).get('Idempotency-Key'))
    .toBe(new Headers(find('/freeze').headers).get('Idempotency-Key'));
  expect(JSON.parse(String(find('my-review-executions').body))).toMatchObject({task_id: 'task1',
    issued_at: freeze.dispatch_issued_at, browser_setup: input.setup, task_type: 'review_browser'});
  expect(send.mock.calls.map(([msg]) => msg.action)).toEqual(['preflight', 'startReview']);
  expect(send.mock.calls[1][0]).toMatchObject({kind: 'OPS_WORKSTATION_RPC_V1', namespace: 'af-hco-review',
    payload: {brand: 'ANF', activityId: 'P9'}});
  const jobs = get.mock.calls.filter(([url]) => String(url).includes('browser-comparisons'));
  expect(jobs.map(([, init]) => new Headers(init?.headers).get('X-Anf-Job'))).toEqual(['create','claim','finish']);
  const requests = jobs.map(([, init]) => JSON.parse(String(init?.body)));
  expect(requests[0]).toMatchObject({...binding, execution_id: 'exec1'});
  expect(requests[2].claim_id).toBe(requests[1].claim_id);
  expect(requests[2].capture.evidence.target).toEqual({id: 'P9', deadline_status: 'UNCONFIRMED'});
  expect(JSON.stringify(requests[2])).not.toMatch(/effective_end|ID_MISMATCH/);
  expect(localStorage.getItem(key)).toBeNull();
});

it.each([30, -30, 0])('本机时钟偏差 %i 秒时，冻结和派发沿用服务端时间并保留 30 分钟有效期', async skew => {
  const serverMs = Date.parse('2026-12-26T05:45:10Z');
  vi.useFakeTimers({toFake: ['Date']});
  vi.setSystemTime(serverMs + skew * 1000);
  const get = backend({Date: new Date(serverMs).toUTCString()});
  bridge(action => action === 'preflight' ? {ok: true} : capture);
  render(<AfHcoLaunchPanel {...context}/>);
  await selectBook();
  fireEvent.click(await screen.findByLabelText(/冬季/));
  fireEvent.click(screen.getByText('预览核对范围'));
  await screen.findByText(/12\/1-12\/22/);
  fireEvent.change(screen.getByLabelText('活动编号'), {target: {value: 'P9'}});
  fireEvent.click(screen.getByText('冻结原表并创建任务'));
  await screen.findByText(/复制活动中缺少/);

  const postBody = (path: string) => {
    const call = get.mock.calls.find(([url, init]) => init?.method === 'POST' && String(url).includes(path));
    return JSON.parse(String(call?.[1]?.body));
  };
  const freeze = postBody('/freeze');
  const dispatch = postBody('/automation/my-review-executions');
  expect(freeze.dispatch_issued_at).toBe(new Date(serverMs - 5000).toISOString());
  expect(dispatch.issued_at).toBe(freeze.dispatch_issued_at);
  expect(Date.parse(dispatch.expires_at)).toBe(Date.parse(dispatch.issued_at) + 1800000);
});

it.each([undefined, 'invalid-date'])('响应 Date 为 %s 时回退到本机时间减 5 秒', async date => {
  const localMs = Date.parse('2026-12-26T06:00:00.123Z');
  vi.useFakeTimers({toFake: ['Date']});
  vi.setSystemTime(localMs);
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({items: [{shop_id: scope.shop_id}]},
    {headers: date ? {Date: date} : undefined}));
  const client = api();
  await client.shop();
  expect(client.issuedAt()).toBe(new Date(localMs - 5000).toISOString());
});

it('超过 20 MB 在上传前拒绝，换品牌清空表单并验证店铺', async () => {
  const get = backend();
  const {rerender} = render(<AfHcoLaunchPanel {...context}/>);
  const oversized = new File(['x'], 'large.xlsx');
  Object.defineProperty(oversized, 'size', {value: 20 * 1024 ** 2 + 1});
  await selectBook(oversized);
  expect((await screen.findByRole('alert')).textContent).toContain('20 MB');
  expect(get).toHaveBeenCalledTimes(2);
  rerender(<AfHcoLaunchPanel {...context} brandId={HCO_BRAND_ID}/>);
  expect(screen.queryByLabelText('表头行')).toBeNull();
  expect((await screen.findByRole('alert')).textContent).toContain('不符');
  expect(get.mock.calls.at(-1)?.[0]).toContain('shop_id=HCO0S01');
});

it('更改价格标使预览失效，敏感操作不能建单', async () => {
  backend();
  render(<AfHcoLaunchPanel {...context} sensitive/>);
  await selectBook();
  fireEvent.click(await screen.findByLabelText(/冬季/));
  fireEvent.click(screen.getByText('预览核对范围'));
  await screen.findByText(/不支持敏感操作/);
  fireEvent.change(screen.getByLabelText('活动编号'), {target: {value: 'P123'}});
  expect(screen.getByRole<HTMLButtonElement>('button', {name: /冻结/}).disabled).toBe(true);
  fireEvent.click(screen.getByLabelText(/FP/));
  expect(screen.queryByText(/12\/1-12\/22/)).toBeNull();
});

it('同源请求严格匹配来源窗口、命名空间和编号', async () => {
  const send = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
  const pending = rpc(api(), 'P9', 'status');
  const [{requestId, namespace}, origin] = send.mock.calls[0];
  expect(origin).toBe(location.origin);
  const data = {kind: 'OPS_WORKSTATION_RPC_RESULT_V1', ok: true, requestId, namespace, data: {ok: false}};
  for (const event of [{origin: 'https://example.invalid'}, {source: null}, {data: {...data, namespace: 'invalid'}},
    {data: {...data, requestId: 'wrong'}}]) {
    window.dispatchEvent(new MessageEvent('message', {origin: location.origin, source: window, data, ...event}));
  }
  window.dispatchEvent(new MessageEvent('message', {origin: location.origin, source: window, data: {...data, data: {ok: true}}}));
  expect(await pending).toEqual({ok: true});
});

it('进度按读取数上报，用户停止后只取消原任务', async () => {
  vi.useFakeTimers();
  let stop: (() => void) | undefined;
  let stopped = false;
  const send = bridge(action => {
    if (action === 'startReview') return;
    if (action === 'stopReview') stopped = true;
    return {ok: true, running: !stopped, progress: {read: 11, total: 22}};
  });
  const client = api();
  const update = vi.spyOn(client, 'update').mockResolvedValue({...running, status: 'CANCELLED'});
  const job = collect(client, binding, 'a'.repeat(32), {message: monitor.message, onStop: callback => {stop = callback;}});
  await vi.advanceTimersByTimeAsync(2000);
  expect(update).toHaveBeenCalledWith('progress', expect.objectContaining({read: 11, total: 22}));
  stop!();
  const {namespace, requestId} = send.mock.calls[0][0];
  window.dispatchEvent(new MessageEvent('message', {origin: location.origin, source: window,
    data: {kind: 'OPS_WORKSTATION_RPC_RESULT_V1', namespace, requestId, ok: false}}));
  expect((await job).status).toBe('CANCELLED');
  expect(update).toHaveBeenLastCalledWith('cancel', binding);
});

it('失去归档回执后即使原单未查到，也不重发或清锁', async () => {
  bridge(() => ({ok: true}));
  const client = api();
  vi.spyOn(client, 'list').mockResolvedValue([]);
  const archive = vi.spyOn(client, 'archive').mockRejectedValue(Error('断网'));
  await expect(runReview(client, employee, monitor, input)).rejects.toThrow();
  const saved = localStorage.getItem(key);
  expect(saved).toContain('"phase":"archive"');
  const get = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({scope, status: 'NOT_FOUND'}));
  await expect(runReview(client, employee, monitor, input)).rejects.toThrow();
  expect(localStorage.getItem(key)).toBe(saved);
  expect(archive).toHaveBeenCalledOnce();
  expect(get.mock.calls[0][1]?.method).toBe('GET');
});

it('归档待确认不冻结，确认后只沿用原文件与准备单', async () => {
  const client = api();
  localStorage.setItem(key, JSON.stringify({phase: 'archive', key: 'k', fingerprint: hash, plan: input.plan, setup: input.setup}));
  vi.spyOn(client, 'lookup').mockResolvedValue(draft);
  vi.spyOn(client, 'archived').mockResolvedValueOnce({...preparation, original_state: 'PENDING'}).mockResolvedValue(preparation);
  const freeze = vi.spyOn(client, 'freeze').mockRejectedValue(Error('断网'));
  await expect(runReview(client, employee, monitor)).rejects.toThrow(/归档回执/);
  expect(freeze).not.toHaveBeenCalled();
  await expect(runReview(client, employee, monitor)).rejects.toThrow('断网');
  await expect(runReview(client, employee, monitor)).rejects.toThrow();
  expect(freeze).toHaveBeenCalledExactlyOnceWith('task1','k',input.plan);
});

it('派发回执断网后只读查询，确认已派发后继续原单', async () => {
  const client = api();
  localStorage.setItem(key, JSON.stringify({phase: 'dispatch', id: 'task1', key: 'k', fingerprint: hash, plan: input.plan, setup: input.setup}));
  vi.spyOn(client, 'lookup').mockResolvedValue(frozen);
  const dispatch = vi.spyOn(client, 'dispatch');
  vi.spyOn(client, 'receipt').mockRejectedValueOnce(Error('断网')).mockResolvedValue(receipt);
  const update = vi.spyOn(client, 'update').mockResolvedValueOnce(queued)
    .mockImplementationOnce(async (_, body) => ({...running, ...body})).mockResolvedValueOnce(completed);
  bridge(action => action === 'preflight' ? {ok: true} : capture);
  await expect(runReview(client, employee, monitor)).rejects.toThrow();
  expect(update).not.toHaveBeenCalled();
  expect((await runReview(client, employee, monitor)).kind).toBe('done');
  expect(dispatch).not.toHaveBeenCalled();
  expect(update.mock.calls.map(([action]) => action)).toEqual(['create','claim','finish']);
});

it.each(['af-hco-review-v1', undefined])('历史草稿、桌面记录和已终结浏览器任务不阻塞新建 %s', async execution_contract => {
  const client = api();
  const legacy = {...draft, execution_contract};
  vi.spyOn(client, 'list').mockResolvedValue([
    legacy, {...legacy, state: 'AWAITING_ORIGINAL'}, {...legacy, state: 'QUEUED'},
    ...['COMPLETED', 'CANCELLED', 'FAILED'].map(status => ({
      ...legacy, state: 'INCOMPLETE', browser_job: {...completed, status},
    })),
  ]);
  await expect(runReview(client, employee, monitor)).resolves.toEqual({kind: 'ready'});
});

it.each([queued, running])('老浏览器 $status 即使顶层已完成也必须核对原单', async browser_job => {
  const client = api();
  const old = {...frozen, state: 'COMPLETED', execution_contract: 'af-hco-review-v1', browser_job};
  vi.spyOn(client, 'list').mockResolvedValue([old]);
  const task = vi.spyOn(client, 'task').mockResolvedValue(old);
  await expect(runReview(client, employee, monitor)).rejects.toThrow(/不符/);
  expect(task).toHaveBeenCalledExactlyOnceWith(old.task_id);
});

it.each(['paired-review-v1', 'other-contract'])('新契约 %s 不跳过在途状态或浏览器状态冲突', async execution_contract => {
  const client = api();
  const list = vi.spyOn(client, 'list');
  const active = {...draft, task_id: 'other'};
  const stages = ['AWAITING_ORIGINAL', 'DRAFT', 'FROZEN', 'QUEUED', 'RUNNING'];
  for (const item of [...stages.map(state => ({state})), {state: 'COMPLETED', browser_job: running}]) {
    list.mockResolvedValue([active, {...draft, execution_contract, ...item}]);
    await expect(runReview(client, employee, monitor)).rejects.toThrow(/多条在途记录/);
  }
});

it('恢复弹窗展示明细，已清理时只显示摘要', async () => {
  const task = {...draft, state: 'EXECUTION_COMPLETED', result: {complete: true}, review_result: result};
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({items: [{shop_id: scope.shop_id}]}))
    .mockResolvedValueOnce(Response.json(task))
    .mockResolvedValueOnce(Response.json({items: [{shop_id: scope.shop_id}]}))
    .mockResolvedValueOnce(Response.json({...task, retention_state: 'DETAIL_PRUNED', summary: {total: 8}}));
  localStorage.setItem(key, JSON.stringify({id: task.task_id, phase: 'queued'}));
  const panel = render(<AfHcoLaunchPanel {...context}/>);
  expect((await screen.findByRole<HTMLButtonElement>('button', {name: /复制/})).disabled).toBe(false);
  panel.unmount();
  localStorage.setItem(key, JSON.stringify({id: task.task_id, phase: 'queued'}));
  render(<AfHcoLaunchPanel {...context}/>);
  expect(await screen.findByText(/活动商品 8 个/)).toBeTruthy();
  expect(screen.queryByRole('button', {name: /复制/})).toBeNull();
});

it('本地缺记录时查完所有分页，在途任务不重采，不因超时清锁', async () => {
  const row = {...frozen, state: 'RUNNING', browser_job: running, execution_id: 'exec1'};
  const get = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({items: [], next_cursor: '1'}))
    .mockResolvedValueOnce(Response.json({items: [row], next_cursor: null}))
    .mockResolvedValueOnce(Response.json(row))
    .mockResolvedValueOnce(Response.json({...running, expires_at: 0}));
  expect((await runReview(api(), employee, monitor, input)).kind).toBe('waiting');
  expect(get.mock.calls.every(([,options]) => options?.method === 'GET')).toBe(true);
  expect(get.mock.calls[1][0]).toContain('cursor=1');
  expect(localStorage.getItem(key)).toContain('task1');
});

it('离线期间保留采集结果，联网后核对领取记录再首次提交比对', async () => {
  const client = api();
  vi.stubGlobal('navigator', {onLine: false});
  const send = bridge(() => capture);
  const job = vi.spyOn(client, 'job').mockResolvedValue(running);
  const update = vi.spyOn(client, 'update').mockResolvedValue(completed);
  const message = vi.fn();
  const claim = 'a'.repeat(32);
  const pending = collect(client, binding, claim, {...monitor, message});
  await vi.waitFor(() => expect(message).toHaveBeenCalledWith(expect.stringContaining('网络已断开')));
  expect(update).not.toHaveBeenCalled();
  window.dispatchEvent(new Event('online'));
  await expect(pending).resolves.toEqual(completed);
  expect(job).toHaveBeenCalledExactlyOnceWith('task1', claim);
  expect(send).toHaveBeenCalledOnce();
  expect(update).toHaveBeenCalledExactlyOnceWith('finish', expect.objectContaining({claim_id: claim}));
});

it('插件返回跨店铺结果时不提交', async () => {
  const client = api();
  bridge(() => ({...capture, shop_id: 'HCO0S01'}));
  const update = vi.spyOn(client, 'update');
  await expect(collect(client, binding, 'a'.repeat(32), monitor)).rejects.toThrow(/不符/);
  expect(update).not.toHaveBeenCalled();
});

it('其他窗口持有锁时不发送任何请求', async () => {
  vi.stubGlobal('navigator', {locks: {request: (_: string, options: object, work: (lock: null) => unknown) => work(null)}});
  const get = vi.spyOn(globalThis, 'fetch');
  expect((await runReview(api(), employee, monitor, input)).kind).toBe('waiting');
  expect(get).not.toHaveBeenCalled();
});

it('已领取任务的执行编号与本地原单不符时保留记录', async () => {
  const client = api();
  localStorage.setItem(key, JSON.stringify({id: 'task1', phase: 'claim'}));
  vi.spyOn(client, 'task').mockResolvedValue({...frozen, state: 'COMPLETED',
    execution_id: 'different', browser_job: completed});
  await expect(runReview(client, employee, monitor)).rejects.toThrow(/不符/);
  expect(localStorage.getItem(key)).toContain('task1');
});

it('排期必须等待 Core 确认进入队列才领取', async () => {
  const client = api();
  const row = {...frozen, state: 'QUEUED', browser_job: queued, execution_id: 'exec1'};
  vi.spyOn(client, 'list').mockResolvedValue([row]);
  vi.spyOn(client, 'task').mockResolvedValue(row);
  vi.spyOn(client, 'job').mockResolvedValue(queued);
  vi.spyOn(client, 'receipt').mockResolvedValue({...receipt, dispatch_state: 'SCHEDULED'});
  const update = vi.spyOn(client, 'update');
  expect((await runReview(client, employee, monitor)).kind).toBe('waiting');
  expect(update).not.toHaveBeenCalled();
});
