import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {EventEmitter} from 'node:events';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {reviewFixture} from './review-fixture.mjs';

const base='/api/core/v1/automation/my-review-schedules';
test('prepared inputs dispatch offline once, cancelled or revoked schedules stay inactive',async t=>{
  const folder=mkdtempSync(join(tmpdir(),'p4-schedule-')),storePath=join(folder,'reviews.json');
  let clock=Date.now(),grant=true;
  const due={due_at:new Date(clock+5000).toISOString()};
  const records=['a','b','c','foreign','draft'].map(task_id=>({bound:true,row:{task_id,brand_id:'brand',application_id:'app',
    employee_id:task_id==='foreign'?'other':'me',execution_state:task_id==='draft'?'AWAITING_CONFIRMATION':'PREPARED',input_manifest_ref:'approved',source:{}}}));
  writeFileSync(storePath,JSON.stringify(records));
  function open(){return reviewFixture({employee:'me',biore:'brand',reviewApp:'app',storePath,now:()=>clock,hasGrant:()=>grant});}
  let service=open();t.after(()=>{service.close();rmSync(folder,{recursive:true,force:true});});
  async function call(path,method='GET',data={}){
    const req=Readable.from([Buffer.from(JSON.stringify(data))]);req.method=method;req.headers={};
    const res=new EventEmitter();
    return await service.handle(req,res,new URL(path,'http://localhost'),(body,status=200)=>{res.emit('finish');return {status,body};});
  }
  const schedule=(id,body=due)=>call('/api/p4/v2/tasks/'+id+'/schedule','POST',body);
  assert.equal((await schedule('draft')).status,409);assert.equal((await schedule('foreign')).status,404);
  const first=await schedule('a');assert.equal(first.status,201);assert.deepEqual((await schedule('a')).body,first.body);
  assert.equal((await call('/api/p4/v2/tasks/a/dispatch','POST')).status,409);
  const b=(await schedule('b')).body;
  assert.equal((await call(base+'/'+b.schedule_id+'/cancellations','POST')).body.status,'CANCELLED');
  await schedule('c',{due_at:new Date(clock+10000).toISOString()});
  service.close();service=open();
  clock+=6000;await delay(550);
  let rows=(await call(base)).body.items;assert.deepEqual(rows.map(r=>r.status),['DISPATCHED','CANCELLED','SCHEDULED']);
  const dispatched=JSON.parse(readFileSync(storePath))[0].dispatched;
  grant=false;clock+=6000;await delay(550);
  rows=(await call(base)).body.items;assert.equal(rows[2].status,'BLOCKED');
  assert.equal(JSON.parse(readFileSync(storePath))[0].dispatched,dispatched);
});
