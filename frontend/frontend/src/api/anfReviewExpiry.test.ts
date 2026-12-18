import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {anfApplication, type AnfScope} from './anfReview';
import {expiredAnfExecution} from './anfReviewExpiry';

const scope: AnfScope = {employee_id:'owner', brand_id:'e4df136a99874a164cf5910e8f8921c9',
  application_id:anfApplication, shop_id:'ANF0S01'};
const hco = {brand_id:'ac21743329a6a4f80f7be4438c19c5ef', shop_id:'HCO0S01'};
const owner = {employee_id:scope.employee_id, status:'ACTIVE'};
const expired = {brand_id:scope.brand_id, application_id:anfApplication, module_id:'P4',
  task_id:'task', execution_id:'run', state:'EXPIRED', source_state:'NOT_CONNECTED', business_state:'UNKNOWN'};
const reply = (data:unknown, status = 200) => new Response(JSON.stringify(data), {status});
const check = (signal = new AbortController().signal) => expiredAnfExecution(scope, 'task', 'run', signal);

beforeEach(() => { vi.stubGlobal('fetch', vi.fn()); });
afterEach(() => {
  const calls = vi.mocked(fetch).mock.calls;
  vi.unstubAllGlobals();
  expect(calls.every(([, options]) => options?.method === 'GET' && options.body === undefined)).toBe(true);
});

it.each([scope, {...scope, ...hco}])('只凭本人匹配的 Core 派发确认过期，无需原表 $shop_id', async current => {
  const {signal} = new AbortController();
  vi.mocked(fetch).mockResolvedValueOnce(reply({...expired, brand_id:current.brand_id})).mockResolvedValueOnce(reply(owner));
  expect(await expiredAnfExecution(current, 'task', 'run', signal)).toBe(true);
  expect(vi.mocked(fetch).mock.calls.map(([url, options]) => [url, options?.signal])).toEqual([
    ['/api/core/v1/me/platform-tasks/run', signal], ['/api/core/v1/me', signal],
  ]);
});

it.each([
  {state:'AUTH_EXPIRED'}, {state:'QUEUED', expires_at:'2000-01-01T00:00:00Z', error_code:'EXECUTION_EXPIRED'},
  {state:'RUNNING'}, {state:'OUTCOME_UNKNOWN'}, {state:'CANCELLED'}, {state:undefined},
  {brand_id:hco.brand_id}, {application_id:'other'}, {module_id:'P3'}, {module_id:undefined},
  {task_id:'other'}, {execution_id:'other'}, {employee_id:'other'},
])('状态或归属不符时不认定原派发已过期 %o', async patch => {
  vi.mocked(fetch).mockResolvedValueOnce(reply({...expired, ...patch})).mockResolvedValueOnce(reply(owner));
  expect(await check()).toBe(false);
  expect(fetch).toHaveBeenCalledTimes(patch.state==='QUEUED'?2:1);
});

it.each([{employee_id:'other'}, {employee_id:undefined}, {status:'INACTIVE'}, {status:undefined}])(
  '本人登录未核实，保留旧执行 %o', async patch => {
    vi.mocked(fetch).mockResolvedValueOnce(reply(expired)).mockResolvedValueOnce(reply({...owner, ...patch}));
    expect(await check()).toBe(false);
  });

it.each([403, 404, 503])('HTTP %i 即使附带过期信息也不能确认', async status => {
  vi.mocked(fetch).mockResolvedValueOnce(reply(expired, status)).mockResolvedValueOnce(reply(owner));
  expect(await check()).toBe(false);
});

it('核实本人时断网或取消，不采用迟到的回执', async () => {
  const controller = new AbortController();
  vi.mocked(fetch).mockResolvedValueOnce(reply(expired)).mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce(reply(expired)).mockImplementationOnce(async () => {
      controller.abort();
      return reply(owner);
    });
  expect(await check()).toBe(false);
  expect(await check(controller.signal)).toBe(false);
});

it('缺少任务编号、执行编号非法或请求已取消时不发起查询', async () => {
  const controller = new AbortController();
  expect(await expiredAnfExecution(scope, '', 'run', controller.signal)).toBe(false);
  expect(await expiredAnfExecution(scope, 'task', '../me', controller.signal)).toBe(false);
  controller.abort();
  expect(await check(controller.signal)).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});
