import {describe,it,expect,vi} from 'vitest';
import {collectGiftExports,giftRead} from '../extension/src/gifts';

const at=Date.now();
const activity=(id:string)=>({activity_id:id,start:new Date(at-1000).toISOString(),end:new Date(at+600000).toISOString(),level:3,promotion:'tmallItemFreeGift',status:'EFFECTIVE'});
const phase=[new Date(at).toISOString(),new Date(at+300000).toISOString()] as const;
function queryFixture(){
  let lists=0;
  return vi.fn(async(action:string,value:number|string):Promise<any>=>{
    if(action==='list'){lists++;return {query:{body:{curPage:1,itemIdOrName:'',queryPageValid:true,promotionName:'shopFreeSendGiftPart'}},page:1,total:2,has_next:false,activities:[activity('150567435903'),activity('139047156042')],fields_sha256:'same',received_at:new Date().toISOString()};}
    if(action==='download')return {content_base64:'fixture-bytes',downloaded_at:new Date().toISOString()};
    return {activity_id:value,filename:'fixture.xlsx',created:at,updated:at,state:action==='submit'?'SUBMITTED':'COMPLETED',current:1,total:1,expires:Date.now()+180000};
  });
}
describe('同卖家自动赠品导出',()=>{
  it('进度按真实下载与复查推进，不把导出等待伪装为SKU已完成',async()=>{
    const progress=vi.fn(),query=queryFixture();
    await collectGiftExports(query,...phase,async()=>{},progress);
    expect(progress.mock.calls.map(([p])=>p)).toEqual([
      {phase:'listing',done:2,total:2},{phase:'exporting',done:0,total:2},
      {phase:'exporting',done:1,total:2},{phase:'exporting',done:2,total:2},
      {phase:'verifying',done:1,total:1},
    ]);
  });
  it('导出接口登录失效明确返回登录信号',async()=>{
    const original=globalThis.fetch;
    globalThis.fetch=vi.fn().mockResolvedValue({ok:true,json:async()=>({success:false,msgCode:'SESSION_EXPIRED'})});
    try{expect(await giftRead('list',1)).toMatchObject({collector_error:expect.stringContaining('LOGIN_REQUIRED')});}finally{globalThis.fetch=original;}
  });
  it('后台领先少量时间时等待真实时钟，不改时间戳，超过5秒保留缺口',async()=>{
    const original=queryFixture(),wait=vi.fn();
    const query=async(a:string,v:number|string)=>{const r=await original(a,v);if(a==='submit'||a==='poll'){r.created=at;r.updated=Date.now()+800;}return r;};
    await collectGiftExports(query,...phase,wait);expect(wait.mock.calls.some(([ms])=>ms>=800&&ms<=1000)).toBe(true);
    const unsafe=async(a:string,v:number|string)=>{const r=await original(a,v);if(a==='submit'||a==='poll')r.updated=Date.now()+6000;return r;};
    await expect(collectGiftExports(unsafe,...phase,async()=>{})).rejects.toThrow('超过5秒');
  });
  it('下载时间记录文件字节接收完成的时点',async()=>{
    const original=globalThis.fetch;vi.useFakeTimers();vi.setSystemTime(new Date(at));
    globalThis.fetch=vi.fn().mockResolvedValue({ok:true,arrayBuffer:async()=>{vi.setSystemTime(new Date(at+500));return new Uint8Array([80,75]).buffer;}});
    try{const r=await giftRead('download','150567435903');expect(r.downloaded_at).toBe(new Date(at+500).toISOString());}
    finally{globalThis.fetch=original;vi.useRealTimers();}
  });
  it('完整全局列表中的两个本期活动均导出，下载后重新查询',async()=>{
    const query=queryFixture();const result=await collectGiftExports(query,...phase,async()=>{});
    expect(result.exports).toHaveLength(2);
    expect(query.mock.calls.filter(x=>x[0]==='download').map(x=>x[1])).toEqual(['150567435903','139047156042']);
    expect(query.mock.calls.at(-1)?.[0]).toBe('list');
  });
  it('活动在导出期间变化不能提交完整批次',async()=>{
    const original=queryFixture();let lists=0;
    const query=async(a:string,v:number|string)=>{const r=await original(a,v);if(a==='list'&&++lists===2)r.fields_sha256='changed';return r;};
    await expect(collectGiftExports(query,...phase,async()=>{})).rejects.toThrow('导出期间变化');
  });
  it('未支持的状态、重复活动和下载失败保留缺口',async()=>{
    for(const fault of ['state','duplicate','download']){
      const original=queryFixture();const query=async(a:string,v:number|string)=>{
        const r=await original(a,v);
        if(a==='list'&&fault==='state')r.activities[0].status='FROZEN';
        if(a==='list'&&fault==='duplicate')r.activities[1]=r.activities[0];
        if(a==='download'&&fault==='download')return {collector_error:'构造下载失败'};
        return r;
      };
      await expect(collectGiftExports(query,...phase,async()=>{})).rejects.toThrow();
    }
  });
  it('注入函数只允许已观察的查询和导出动作',async()=>{
    const original=globalThis.fetch;const fetcher=vi.fn();globalThis.fetch=fetcher;
    try{expect(await giftRead('delete','150567435903')).toHaveProperty('collector_error');expect(fetcher).not.toHaveBeenCalled();}
    finally{globalThis.fetch=original;}
  });
  it('官方任务DTO只返回文件元数据，账号和令牌不离开页面',async()=>{
    const original=globalThis.fetch;
    globalThis.fetch=vi.fn().mockResolvedValue({ok:true,json:async()=>({success:true,data:{actId:150567435903,type:'ITEM',productName:'itemFreeGift',batchExport:false,fileName:'单品买赠_150567435903_202610211500',created:at,state:'COMPLETED',sellerId:'private-account',token:'private-token'}})});
    try{const result=await giftRead('poll','150567435903');expect(result.filename).toMatch(/\.xlsx$/);expect(JSON.stringify(result)).not.toContain('private');}
    finally{globalThis.fetch=original;}
  });
});
