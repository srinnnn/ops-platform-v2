import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createAutomationEngine} from './automation-engine.mjs';

const input={brand:'b',application:'a',action:'run',inputRef:'sample',dueAt:'2030-01-01T00:00:00Z',batchId:'batch'};
function setup(t) {
  const folder=mkdtempSync(join(tmpdir(),'automation-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  const calls=[];
  const options={storePath:join(folder,'rows'),authorize:async()=>true,now:()=>Date.parse(input.dueAt),
    execute:async(owner,row)=>{calls.push(row.id);return {status:'SUCCEEDED',result:{record:row.id}};}};
  return {options,calls,open:()=>createAutomationEngine(options)};
}
test('offline due dispatch and approval persist independently across restart',async t=>{
  const {open,calls,options}=setup(t);
  let engine=open();
  const first=engine.create('me',input);
  const second=engine.create('me',{...input,requiresApproval:true});
  const third=engine.create('me',{...input,dueAt:'2031-01-01T00:00:00Z'});
  engine=open();await Promise.all([engine.tick(),engine.tick()]);
  assert.deepEqual(calls,[first.id]);assert.deepEqual(engine.list('other'),[]);
  assert.throws(()=>engine.approve('other',second.id),{status:404});
  engine.approve('me',second.id);await engine.tick();
  assert.deepEqual(calls,[first.id,second.id]);engine.cancel('me',third.id);
  options.now=()=>Date.parse('2032-01-01T00:00:00Z');await open().tick();assert.equal(calls.length,2);
});
test('revocation, partial batch failure and unknown outcomes are independently visible',async t=>{
  const {open,options}=setup(t);
  options.authorize=async(owner,row)=>row.inputRef!=='denied';
  options.execute=async(owner,row)=>{
    if(row.inputRef==='unknown')throw Error();
    return {status:row.inputRef==='bad'?'FAILED':'SUCCEEDED'};
  };
  const engine=open();
  for(const inputRef of ['good','denied','bad','unknown'])engine.create('me',{...input,inputRef});
  await engine.tick();await open().tick();
  const rows=engine.list('me');
  assert.deepEqual(rows.map(x=>x.status),['UNKNOWN','FAILED','BLOCKED','SUCCEEDED']);
  assert.ok(rows.every(x=>x.notice && x.batchId==='batch'));
});
test('interrupted claim survives restart as unknown without another execution',async t=>{
  const {open,options,calls}=setup(t);
  open().create('me',input);
  const records=JSON.parse(readFileSync(options.storePath));records[0].status='RUNNING';
  writeFileSync(options.storePath,JSON.stringify(records));const engine=open();await engine.tick();
  assert.equal(engine.list('me')[0].status,'UNKNOWN');assert.equal(calls.length,0);
});
test('retried create is idempotent within one employee and rejects changed input',t=>{
  const {open}=setup(t),engine=open(),plan={...input,requestId:'abc'};
  const first=engine.create('me',plan);assert.deepEqual(open().create('me',plan),first);
  assert.throws(()=>engine.create('me',{...plan,inputRef:'different'}),{status:409});
  assert.notEqual(engine.create('other',plan).id,first.id);
});
test('execution excludes approval and delivery starts at the original due time',async t=>{
  const {options,open}=setup(t);
  let clock=Date.parse(input.dueAt)-5000;
  options.now=()=>clock;
  options.execute=async()=>{clock+=39;return {status:'SUCCEEDED'};};
  const engine=open(),row=engine.create('me',{...input,requiresApproval:true});
  assert.deepEqual(engine.list('me')[0].timing,{executionMs:null,deliveryMs:null});
  clock+=8000;engine.approve('me',row.id);await engine.tick();
  assert.deepEqual(open().list('me')[0].timing,{executionMs:39,deliveryMs:3039});
  clock+=5000;await engine.tick();assert.deepEqual(engine.list('me')[0].timing,{executionMs:39,deliveryMs:3039});
});
