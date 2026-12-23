import {test} from 'node:test';
import assert from 'node:assert/strict';
import {clearanceSource} from './extension/clearance-source.mjs';

const brand='e4df136a99874a164cf5910e8f8921c9', trigger={brand_id:brand,collection_id:'collection'};
const identity={employee_id:'employee',resource_id:'device',resource_generation:1};
const row={collection_id:'collection',employee_id:'employee',brand_id:brand,shop_id:'ANF0S01',resource_id:'device',
  resource_generation:1,gender:'男',category_date:'2026-12-23',expires_at:'2026-12-23T12:30:00Z',state:'RUNNING'};
const snapshot={brand_id:brand,observed_at:'2026-12-23T12:00:00Z',categories:[]};
function fixture({lost=false,changed=false,revoked=false}={}) {
  const rows=[],calls=[],events=[];let read=0,open=0;
  const adapter={async observeShop(){read++;return {shop_id:changed&&read>=3?'HCO0S01':'ANF0S01',tab_id:1,document_id:'document'};},
    async capture(_binding,check){events.push('capture');await check();return snapshot;},async close(){events.push('close');}};
  const request=async (action,data)=>{
    calls.push(action);
    if(action==='check' && revoked && calls.filter(x=>x==='check').length>=2)throw Error('revoked');
    if(action==='complete'){assert.equal(events.at(-1),'close');if(lost)throw Error('response lost');return {...row,state:'COMPLETED',snapshot:data};}
    return row;
  };
  const journal=()=>({async start(value){if(rows.length)throw Error('duplicate');rows.push(value);},async write(value){rows.push(value);}});
  const step=clearanceSource({openAdapter:async()=>{open++;return adapter;},journal,readJournal:async()=>rows});
  return {step,trigger,identity,request,adapter,signal:new AbortController().signal,now:()=>Date.parse('2026-12-23T12:00:00Z'),
    rows,calls,events,get open(){return open;}};
}
test('read-only source capture checks Core scope and closes before receipt',async()=>{
  const f=fixture();assert.deepEqual(await f.step(f),{state:'completed'});
  assert.deepEqual(f.calls,['claim','check','check','check','check','complete']);
  assert.deepEqual(f.events,['capture','close']);assert.equal(f.rows.at(-1).state,'RECEIPT');
});
test('integrates category reader using only the allowed read methods',async()=>{
  const f=fixture(), paths=[];
  f.adapter.query=async path=>{
    paths.push(path);
    if(path==='/storeCategory/filterList')return {code:0,data:[{id:'root',categoryName:'首页专属',children:[
      {id:'pool',parentId:'root',categoryName:'清仓活动',children:[{id:'source',parentId:'pool',categoryName:'1201 新增 男',
        status:'VALID',pfSyncStatus:'SYNCED'}]}]}]};
    if(path==='/salesUnit/count')return {code:0,data:1};
    if(path==='/salesUnit/list')return {code:0,data:{content:[{id:'item',itemDocNo:'KIC_1-1-1-1'}]}};
    throw Error('unexpected write');
  };
  assert.deepEqual(await f.step(f),{state:'completed'});
  assert.deepEqual(paths,['/storeCategory/filterList','/salesUnit/count','/salesUnit/list','/salesUnit/count','/salesUnit/list','/salesUnit/count']);
  assert.deepEqual(f.events,['close']);
});
test('missing trusted shop stops before claim',async()=>{
  const step=clearanceSource({readJournal:async()=>[]});let calls=0;
  assert.deepEqual(await step({trigger,identity,request:async()=>calls++,signal:new AbortController().signal,now:Date.now}),{state:'unavailable'});
  assert.equal(calls,0);
});
test('revocation, shop change and lost completion never replay or report success',async()=>{
  for(const config of [{revoked:true},{changed:true},{lost:true}]){
    const f=fixture(config);assert.deepEqual(await f.step(f),{state:'unknown'});
    if(!config.lost)assert.equal(f.calls.includes('complete'),false);
    const before=f.calls.length;assert.deepEqual(await f.step(f),{state:'unknown'});
    assert.equal(f.calls.length,before);assert.equal(f.open,1);
  }
});
