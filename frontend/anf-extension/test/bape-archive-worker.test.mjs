import assert from 'node:assert/strict';
import {createHash,createHmac} from 'node:crypto';
import test,{mock} from 'node:test';
import {connection} from '../extension/connection.mjs';
import {bapeScope} from '../extension/bape-task.mjs';

const origin='https://rscsiyu-sit.baozun.com',employee_id='owner';
const past='2025-12-01T01:00:00Z', now=()=>Date.parse(past)+60000;
const task_id='1'.repeat(32),execution_id='2'.repeat(32),binding_id='3'.repeat(32);
const binding={employee_id,origin,resource_generation:2,resource_id:'4'.repeat(32),
  expires_at:past,device_bearer:'opsd.'+binding_id+'.'+'a'.repeat(43)};
const original={task_id,execution_id,employee_id,binding_id,binding_generation:2,bape:true,phase:'downloading',
  runningRevision:3,waitingRevision:null,resume:'catalog',
  assignment:{task_id,execution_id,...bapeScope,message_type:'EXECUTION_ASSIGNMENT',source_application:'ops-p4-review'},
  verifier:'v'.repeat(43),expires:Date.parse(past),resource_id:'autostart-'+'5'.repeat(32),fileName:'file.zip',
  intent:{run_id:task_id},bound:{id:'123'},counts:{},standard:'6'.repeat(64)};
const old={version:'0.2.10',mode:'denied',handle:'old',bapeHistory:{mode:'denied'},binding,bapeJob:original};
const challenge='7'.repeat(64);
const hash=(s,format)=>createHash('sha256').update(s).digest(format);
const digest=crypto.subtle.digest.bind(crypto.subtle);
test.before(()=>mock.method(crypto.subtle,'digest',(alg,b)=>{
  if(new TextDecoder().decode(b)===task_id+'/'+execution_id)return Uint8Array.from(
    Buffer.from('02fb2602cb3f410e231b0f798c3b0d323c0a6857f812796b6b4dc70e817f34e9','hex')).buffer;
  return digest(alg,b);
}));
test.after(()=>mock.restoreAll());

function setup(record=old,archive=async()=>assert.fail('unexpected worker')){
  const gate={readers:new Set()}, calls=[],writes=[];
  const store={load:async()=>structuredClone(record),save:async next=>{writes.push(next);record=structuredClone(next);},
    clear:async()=>calls.push('clear')};
  const run=connection({store,gate,archive,enableBape:true,now,version:'0.2.13',schedule:async v=>{if(v)calls.push('alarm');},
    coupon:async()=>calls.push('claim'),request:async()=>{calls.push('network');throw Error();}});
  const send=(operation,more={})=>run('bape-closure',{task_id,execution_id,employee_id,challenge,operation,...more});
  return {run,send,gate,store,calls,writes};
}
test('升级保留原件，只有原员工原单可重新确认，确认前和结果不明时不启动',async()=>{
  const x=setup();
  for(const a of ['tick','check','revoke','resume','clear','connect'])assert.equal((await x.run(a,'old')).state,'closure');
  assert.deepEqual(await x.store.load(),old);
  assert.deepEqual(x.calls,[]);
  for(const m of [{employee_id:'other'},{execution_id:'0'.repeat(32)},{task_id:'0'.repeat(32)}])
    assert.deepEqual(await x.send('archiveConfirm',m),{ok:false});
  assert.deepEqual(await x.send('archiveRun'),{ok:false});
  assert.deepEqual(await x.send('archiveInspect'),{ok:true});
  const reply=await x.send('archiveConfirm');
  assert.deepEqual((await x.store.load()).bapeJob,original);
  const {verifier}=(await x.store.load()).archiveAttempt;
  assert.notEqual(verifier,original.verifier);
  const code_challenge=hash(verifier,'base64url');
  const proof=createHmac('sha256',hash(binding.device_bearer,'hex')).update(
    ['ops-core/bape-archive/v1',challenge,hash(original.verifier,'base64url'),code_challenge].join('\n')).digest('hex');
  assert.deepEqual(reply,{ok:true,proof,code_challenge});
  for(const op of ['archiveInspect','archiveConfirm','archiveReceived'])assert.equal((await x.send(op)).ok,false);
  const changed={challenge:'8'.repeat(64)};
  assert.deepEqual(await x.send('archiveInspect',changed),{ok:true,reconfirm:true});
  const fresh=await x.send('archiveConfirm',changed);
  assert.equal(fresh.code_challenge,code_challenge);
  assert.notEqual(fresh.proof,proof);
  assert.equal((await x.send('archiveConfirm',changed)).ok,false);
});
test('缺失或不符第三版恢复下载记录，确认前和已有确认时均不启动、不保存',async()=>{
  const {runningRevision,waitingRevision,...missing}=original;
  for(const bapeJob of [missing,{...missing,runningRevision},{...missing,waitingRevision},
      {...missing,runningRevision:1},{...original,phase:'login',resume:'downloading'},
      ...[null,false,0,1,2,4,5,'3'].map(r=>({...original,runningRevision:r})),
      ...[false,0,'',2,4].map(w=>({...original,waitingRevision:w}))]){
    for(const attempt of [{},{archiveAttempt:{verifier:'z'.repeat(43),challenge}}]){
      const record={...old,bapeJob,...attempt};
      const x=setup(record,async()=>x.calls.push('archive'));
      for(const op of ['archiveInspect','archiveConfirm','archiveRun','archiveReceived'])
        assert.deepEqual(await x.send(op),{ok:false});
      assert.deepEqual(await x.store.load(),record);
      assert.deepEqual(x.calls,[]);
      assert.deepEqual(x.writes,[]);
    }
  }
});
test('同一授权仅运行一次，终态保留两条历史且不重建连接',async()=>{
  let count=0,release;
  const waiting=new Promise(r=>{release=r;});
  const finish=Promise.withResolvers();
  const x=setup(old,async({attempt,persist})=>{
    count++;
    await waiting;
    await persist({...attempt,finalSent:true});
    finish.resolve();
  });
  await x.send('archiveConfirm');
  await Promise.all([x.send('archiveRun'),x.send('archiveRun')]);
  assert.equal(count,1);
  assert.equal((await x.send('archiveReceived')).ok,false);
  release();await finish.promise;
  await new Promise(r=>setImmediate(r));
  for(const op of ['archiveRun','archiveReceived','archiveReceived'])assert.equal((await x.send(op)).ok,true);
  const saved=await x.store.load();
  assert.equal(saved.mode,'empty');
  assert.deepEqual(saved.bapeHistory,old.bapeHistory);
  assert.deepEqual(saved.archiveHistory.bapeJob,original);
  assert.equal(count,1);
  assert.deepEqual(x.calls,[]);
});
test('缺证、其他活动任务、在途或未失效时不签收',async()=>{
  for(const row of [{job:{phase:'claim'}},{binding:{...binding,resource_generation:3}},
      ...[{expires:now()+1},{phase:'submitting'},{capture:'x'},{closed:true},{fileName:''},{rejection:{}}]
        .map(patch=>({bapeJob:{...original,...patch}}))]){
    assert.equal((await setup({...old,...row}).send('archiveConfirm')).ok,false);
  }
});
test('退出或换人立即停止在途读取，原日志保留',async()=>{
  for(const logout of [true,false]){
    let signal;
    const x=setup(old,async params=>{signal=params.signal;await new Promise(r=>signal.addEventListener('abort',r));});
    await x.run('owner',employee_id);
    await x.send('archiveConfirm');
    await x.send('archiveRun');
    if(logout)x.gate.endSession();else await x.run('owner','other');
    assert.equal(signal.aborted,true);
    assert.deepEqual((await x.store.load()).bapeJob,original);
    assert.equal((await x.send('archiveRun')).ok,false);
  }
});

test('新确认只接续原机失效且未上传的一次读取，原尝试留存，不复用原授权', async()=>{
  const prior={verifier:'X'.repeat(43),challenge:'a'.repeat(64),expires:now()-1,
    readStarted:true,ref:'c'.repeat(32),revision:152};
  for(const patch of [{expires:now()+1},{readStarted:false},{work:{}},{work:{phase:'upload'}},
      {finalSent:true},{snapshot:true},{received:true},{ref:null},{challenge}]){
    const x=setup({...old,archiveAttempt:{...prior,...patch}});
    for(const op of ['archiveSnapshotInspect','archiveSnapshotConfirm'])assert.equal((await x.send(op)).ok,false);
    assert.equal(x.writes.length,0);
  }
  const x=setup({...old,archiveAttempt:prior});
  assert.equal((await x.send('archiveSnapshotInspect')).ok,true);
  assert.equal(x.writes.length,0);
  assert.equal((await x.send('archiveSnapshotConfirm')).ok,true);
  const saved=await x.store.load();
  assert.deepEqual(saved.priorArchive,prior);
  assert.deepEqual(saved.bapeJob,original);
  assert.equal(saved.archiveAttempt.snapshot,true);
  assert.notEqual(saved.archiveAttempt.verifier,prior.verifier);
  assert.equal((await x.send('archiveSnapshotConfirm')).ok,false);
  assert.equal((await x.send('archiveConfirm',{challenge:'b'.repeat(64)})).ok,false);
  assert.equal(x.writes.length,1);
});
