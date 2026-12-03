import assert from 'node:assert/strict';
import test from 'node:test';
import {Readable} from 'node:stream';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createAutomationApi} from './workstation-preview/automation-api.mjs';

const path=new URL('http://localhost/api/workstation/automation');
async function call(handler,body,role={}){
  const req=Readable.from(body?[Buffer.from(JSON.stringify(body))]:[]);
  req.method=body?'POST':'GET';
  let result;
  await handler(req,null,path,(data,status=200)=>{result={data,status};},role);
  return result;
}
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function eventually(read,match){
  for(let i=0;i<100;i++){const data=await read();if(match(data))return data;await delay(100);}
  assert.fail('未收到执行回执');
}

test('同一批次受审批和授权保护，重复提交、重启、站内提醒、跨身份模板和部分失败可读回',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'automation-api-'));
  const sharedPath=join(dir,'shared.json');
  let allowed=true;const calls=[];
  const search=async sku=>{calls.push(sku);return {results:sku==='DEMO-01'?[{filename:'front.jpg'}]:[]};};
  const opts={storePath:join(dir,'plans.json'),owner:'employee',hasGrant:()=>allowed,sharedPath,search};
  let handler=createAutomationApi(opts);
  const admin=createAutomationApi({...opts,storePath:join(dir,'admin.json'),owner:'admin',isAdmin:true});
  t.after(async()=>{handler.close();admin.close();await rm(dir,{recursive:true,force:true});});
  const when=new Date().toISOString();
  const body={operation:'schedule',requestId:'first',requiresApproval:true,skus:['DEMO-01','MISSING'],dueAt:when,remindAt:when};
  const original=await call(handler,body);
  assert.equal(original.status,200);
  assert.equal(original.data.plans.length,2);
  assert.equal((await call(handler,body)).data.plans.length,2);
  assert.equal((await call(handler,{...body,skus:['OTHER']})).status,409);
  handler.close();handler=createAutomationApi(opts);
  await delay(600);
  assert.deepEqual(calls,[]);
  for(const {id} of original.data.plans)assert.equal((await call(handler,{operation:'approve',id})).status,200);
  const read=async()=>(await call(handler)).data;
  const data=await eventually(read,d=>d.plans.every(p=>['SUCCEEDED','FAILED'].includes(p.status)));
  assert.deepEqual(data.plans.map(x=>x.status).sort(),['FAILED','SUCCEEDED']);
  assert.deepEqual(data.plans.find(x=>x.status==='SUCCEEDED').result.files,['front.jpg']);
  assert.ok(data.reminders.length);
  assert.deepEqual((await call(admin)).data.plans,[]);
  assert.equal((await call(handler,{operation:'publishTemplate',name:'测试',skus:['DEMO-01']})).status,403);
  assert.equal((await call(admin,{operation:'publishTemplate',name:'测试',skus:['DEMO-01']})).status,200);
  assert.ok((await read()).templates.some(x=>x.name==='测试' && x.shared));
  await call(handler,{...body,requestId:'revoked',requiresApproval:false,skus:['OTHER']});allowed=false;
  assert.equal((await call(handler)).status,403);await delay(1100);allowed=true;
  assert.equal((await read()).plans[0].status,'BLOCKED');assert.ok(!calls.includes('OTHER'));
});