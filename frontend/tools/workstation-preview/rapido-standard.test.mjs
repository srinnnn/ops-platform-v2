import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {makeStandardService} from './rapido-standard.mjs';
import {localSession} from './rapido-local-session.mjs';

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

function harness(worker){
  const calls=[];
  const state={session:new Set(),apps:[standard,app],denied:false,signedOut:false,isAdmin:false};
  const service=makeStandardService('LOCAL',async bytes=>{
    const data=JSON.parse(bytes);
    calls.push(data);
    if(worker)await worker(data);
    return {status:200,data:{mode:'LOCAL'}};
  });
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
