import {act,cleanup,renderHook,waitFor} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {registeredReviewTool,useReviewShops} from './reviewEnrollment';

afterEach(()=>{cleanup();vi.unstubAllGlobals();});
const scopes=[
  ['842552234f8c9496f6c55ba2359ae221','p4-rapido-review','rapido'],
  ['44fb5b8cf9f4700a8ca57bd06605377e','p4-columbia-review','columbia'],
] as const;
it.each(scopes)('合法两字段店铺沿已授权的精确请求范围显示：%s',async(brand,application,tool)=>{
  const fetcher=vi.fn(async()=>Response.json({items:[{shop_id:'synthetic-shop',label:'合成店铺'}]}));
  vi.stubGlobal('fetch',fetcher);
  const {result}=renderHook(()=>useReviewShops(brand,'employee:'+brand,JSON.stringify([application])));
  await waitFor(()=>expect(result.current).toMatchObject({status:'ready',shops:[{shop_id:'synthetic-shop',label:'合成店铺',brand_id:brand,application_id:application,tool}]}));
  expect(fetcher).toHaveBeenCalledWith('/api/p4/v1/pilot-shops?'+new URLSearchParams({brand_id:brand,application_id:application}),expect.objectContaining({credentials:'same-origin',cache:'no-store',redirect:'error'}));
});
it.each(['brand_id','application_id','tool'])('响应显式带错范围时仍拒绝：%s',async key=>{
  let read=false;
  vi.stubGlobal('fetch',vi.fn(async()=>({ok:true,status:200,json:async()=>{read=true;return {items:[{shop_id:'synthetic-shop',label:'合成店铺',[key]:'other'}]};}})));
  const {result}=renderHook(()=>useReviewShops(scopes[0][0],'scope',JSON.stringify([scopes[0][1]])));
  await waitFor(()=>expect(read).toBe(true));await act(async()=>{});
  expect(result.current).toMatchObject({status:'error',shops:[]});
});
it('未登记的品牌应用组合和原AF应用不会触发三品牌店铺读取',()=>{
  const fetcher=vi.fn();vi.stubGlobal('fetch',fetcher);
  renderHook(()=>useReviewShops(scopes[0][0],'wrong',JSON.stringify([scopes[1][1],'p4-anf-hco-review'])));
  expect(fetcher).not.toHaveBeenCalled();
  expect(registeredReviewTool(scopes[0][0],scopes[1][1])).toBeNull();
});
it('加载、合法空列表和网络错误分别保留，重读可以恢复',async()=>{
  let resolve!:(value:Response)=>void;
  const fetcher=vi.fn().mockImplementationOnce(()=>new Promise<Response>(done=>{resolve=done;}))
    .mockRejectedValueOnce(TypeError('synthetic network')).mockResolvedValue(Response.json({items:[{shop_id:'one',label:'店铺'}]}));
  vi.stubGlobal('fetch',fetcher);
  const {result}=renderHook(()=>useReviewShops(scopes[0][0],'scope',JSON.stringify([scopes[0][1]])));
  expect(result.current.status).toBe('loading');
  await act(async()=>resolve(Response.json({items:[]})));
  expect(result.current).toMatchObject({status:'empty',shops:[]});
  act(()=>result.current.reload());await waitFor(()=>expect(result.current.status).toBe('error'));
  act(()=>result.current.reload());await waitFor(()=>expect(result.current.status).toBe('ready'));
  expect(fetcher).toHaveBeenCalledTimes(3);
});
it.each([401,403,404])('授权失效保留明确状态而不是空店铺：%s',async status=>{
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json({},{status})));
  const {result}=renderHook(()=>useReviewShops(scopes[0][0],'scope',JSON.stringify([scopes[0][1]])));
  await waitFor(()=>expect(result.current.status).toBe('forbidden'));
  expect(result.current.shops).toEqual([]);
});
it('范围切换取消旧读取，旧响应不能覆盖新范围；禁用后清空为idle',async()=>{
  let finish!:(value:Response)=>void,oldSignal!:AbortSignal;
  vi.stubGlobal('fetch',vi.fn().mockImplementationOnce((_url,options)=>{oldSignal=options.signal;return new Promise<Response>(done=>{finish=done;});})
    .mockResolvedValue(Response.json({items:[{shop_id:'new',label:'新店铺'}]})));
  const {result,rerender}=renderHook(({brand,scope,apps})=>useReviewShops(brand,scope,apps),{initialProps:{brand:scopes[0][0] as string,scope:'old',apps:JSON.stringify([scopes[0][1]])}});
  rerender({brand:scopes[1][0],scope:'new',apps:JSON.stringify([scopes[1][1]])});
  expect(oldSignal.aborted).toBe(true);
  await waitFor(()=>expect(result.current.shops[0]?.shop_id).toBe('new'));
  await act(async()=>finish(Response.json({items:[{shop_id:'old',label:'旧店铺'}]})));
  expect(result.current.shops[0].shop_id).toBe('new');
  rerender({brand:scopes[1][0],scope:'new',apps:'[]'});
  expect(result.current).toMatchObject({status:'idle',shops:[]});
});
