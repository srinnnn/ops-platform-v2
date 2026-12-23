import {afterEach, expect, it, vi} from 'vitest';
import {verifyActivity} from './anfPreflight';
import type {AnfScope} from './anfReview';

const anf: AnfScope = {brand_id:'e4df136a99874a164cf5910e8f8921c9', application_id:'p4-anf-hco-review',
  shop_id:'ANF0S01', employee_id:'owner'};
const hco = {...anf, brand_id:'ac21743329a6a4f80f7be4438c19c5ef', shop_id:'HCO0S01'};
const origin = window.location.origin;
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

function start(scope = hco) {
  const post = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
  const control = new AbortController();
  const result = verifyActivity(scope, 'P34348', control.signal);
  const brand = scope === hco ? 'HCO' : 'ANF';
  const requestId = post.mock.calls[0]?.[0].requestId;
  expect(requestId).toMatch(/^[a-f0-9]{32}$/);
  expect(post).toHaveBeenCalledWith({type:'OPS_ANF_PREFLIGHT_V2',requestId,brand,employeeId:'owner',activityId:'P34348'},origin);
  function reply(values = {}, event = {}) {
    const data = {type:'OPS_ANF_PREFLIGHT_RESULT_V2', requestId, brand, activityId:'P34348', ok:true, code:'MATCH', version:'0.2.4', ...values};
    window.dispatchEvent(new MessageEvent('message', {data, source:window, origin, ...event}));
  }
  return {control, result, reply};
}

it.each([anf,hco])('仅接受本人窗口的本次活动匹配回执 $shop_id', async scope => {
  const {result,reply} = start(scope);
  reply({ok:false},{origin:'https://other.invalid'});
  reply({ok:false},{source:null});
  for (const key of ['type','requestId','brand','activityId']) reply({[key]:'other',ok:false});
  reply();
  await expect(result).resolves.toBeUndefined();
});

it.each([[hco,'ANF','AF','HCO'],[anf,'HCO','HCO','AF']] as const)('跨品牌时说明正确品牌与当前品牌', async (scope,actualBrand,right,wrong) => {
  const {result,reply} = start(scope);
  reply({ok:false,code:'BRAND_MISMATCH',actualBrand});
  await expect(result).rejects.toThrow('活动 P34348 仅适用于 '+right+'，当前选择的是 '+wrong);
});

it.each([anf,hco])('已终止活动在派单前说明原因 $shop_id', async scope => {
  const {result,reply} = start(scope);
  reply({ok:false,code:'TERMINATED'});
  await expect(result).rejects.toThrow('活动 P34348 已终止，无法派发复查任务');
});

it.each([undefined,'0.2.3','0.2.8'])('旧插件或无版本匹配回执不可派单 %s',async version=>{
  const {result,reply}=start();
  reply({version});
  await expect(result).rejects.toThrow('请使用原业务工具');
});

it.each([{ok:false},{ok:1},{code:'UNKNOWN'},{actualBrand:'ANF'},
  {code:'TERMINATED'},{ok:false,code:'TERMINATED',actualBrand:'ANF'}])('不采信含糊、矛盾的回执',async values=>{
  const {result,reply} = start();
  reply(values);
  await expect(result).rejects.toThrow('未能确认');
});

it('取消后忽略迟到回执，20 秒无响应提示检查业务工具',async()=>{
  vi.useFakeTimers();
  const first = start();
  first.control.abort();
  first.reply();
  await expect(first.result).rejects.toMatchObject({name:'AbortError'});
  expect(vi.getTimerCount()).toBe(0);
  vi.restoreAllMocks();
  const pending = expect(start().result).rejects.toThrow('原业务工具');
  vi.advanceTimersByTime(20000);
  await pending;
});

it('错店或编号不合法时不发送消息',async()=>{
  const post = vi.spyOn(window, 'postMessage');
  const {signal} = new AbortController();
  await expect(verifyActivity({...hco,shop_id:anf.shop_id},'P1',signal)).rejects.toThrow('店铺');
  await expect(verifyActivity(anf,'P1/',signal)).rejects.toThrow('编号');
  expect(post).not.toHaveBeenCalled();
});
