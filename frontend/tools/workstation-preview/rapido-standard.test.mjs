import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {makeStandardService} from './rapido-standard.mjs';
import {localSession} from './rapido-local-session.mjs';
import {createReader,sampleReader} from './rapido-reader.mjs';
import {EventEmitter} from 'node:events';

const origin='http://127.0.0.1:21881';
const start='/__rapido/start';
const root='/api/p3/v1/rapido/standard/';
const read='/api/p4/v1/rapido/promotion-observation';
const standard={application_id:'p3-rapido-promotion',module_id:'P3',promotion_standard:'LOCAL',
  actions:['view','execute'],active:true};
const app={...standard,application_id:'p4-rapido-review',module_id:'P4',promotion_observation:true,actions:['view']};
test('private local startup authorizes one origin and browser only, no public role edits or replay',()=>{
  const gate=localSession(21881);
  const {handoff}=gate.ready();
  let session;
  function request(url,headers={}){
    const res={writeHead(code){this.status=code;},end(){},setHeader(_,v){session=v.split(';')[0];}};
    const allowed=gate.guard({method:'POST',url,headers},res);
    return allowed?200:res.status;
  }
  assert.equal(request(root+'current'),403);
  assert.equal(request(start,{origin:'https://example.invalid','x-rapido-handoff':handoff}),403);
  assert.equal(request(start,{origin,'x-rapido-handoff':handoff}),204);
  assert.equal(request(start,{origin,'x-rapido-handoff':handoff}),403);
  assert.equal(request(read),403);
  assert.equal(request(read,{cookie:session}),200);
  assert.equal(request('/__fixture/role?denied=no',{cookie:session}),403);
  gate.close();
  assert.equal(request(read,{cookie:session}),403);
});

function harness(worker,live){
  const calls=[];
  const state={session:new Set(),apps:[standard,app],denied:false,signedOut:false,isAdmin:false};
  const service=makeStandardService('LOCAL',async bytes=>{
    const data=JSON.parse(bytes);
    calls.push(data);
    if(worker)await worker(data);
    return {status:200,data:{mode:'LOCAL'}};
  },live);
  if(live)state.apps=state.apps.map(a=>({...a,promotion_live:true}));
  async function request(path,body='{}',headers={}){
    const req=Readable.from([Buffer.from(body)]);
    req.method='POST';
    req.headers={origin,'x-csrf-token':'local-test','content-type':path.endsWith('preview')
        ?'application/octet-stream':'application/json',...headers};
    let status;
    const ok=await service.handle(req,{},new URL(path,origin),(_,s)=>status=s,
      {origin,csrf:'local-test',getAccess:()=>state});
    assert.equal(ok,true);
    return status;
  }
  return {state,request,calls};
}

test('no approved standard, scope or merchant packet can be supplied through P4',async()=>{
  const {state,request,calls}=harness();
  for(const failure of [{denied:true},{isAdmin:true},{signedOut:true},{apps:[]},
    {apps:[{...app,promotion_standard:'SAMPLE'}]},{apps:[{...app,promotion_simulation:true}]}]){
    const original={...state};
    Object.assign(state,failure);
    assert.equal(await request(read),failure.signedOut?401:403);
    Object.assign(state,original);
  }
  assert.equal(await request(read,'{}',{origin:''}),403);
  assert.equal(await request(read,'{}',{'x-csrf-token':'other'}),403);
  for(const key of ['packet','standard','scope','approved'])
    assert.equal(await request(read,JSON.stringify({[key]:true})),400);
  assert.equal(await request(root+'confirm','{"version":1,"approved":true}'),400);
  assert.equal(await request(root+'preview','x'.repeat(2*1024*1024+1)),413);
  state.apps=[{...standard,actions:['view']}];
  assert.equal(await request(root+'preview'),403);
  assert.equal(calls.length,0);
});

test('when access changes during an in-flight preview it cannot confirm a queued request',async()=>{
  let release,entered;
  const started=new Promise(resolve=>entered=resolve);
  const hold=new Promise(resolve=>release=resolve);
  const {state,request,calls}=harness(async()=>{entered();await hold;});
  const pending=request(root+'preview','synthetic');
  await started;
  const confirm=request(root+'confirm',JSON.stringify({version:1,standard_sha256:'a'.repeat(64)}));
  await new Promise(resolve=>setImmediate(resolve));
  state.session=new Set();
  release();
  assert.deepEqual(await Promise.all([pending,confirm]),[403,403]);
  assert.deepEqual(calls.map(c=>c.action),['preview']);
  assert.equal(await request(read),200);
  assert.notEqual(calls[0].session,calls[1].session);
});

const activity={'x-rapido-activity':'57'};
test('同场旧上传迟到不进入工作进程，异场上传不受影响',async()=>{
  const calls=[];
  const service=makeStandardService('LOCAL',async input=>{
    const data=JSON.parse(input);
    calls.push([data.activity,Buffer.from(data.body,'base64').toString()]);
    return {status:200,data:{mode:'LOCAL'}};
  },{ids:new Set(['57','58'])});
  const session=new Set();
  const getAccess=()=>({session,apps:[{...standard,promotion_live:true}]});
  async function preview(id,body){
    const req=Object.assign(Readable.from(body),{method:'POST',headers:{origin,
      'x-csrf-token':'test','x-rapido-activity':id,'content-type':'application/octet-stream'}});
    let code;
    await service.handle(req,{},new URL(root+'preview',origin),(_,status)=>code=status,{getAccess,origin,csrf:'test'});
    return code;
  }
  let release;
  const until=new Promise(resolve=>release=resolve);
  async function* slow(){await until;yield Buffer.from('old');}
  const first=preview('57',slow());
  const other=preview('58',slow());
  assert.equal(await preview('57',[Buffer.from('new')]),200);
  release();
  assert.deepEqual(await Promise.all([first,other]),[409,200]);
  assert.deepEqual(calls,[['57','new'],['58','old']]);
});

test('live lists require their own grants and only registered IDs can start a fresh read',async()=>{
  const live={ids:new Set(['57']),...sampleReader({'57':[{n:1},{n:2},null]})};
  const {calls,request,state}=harness(null,live);
  assert.equal(await request(root+'activities'),200);
  state.apps=state.apps.filter(a=>a.module_id==='P4');
  assert.equal(await request(root+'activities'),403);
  assert.equal(await request('/api/p4/v1/rapido/activities'),200);
  assert.equal(await request('/api/p4/v1/rapido/activities','{}',activity),400);
  assert.equal(await request(read),400);
  assert.equal(await request(read,'{}',{'x-rapido-activity':'58'}),400);
  assert.equal(await request(read,'{"packet":{}}',activity),400);
  assert.equal(await request(read,'{}',activity),200);
  assert.equal(await request(read,'{}',activity),200);
  assert.equal(await request(read,'{}',activity),503);
  assert.deepEqual(calls.map(c=>c.action),['activities','reviewActivities','prepare','review','prepare','review','prepare']);
  assert.deepEqual(calls.filter(c=>c.action==='review').map(c=>c.body.n),[1,2]);
  assert.notEqual(calls[2].run,calls[4].run);
  assert.equal(calls[2].run,calls[3].run);
  assert.equal(calls[3].activity,'57');
});

test('revocation while collecting blocks a returned result',async()=>{
  const {calls,request,state}=harness(null,{ids:new Set(['57']),collect:()=>{
    state.denied=true;
    return {n:1};
  }});
  assert.equal(await request(read,'{}',activity),403);
  assert.deepEqual(calls.map(c=>c.action),['prepare']);
});

test('only a paired local reader can answer an outstanding challenge once',async()=>{
  const live=createReader(),events=[];
  let socket;
  async function send(url,data,headers={}){
    const req=Readable.from([Buffer.from(JSON.stringify(data))]);
    req.method='POST';req.url='/__rapido/'+url;
    req.headers={origin,'x-rapido-reader':live.key,'content-type':'application/json',...headers};
    const res=Object.assign(new EventEmitter(),{end(){},writeHead(status){this.status=status;},
      flushHeaders(){},write(line){events.push(JSON.parse(line));}});
    assert.equal(await live.handleReader(req,res,origin),true);
    if(url==='listen'&&res.status===200)socket=res;
    return res.status;
  }
  const result={id:'57',run:'first',result:{n:1}};
  assert.equal(await send('listen',{}, {'x-rapido-reader':'other'}),403);
  assert.equal(await send('listen',{}, {origin:'https://example.invalid'}),403);
  assert.equal(await send('listen',{}),200);
  assert.equal(await send('listen',{}),409);
  assert.equal(await send('result',result),409);
  const res=new EventEmitter();
  const first=live.collect('57','first',res);
  assert.equal(await send('result',result,{'x-rapido-reader':''}),403);
  assert.equal(await send('result',{...result,id:'58'}),409);
  assert.equal(await send('result',{...result,run:'other'}),409);
  assert.equal(await send('result',result),204);
  assert.deepEqual(await first,{n:1});
  assert.equal(await send('result',result),409);
  const second=live.collect('57','second',res);
  res.emit('close');
  assert.equal(await second,null);
  assert.deepEqual(events.at(-1),{id:'57',run:'second',cancel:true});
  const third=live.collect('58','third',res);
  assert.equal(await send('result',{...result,run:'second'}),409);
  socket.emit('close');
  assert.equal(await third,null);
  assert.equal(live.connected(),false);
  assert.equal(await live.collect('57','lost',res),null);
  assert.equal(await send('listen',{}),200);
  const fresh=live.collect('57','after',res);
  assert.equal(await send('result',{...result,run:'third'}),409);
  assert.equal(await send('result',{...result,run:'after'}),204);
  assert.deepEqual(await fresh,{n:1});
  live.close();
});

test('断开连接时明确区别于采集失败，不返回旧结果',async()=>{
  const live={ids:new Set(['57']),collect:()=>null,connected:()=>false};
  const service=makeStandardService('LOCAL',async()=>({status:200,data:{mode:'LOCAL'}}),live);
  const req=Object.assign(Readable.from([Buffer.from('{}')]),{method:'POST',headers:{...activity,origin,
    'x-csrf-token':'test','content-type':'application/json'}});
  const access={session:new Set(),apps:[{...app,promotion_live:true}]};
  let reply;
  await service.handle(req,{},new URL(read,origin),(data,status)=>{reply={data,status};},
    {getAccess:()=>access,origin,csrf:'test'});
  assert.deepEqual(reply,{status:503,data:{error:{code:'READER_DISCONNECTED'}}});
});

test('P3 can confirm while a slow read is outstanding, then P4 rechecks its original version',async()=>{
  let reply,started;
  const entered=new Promise(resolve=>{started=resolve;});
  const hold=new Promise(resolve=>{reply=resolve;});
  const {request,calls}=harness(null,{ids:new Set(['57']),collect:()=>{started();return hold;}});
  assert.equal(await request(root+'preview','synthetic',activity),200);
  const readPending=request(read,'{}',activity);
  await entered;
  const confirm=request(root+'confirm',JSON.stringify({version:1,standard_sha256:'a'.repeat(64)}),activity);
  await new Promise(resolve=>setImmediate(resolve));
  const completed=calls.map(c=>c.action);
  reply({n:1});
  assert.deepEqual(await Promise.all([confirm,readPending]),[200,200]);
  assert.deepEqual(completed,['preview','prepare','confirm']);
  assert.equal(calls.at(-1).action,'review');
});
