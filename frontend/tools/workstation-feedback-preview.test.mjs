import assert from 'node:assert/strict';
import test from 'node:test';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';

test('employee feedback persists across restart, respects identity and reaches the submitter after handling',async t=>{
  const root=await mkdtemp(join(tmpdir(),'workstation-feedback-')),dist=join(root,'dist');
  await mkdir(dist);await writeFile(join(dist,'index.html'),'');
  const port=30000+process.pid%29000;
  const employee='http://127.0.0.1:'+port, admin='http://127.0.0.1:'+(port+1);
  const mine='/api/core/v1/me/feedback',queue='/api/core/v1/admin/feedback';
  let processHandle,exited;
  async function start(){
    processHandle=spawn(process.execPath,[fileURLToPath(new URL('./workstation-preview/workstation-preview.mjs',import.meta.url)),dist],
      {env:{...process.env,PORTAL_FIXTURE_BASE_PORT:String(port)},stdio:'ignore'});
    exited=once(processHandle,'exit');
    for(let n=0;n<120;n++){
      if(await fetch(employee+'/__fixture/id').then(r=>r.ok,()=>false))return;
      await delay(50);
    }
    throw Error('预览启动超时');
  }
  async function stop(){if(processHandle&&processHandle.exitCode===null){processHandle.kill();await exited;}processHandle=null;}
  t.after(async()=>{await stop();await rm(root,{recursive:true,force:true});});
  async function write(host,path,method,body){
    const resp=await fetch(host+mine);
    const csrf=resp.headers.get('set-cookie').split(';')[0].split('=')[1];
    return fetch(host+path,{method,headers:{origin:host,'content-type':'application/json','x-csrf-token':csrf},body:JSON.stringify(body)});
  }
  await start();
  const draft={id:randomUUID(),category:'problem',content:'筛选后找不到任务'};
  assert.equal((await fetch(employee+mine,{method:'POST',body:JSON.stringify(draft)})).status,403);
  for (let i=0;i<2;i++)assert.equal((await write(employee,mine,'POST',draft)).status,200);
  assert.equal((await write(employee,mine,'POST',{...draft,content:'不同反馈'})).status,409);
  assert.equal((await fetch(employee+queue)).status,403);
  assert.deepEqual((await (await fetch(admin+mine)).json()).items,[]);
  await stop();await start();
  const list=await (await fetch(admin+queue)).json();
  assert.equal(list.items.length,1);assert.equal(list.items[0].content,draft.content);
  assert.ok(!('owner' in list.items[0]));
  for (const status of ['reviewing','resolved','resolved']){
    assert.equal((await write(admin,queue+'/'+draft.id,'PATCH',{status,reply:'已记录并核对'})).status,200);
  }
  assert.equal((await write(admin,queue+'/'+draft.id,'PATCH',{status:'reviewing',reply:'退回'})).status,409);
  const {items}=await (await fetch(employee+mine)).json();
  assert.equal(items[0].reply,'已记录并核对');assert.equal(items[0].status,'resolved');
});
