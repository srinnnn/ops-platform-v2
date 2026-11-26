import {it,expect,vi} from 'vitest';

async function setup(){
 const submissions:any[]=[];
 (globalThis as any).chrome={runtime:{onMessage:{addListener:vi.fn()},onInstalled:{addListener:vi.fn()},onStartup:{addListener:vi.fn()}},alarms:{onAlarm:{addListener:vi.fn()}},scripting:{executeScript:vi.fn(async(options:any)=>{
  if(options.func.name==='couponPageRead')return [{result:{url:'https://qn.taobao.com/home.htm/coupon',shopVisible:true,itemId:''}}];
  if(options.func.name==='couponAccessCheck'){const [itemId,page]=options.args;return [{result:{query:{endpoint:'https://shell.mkt.taobao.com/coupon/getActivities',method:'POST',body:{tagList:null,itemIds:[itemId],curPage:page,pageSize:10}},page,page_size:10,total:0,total_pages:0,has_next:false,received_at:new Date().toISOString(),coupons:[],normalized_fields_sha256:'a'.repeat(64)}}];}
  throw Error('Automatic path unexpectedly clicked or edited a page filter');
 })}};
 globalThis.fetch=vi.fn(async(url:any,options:any)=>{if(String(url).endsWith('/heartbeat'))return {ok:true,json:async()=>({sequence:0})} as Response;submissions.push(JSON.parse(options.body));return {ok:true,json:async()=>({sequence:1})} as Response;});
 const {captureCoupons}=await import('../extension/src/worker');
 const job:any={run:{id:'local-fixture',observations:[]},plan:{shop_name:'碧柔官方旗舰店',modules:['coupon','stock'],entries:[{id:'r1',item_id:'885297524864'}]}};
 return {captureCoupons,job,submissions};
}
it('automatic coupon query binds frozen item despite empty visible filter and never asks the business to search',async()=>{
 const original=globalThis.fetch;
 try{const {captureCoupons,job,submissions}=await setup();await captureCoupons(1,job,'fixture-token','fixture-installation','885297524864');expect(submissions).toHaveLength(2);expect(submissions.every(o=>o.data.item_id==='885297524864'&&o.data.page_context.selection_basis==='frozen_plan'&&o.data.page_context.filtered_item_id==='')).toBe(true);expect(submissions[0].data.query_receipts[0].query.body.itemIds).toEqual(['885297524864']);}
 finally{globalThis.fetch=original;}
});
it('off-plan item cannot trigger a query and manual capture still requires a visible item filter',async()=>{
 const original=globalThis.fetch;
 try{const {captureCoupons,job,submissions}=await setup();await expect(captureCoupons(1,job,'fixture-token','fixture-installation','99999999999')).rejects.toThrow('不在冻结清单');await expect(captureCoupons(1,job,'fixture-token','fixture-installation')).rejects.toThrow('输入本期商品ID');expect(submissions).toHaveLength(0);}
 finally{globalThis.fetch=original;}
});
