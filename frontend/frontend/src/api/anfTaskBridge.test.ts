import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {installAnfTaskBridge} from './anfTaskBridge';
import {jobRequest, type Job} from './anfBrowserJobs';
import {ApiError} from './core';

vi.mock('./anfBrowserJobs', () => ({jobRequest: vi.fn()}));

const id = 'a'.repeat(32);
const binding = {preparation_id: 'test_1', preview_sha256: '0'.repeat(64), activity_id: 'P123'};
const claim_id = 'b'.repeat(32);
const request = {type: 'OPS_ANF_RPC_V2', id, op: 'get', brand: 'HCO', body: binding};
const receipt = {type: 'OPS_ANF_RPC_RESULT_V2', id};
const summary = {...binding, brand: 'HCO', status: 'RUNNING', stage: 'READ', read: 100, total: 137} as const;
const job: Job = {...summary, task_name: 'private', claim_id, result: {sheets: [], total: 137}};

let stop: () => void;
beforeEach(() => {
  vi.spyOn(window, 'postMessage').mockImplementation(() => {});
  vi.mocked(jobRequest).mockReset().mockResolvedValue(job);
  stop = installAnfTaskBridge();
});
afterEach(() => stop());

async function send(changes: object = {}, source: Window | null = window, origin = location.origin) {
  window.dispatchEvent(new MessageEvent('message', {source, origin, data: {...request, ...changes}}));
  await Promise.resolve();
}

it('忽略非本窗口、异源、其他消息及非法请求编号', async () => {
  await send({}, null);
  await send({}, window, 'https://external.test');
  await send({type: 'OPS_ANF_RPC_RESULT_V2'});
  for (const invalid of [1, [id], id.toUpperCase(), id.slice(1)]) await send({id: invalid});
  expect(jobRequest).not.toHaveBeenCalled();
  expect(window.postMessage).not.toHaveBeenCalled();
});

it('只回应同窗口同源的可用性探测，不查询任务或返回业务数据', async () => {
  const probe = {type: 'OPS_ANF_PROBE_V2', id};
  await send(probe, null);
  await send(probe, window, 'https://external.test');
  await send({...probe, id:'invalid'});
  expect(window.postMessage).not.toHaveBeenCalled();
  window.dispatchEvent(new MessageEvent('message', {source: window, origin: location.origin, data: probe}));
  expect(window.postMessage).toHaveBeenCalledWith({...receipt, ok: true}, location.origin);
  stop();
  await send(probe);
  expect(window.postMessage).toHaveBeenCalledTimes(1);
  expect(jobRequest).not.toHaveBeenCalled();
});

it('拒绝任意路径、建单、越界品牌及不完整的任务范围', async () => {
  for (const change of [
    {op: '/tasks'}, {op: 'create'}, {op: 'list'}, {op: 'toString'}, {brand: 'OTHER'},
    {body: null}, {body: {...binding, preparation_id: ''}}, {body: {...binding, activity_id: 'P'}},
    {body: {...binding, preview_sha256: '0'}}, {body: {...binding, url: 'https://external.test'}},
    {op: 'claim'}, {op: 'finish', body: {...binding, claim_id}},
    {op: 'progress', body: {...binding, claim_id, stage: 'READ', read: 200, total: 137}},
    {op: 'fail', body: {...binding, claim_id, stage: 'READ'}},
  ]) {
    await send(change);
    expect(window.postMessage).toHaveBeenLastCalledWith({...receipt, ok: false, status: 400}, location.origin);
  }
  expect(jobRequest).not.toHaveBeenCalled();
});

it('仅转发五项已绑定操作，回执省略任务名称、结果明细和其他字段', async () => {
  const worker = {...binding, claim_id};
  for (const [op, body] of [
    ['get', binding], ['get', worker], ['claim', worker],
    ['progress', {...worker, stage: 'READ'}],
    ['progress', {...worker, stage: 'READ', read: 100, total: 137}],
    ['finish', {...worker, capture: {total: 137}}],
    ['fail', {...worker, stage: 'FAILED'}],
  ] as const) {
    await send({op, body});
    expect(jobRequest).toHaveBeenLastCalledWith('HCO', op, body, expect.any(AbortSignal));
    expect(window.postMessage).toHaveBeenLastCalledWith({
      ...receipt, ok: true, job: op === 'claim' ? {...summary, claim_id} : summary,
    }, location.origin);
  }
  expect(jobRequest).toHaveBeenCalledTimes(7);
  expect(window.postMessage).toHaveBeenCalledTimes(7);
});

it('只在查询时转交中台预约状态，插件不能据本机时间提前取数', async () => {
  const scheduled_for = '2026-12-17T09:00:00+08:00';
  vi.mocked(jobRequest).mockResolvedValue({...job, scheduled_for});
  await send();
  expect(window.postMessage).toHaveBeenLastCalledWith({
    ...receipt, ok:true, job:{...summary, scheduled_for},
  }, location.origin);
  await send({op:'progress', body:{...binding, claim_id, stage:'READ'}});
  expect(window.postMessage).toHaveBeenLastCalledWith({...receipt, ok:true, job:summary}, location.origin);
  await send({body:{...binding, scheduled_for}});
  expect(window.postMessage).toHaveBeenLastCalledWith({...receipt, ok:false, status:400}, location.origin);
  expect(jobRequest).toHaveBeenCalledTimes(2);
});

it('AF 登录或权限失败只回状态，连接异常不重试', async () => {
  for (const status of [401, 403, 409, 0]) {
    vi.mocked(jobRequest).mockRejectedValueOnce(status ? new ApiError(status, 'private') : Error('private'));
    await send({brand: 'ANF'});
    expect(jobRequest).toHaveBeenLastCalledWith('ANF', 'get', binding, expect.any(AbortSignal));
    expect(window.postMessage).toHaveBeenLastCalledWith({...receipt, ok: false, status}, location.origin);
  }
  expect(jobRequest).toHaveBeenCalledTimes(4);
});

it('卸载时中止未完成调用，不再响应', async () => {
  const pending = send();
  stop();
  await pending;
  await send();
  expect(vi.mocked(jobRequest).mock.calls[0][3].aborted).toBe(true);
  expect(jobRequest).toHaveBeenCalledTimes(1);
  expect(window.postMessage).not.toHaveBeenCalled();
});
