import {describe,it,expect,vi} from 'vitest';
import {collectOms,omsRead,prepareOms} from '../extension/src/oms';
const start='2026-10-20T12:00:00Z',end='2026-11-13T15:59:59Z';
const activity={id:'6ad968a7f0474d5a56c7717e',spDocNo:'PM261020132176',shopCode:'BIORE0S04',spInfoTimeSlotList:[{tsStartTime:'2026-10-20 20:00:00',tsEndTime:'2026-11-13 23:59:59'}]};
function fixture(){return vi.fn(async(a:string,v:any)=>a==='list'?{data:{page:v,total:1,activities:[activity]},fields_sha256:'list'}:{data:{...activity,spRuleList:[]},fields_sha256:'detail'});}
describe('OMS只读渠道',()=>{
 it('首次打开等待页面和查询上下文就绪，登录失效立即交还业务',async()=>{
  const query=vi.fn().mockResolvedValueOnce({collector_error:'OMS页面正在加载'}).mockResolvedValueOnce({collector_error:'OMS列表查询按钮缺失'}).mockResolvedValueOnce({ready:false}).mockResolvedValue({ready:true});
  const pause=vi.fn(async()=>{});await prepareOms(query,pause);
  expect(query).toHaveBeenCalledTimes(4);expect(pause).toHaveBeenCalledTimes(3);
  const login=vi.fn(async()=>({collector_error:'OMS_LOGIN_REQUIRED'}));
  await expect(prepareOms(login,pause)).rejects.toThrow('OMS_LOGIN_REQUIRED');expect(login).toHaveBeenCalledTimes(1);
  await expect(prepareOms(async()=>({ready:false}),async()=>{})).rejects.toThrow('未就绪');
 });
 it('完整列举及双查规则，不直接合并赠品数量',async()=>{
  const query=fixture(),p=vi.fn();const b=await collectOms(query,start,end,p);
  expect(b.pages).toHaveLength(1);expect(b.details).toHaveLength(1);expect(b.after_details).toHaveLength(1);
  expect(query.mock.calls.map(x=>x[0])).toEqual(['list','detail','list','detail']);expect(p).toHaveBeenLastCalledWith(1,1);
 });
 it('分页、规则变化或登录失效不生成完整回执',async()=>{
  for(const fault of ['change','login']){
   const base=fixture();let count=0;
   const query=async(a:string,v:any)=>{const r=await base(a,v);if(a==='detail'&&++count===2)return fault==='login'?{collector_error:'OMS_LOGIN_REQUIRED'}:{...r,fields_sha256:'changed'};return r;};
   await expect(collectOms(query,start,end,async()=>{})).rejects.toThrow(fault==='login'?'OMS_LOGIN_REQUIRED':'变化');
  }
 });
 it('外站和非白名单操作不发起后台请求',async()=>{
  const fetcher=vi.fn(),oldFetch=globalThis.fetch;
  vi.stubGlobal('location',{origin:'https://evil.example'});globalThis.fetch=fetcher;
  try{expect(await omsRead('delete',activity)).toHaveProperty('collector_error');expect(fetcher).not.toHaveBeenCalled();}
  finally{globalThis.fetch=oldFetch;vi.unstubAllGlobals();}
 });
});
