import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {EventEmitter} from 'node:events';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {platformTasks} from './platform-tasks.mjs';
import {reviewFixture} from './review-fixture.mjs';

const base='/api/core/v1/automation/my-review-schedules';
test('prepared inputs dispatch offline once, cancelled or revoked schedules stay inactive',async t=>{
  const folder=mkdtempSync(join(tmpdir(),'p4-schedule-')),storePath=join(folder,'reviews.json');
  let clock=Date.now(),grant=true;
  const due={due_at:new Date(clock+5000).toISOString()};
  const records=['a','b','c','foreign','draft'].map(task_id=>({bound:true,row:{task_id,brand_id:'brand',application_id:'app',
    employee_id:task_id==='foreign'?'other':'me',execution_state:task_id==='draft'?'AWAITING_CONFIRMATION':'PREPARED',input_manifest_ref:'approved',source:{}}}));
  writeFileSync(storePath,JSON.stringify(records));
  function open(){return reviewFixture({employee:'me',reviewBrand:'brand',reviewApp:'app',storePath,now:()=>clock,hasGrant:()=>grant});}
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
  const executions=service.executions();
  const params=new URLSearchParams({brand_id:'brand',application_id:'app'});
  const mine=platformTasks(executions,params,false,'me',()=>true).body;
  assert.deepEqual(mine.items.map(row=>row.task_id),['a']);
  assert.equal(mine.items[0].employee_id,undefined);
  const workbench=new URLSearchParams({brand_id:'brand',view:'tasks',module_id:'P3'});
  assert.deepEqual(platformTasks(executions,workbench,false,'me',()=>true).body.items,[]);
  workbench.set('module_id','P4');
  assert.deepEqual(platformTasks(executions,workbench,false,'me',()=>true).body.items,mine.items);
  workbench.append('module_id','P3');
  assert.equal(platformTasks(executions,workbench,false,'me',()=>true).status,422);
  assert.deepEqual(platformTasks(executions,params,false,'other',()=>true).body.items,[]);
  assert.equal(platformTasks(executions,params,false,'me',()=>false).status,403);
  assert.equal(platformTasks(executions,new URLSearchParams({brand_id:'unknown'}),false,'me',()=>false).status,403);
  assert.deepEqual(platformTasks(executions,new URLSearchParams({application_id:'app'}),false,'me',()=>false).body.items,[]);
  const date=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',dateStyle:'short'}).format(clock);
  params.set('from',date);params.set('to',date);
  const stats=platformTasks(executions,params,true,'admin').body;
  assert.equal(stats.total,1);
  assert.deepEqual(stats.items,[{brand_id:'brand',application_id:'app',state:mine.items[0].state,count:1}]);
  params.set('brand_id','another');
  assert.equal(platformTasks(executions,params,true,'admin').body.total,0);
  params.set('from','invalid');
  assert.equal(platformTasks(executions,params,true,'admin').status,422);
  const dispatched=JSON.parse(readFileSync(storePath))[0].dispatched;
  grant=false;clock+=6000;await delay(550);
  rows=(await call(base)).body.items;assert.equal(rows[2].status,'BLOCKED');
  assert.equal(JSON.parse(readFileSync(storePath))[0].dispatched,dispatched);
});

const execution=(n,state,fields={})=>({
  employee_id:'me',brand_id:'brand',module_id:'P4',application_id:'app',state,
  execution_id:'run-'+n,task_id:'task-'+n,created_at:new Date(n*1000).toISOString(),...fields,
});
const list=(rows,query)=>platformTasks(rows,new URLSearchParams(query),false,'me',
  (brand,app)=>brand!=='private'&&app!=='blocked',[{brand_id:'brand',name:'EXAMPLE'}]);

test('home counts only the latest authorized tasks before search and status filters',()=>{
  const rows=[
    execution(1,'FAILED',{display_name:'Old'}),execution(2,'EXECUTION_COMPLETED',{task_id:'task-1'}),
    execution(3,'CLAIMED',{display_name:'New'}),execution(4,'AUTH_EXPIRED'),execution(5,'SCHEDULED'),
    execution(6,'FAILED',{employee_id:'other'}),execution(7,'FAILED',{brand_id:'private'}),
    execution(8,'FAILED',{application_id:'blocked'}),execution(9,'FAILED',{task_id:'task-1',brand_id:'second'}),
    execution(10,'FAILED',{task_id:'task-1',module_id:'P3'}),execution(11,'FAILED',{task_id:'task-1',application_id:'another'}),
  ];
  const home='view=tasks&include_counts=true';
  const result=list(rows,home+'&status=running&q=+NeW+');
  assert.equal(result.status??200,200);
  assert.deepEqual(result.body.items.map(row=>row.execution_id),['run-3']);
  assert.deepEqual(result.body.counts,{all:7,pending:1,running:1,waiting:1,failed:3});
  const scoped=list(rows,home+'&brand_id=brand&module_id=P4&application_id=app&status=failed&q=old').body;
  assert.deepEqual(scoped.items,[]);
  assert.deepEqual(scoped.counts,{all:4,pending:1,running:1,waiting:1,failed:0});
  assert.equal(list(rows,home+'&brand_id=private').status,403);
  assert.equal(list(rows,home+'&brand_id=brand&application_id=blocked').status,403);
});

test('history searches execution, task and brand names and keeps earlier attempts',()=>{
  const rows=[execution(1,'FAILED'),execution(2,'EXECUTION_COMPLETED',{task_id:'task-1'}),execution(3,'SCHEDULED')];
  for(const [query,expected] of [['status=failed&q=TASK-1',['run-1']],['status=completed&q=RUN-2',['run-2']],
    ['status=scheduled&q=example',['run-3']],['q=app',[]]]){
    const result=list(rows,query);
    assert.equal(result.status??200,200,query);
    assert.deepEqual(result.body.items.map(row=>row.execution_id),expected);
    assert.equal(result.body.counts,undefined);
  }
});

test('home counts across pages and excludes earlier attempts after the cursor',()=>{
  const rows=Array.from({length:52},(_,i)=>execution(i,'QUEUED',{task_id:i<2?'':'task-'+i}));
  rows.push(execution(-1,'FAILED',{task_id:'task-51'}));
  const first=list(rows,'view=tasks&include_counts=true').body;
  assert.deepEqual(first.counts,{all:52,pending:52,running:0,waiting:0,failed:0});
  assert.equal(first.items.length,50);
  assert.equal(first.next_cursor,'run-2');
  const next=list(rows,'view=tasks&include_counts=false&cursor='+first.next_cursor).body;
  assert.deepEqual(next.items.map(row=>row.execution_id),['run-1','run-0']);
  assert.equal(next.next_cursor,'');
  assert.equal(next.counts,undefined);
});

test('invalid employee filters and employee-only fields on admin summary remain rejected',()=>{
  const rows=[execution(1,'FAILED'),execution(2,'RUNNING',{employee_id:'other'})];
  for(const query of ['include_counts=true','view=tasks&include_counts=1','view=tasks&include_counts=true&cursor=run-1',
    'status=constructor','status=bogus','status=failed&status=running','q=++','q='+'字'.repeat(101),'cursor=run-2']){
    assert.equal(list(rows,query).status,422,query);
  }
  for(const query of ['status=pending','q=task','view=tasks&include_counts=true']){
    assert.equal(platformTasks(rows,new URLSearchParams('from=2026-12-01&to=2026-12-02&'+query),true,'admin').status,422);
  }
});
