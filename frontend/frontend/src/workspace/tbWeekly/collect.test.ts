import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {ApiError} from '../../api/core';
import {advance} from './collect';
import type {Kind, Run} from './api';

const identity = {
  task_id:'tb-week-sample', project:'ToryBurch线上精品店', start:'2023-12-31', end:'2024-01-06',
};
const original: Run = {
  ...identity, brand_id:'tb', employee_id:'fixture', rule_version:1, created_at:'2024-01-07T01:00:00Z',
  state:'COLLECTING', received:[], counts:{},
};
const partial: Run = {...original, received:['uv'], counts:{uv:32}};
const ready: Run = {...original, state:'READY', received:['uv','paid'], counts:{uv:32,paid:8}};
const done: Run = {...ready, state:'COMPLETED'};
const base = '/p1/tb/p1-tb-channel-weekly/api/weekly/' + original.task_id;
const uv = {...identity, widget:35605880, total:32};
const paid = {...identity, widget:35605737, total:8};
const fetcher = vi.fn<typeof fetch>();
const progress = vi.fn<(label:string)=>void>();
const steps:string[] = [];
const run = (task = original) => advance(task, new AbortController().signal, progress);

function plugin(...replies: (string | typeof uv)[]) {
  vi.spyOn(window,'postMessage').mockImplementation((message, origin) => {
    const {id,job,type} = message;
    const kind:Kind = job.kind;
    expect(type).toBe('TB_WEEKLY_READ');
    expect(origin).toBe(location.origin);
    expect(job).toEqual({...identity, kind, brand_id:'tb', employee_id:'fixture'});
    steps.push('read ' + kind);
    const reply = replies.shift();
    expect(reply).toBeDefined();
    const send = (type:string, result?:unknown) => window.dispatchEvent(new MessageEvent('message',{
      source:window, origin:location.origin, data:{id, type, result},
    }));
    send('TB_WEEKLY_CONNECTED');
    if (reply !== 'TIMEOUT') send('TB_WEEKLY_RESULT', typeof reply === 'string'
      ? {status:reply} : {status:'OK',capture:reply});
  });
}

function receipts(...results: (Run | DOMException)[]) {
  fetcher.mockImplementation(async (url, options) => {
    expect(String(url).startsWith(base)).toBe(true);
    steps.push(options?.method + String(url).slice(base.length));
    const result = results.shift();
    expect(result).toBeDefined();
    if (result instanceof DOMException) throw result;
    return Response.json(result);
  });
}

beforeEach(() => {
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
  vi.stubGlobal('fetch',fetcher);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  fetcher.mockReset();
  progress.mockReset();
  steps.length = 0;
});

it('只读同一周的两张表，按 UV、PAID 的顺序分别确认上传，最后生成一次', async () => {
  plugin(uv,paid);
  receipts(partial,ready,done);
  await expect(run()).resolves.toEqual(done);
  expect(steps).toEqual(['read uv','POST/sources/uv','read paid','POST/sources/paid','POST/finish']);
  expect(fetcher.mock.calls.map(([,init])=>JSON.parse(String(init?.body)))).toEqual([uv,paid,{}]);
});

it.each(['LOGIN','REOPEN','STORE'])('%s 等待后先核实收件，自动续办未收到的 PAID，已收 UV 不再读取', async status => {
  plugin(uv,status,paid);
  receipts(partial,partial,ready,done);
  const result = run();
  await vi.advanceTimersByTimeAsync(4999);
  expect(progress).toHaveBeenLastCalledWith(expect.stringContaining('自动继续'),expect.stringMatching(/^等待/));
  expect(steps).toEqual(['read uv','POST/sources/uv','read paid']);
  await vi.advanceTimersByTimeAsync(1);
  await expect(result).resolves.toEqual(done);
  expect(steps).toEqual(['read uv','POST/sources/uv','read paid','GET','read paid','POST/sources/paid','POST/finish']);
});

it('重新打开有数时已收到第二张表，直接生成，不重复读取或上传', async () => {
  plugin('REOPEN');
  receipts(ready,done);
  const result = run(partial);
  await vi.advanceTimersByTimeAsync(5000);
  await expect(result).resolves.toEqual(done);
  expect(steps).toEqual(['read paid','GET','POST/finish']);
});

it.each([{task_id:'other'},{start:'2023-12-24'},{end:'2024-01-13'},{project:'其他店铺'},{widget:paid.widget}])(
  '拒绝任务、日期、店铺或来源不匹配的采集结果 %j', async mismatch => {
    plugin({...uv,...mismatch});
    await expect(run()).rejects.toBeInstanceOf(ApiError);
    expect(fetcher).not.toHaveBeenCalled();
  },
);

it('插件返回 DENIED 立即停止，禁止再读或上传', async () => {
  plugin('DENIED');
  await expect(run()).rejects.toMatchObject({status:403});
  expect(steps).toEqual(['read uv']);
  expect(fetcher).not.toHaveBeenCalled();
});

it('插件返回 RECHECK 后只查原任务，两表已经接收时直接生成', async () => {
  plugin('RECHECK');
  receipts(ready,done);
  await expect(run(partial)).resolves.toEqual(done);
  expect(steps).toEqual(['read paid','GET','POST/finish']);
});

it('RECHECK 未确认收件时保留待核状态，不重复上传', async () => {
  plugin('RECHECK');
  receipts(partial);
  await expect(run(partial)).rejects.toThrow('明细接收结果待确认');
  expect(steps).toEqual(['read paid','GET']);
});

it('上传和生成超时均先查询原任务，回执已确认则不重复写入', async () => {
  const timeout = new DOMException('timeout','TimeoutError');
  plugin(uv,paid);
  receipts(timeout,partial,timeout,ready,timeout,done);
  await expect(run()).resolves.toEqual(done);
  expect(steps).toEqual(['read uv','POST/sources/uv','GET','read paid','POST/sources/paid','GET','POST/finish','GET']);
});

it('上传超时且查不到收件时不重复写入，也不继续读下一张表', async () => {
  plugin(uv);
  receipts(new DOMException('timeout','TimeoutError'),original);
  await expect(run()).rejects.toThrow('明细接收结果待确认');
  expect(steps).toEqual(['read uv','POST/sources/uv','GET']);
});

it('插件已连接但没有采集结果，等待超时后不发送写请求', async () => {
  plugin('TIMEOUT');
  const timedOut = expect(run()).rejects.toThrow('读取有数超时');
  await vi.advanceTimersByTimeAsync(60000);
  await timedOut;
  expect(fetcher).not.toHaveBeenCalled();
});
