import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';

const script=fileURLToPath(new URL('./workstation-preview/workstation-preview.mjs',import.meta.url));
const address=port=>'http://127.0.0.1:'+port;
async function portPair(){
  for(let attempt=0;attempt<50;attempt++){
    const first=createServer(),second=createServer();
    try{
      first.listen(0,'127.0.0.1');await once(first,'listening');
      const port=first.address().port;
      if(port===65535)continue;
      second.listen(port+1,'127.0.0.1');await once(second,'listening');
      return port;
    }catch(error){if(error.code!=='EADDRINUSE')throw error;}
    finally{for(const server of [first,second])if(server.listening)await new Promise(resolve=>server.close(resolve));}
  }
  throw Error('无法分配相邻预览端口');
}
async function request(port,body){
  const endpoint=address(port)+'/api/workstation/automation';
  const get=await fetch(endpoint);
  if(!body)return get;
  const cookie=get.headers.get('set-cookie');
  const csrf=cookie.match(/csrf=([^;]+)/)[1];
  return fetch(endpoint,{method:'POST',headers:{Origin:address(port),'Content-Type':'application/json','X-CSRF-Token':csrf},body:JSON.stringify(body)});
}

test('多个预览进程共用 dist 时按端口隔离计划、模板及重启后的撤权状态',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'plan-port-test-')),dist=join(dir,'dist');
  await mkdir(dist);await writeFile(join(dist,'index.html'),'preview');
  const children=new Set();
  async function stop(child){
    if(child.exitCode===null && child.signalCode===null){const exit=once(child,'exit');child.kill();await exit;}
    children.delete(child);
  }
  t.after(async()=>{for(const child of children)await stop(child);await rm(dir,{recursive:true,force:true});});
  async function start(port){
    const child=spawn(process.execPath,[script,dist],{env:{...process.env,PORTAL_FIXTURE_BASE_PORT:String(port)},windowsHide:true,stdio:'ignore'});
    children.add(child);
    for(let i=0;i<100;i++){
      assert.equal(child.exitCode,null);
      try{if((await fetch(address(port)+'/__fixture/id')).ok)return child;}catch{}
      await delay(50);
    }
    throw Error('预览启动超时');
  }
  const a=await portPair();
  const oldPlan=join(dir,'automation-'+a+'-fixture-employee.json');
  const oldShared=join(dir,'automation-'+a+'-shared.json');
  const previous=JSON.stringify([{owner:'fixture-employee',id:'old-plan',status:'CANCELLED'}]);
  await writeFile(oldPlan,previous);
  await writeFile(oldShared,JSON.stringify([{id:'old-template',name:'旧模板'}]));
  await start(a);
  const initial=await (await request(a)).json();
  assert.deepEqual(initial.plans,[]);
  assert.ok(!initial.templates.some(row=>row.id==='old-template'));
  const input={operation:'schedule',requiresApproval:true,skus:['DEMO-01'],dueAt:new Date().toISOString(),requestId:'same-key'};
  const planA=(await (await request(a,input)).json()).plans[0];
  assert.equal((await request(a+1,{operation:'publishTemplate',name:'A模板',skus:['DEMO-01']})).status,200);
  assert.equal((await fetch(address(a)+'/__fixture/role?denied=yes',{method:'POST',headers:{Origin:address(a)}})).status,200);
  const b=await portPair();await start(b);
  const snapshot=await (await request(b)).json();
  assert.deepEqual(snapshot.plans,[]);
  assert.ok(!snapshot.templates.some(row=>row.name==='A模板'));
  const planB=(await (await request(b,input)).json()).plans[0];
  assert.notEqual(planB.id,planA.id);
  await stop([...children][0]);await start(a);
  assert.equal((await request(a)).status,403);
  assert.equal((await fetch(address(a)+'/__fixture/role?denied=no',{method:'POST',headers:{Origin:address(a)}})).status,200);
  const restored=await (await request(a)).json();
  assert.deepEqual(restored.plans.map(row=>row.id),[planA.id]);
  assert.equal(await readFile(oldPlan,'utf8'),previous);
  assert.ok(restored.templates.some(row=>row.name==='A模板'));
  assert.deepEqual((await (await request(b)).json()).plans.map(row=>row.id),[planB.id]);
});
