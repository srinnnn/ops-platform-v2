import assert from 'node:assert/strict';
import {createHash,createHmac} from 'node:crypto';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {archiveProof,closureProof,closureRequest} from '../extension/bape-closure.mjs';
import {bapeScope} from '../extension/bape-task.mjs';

const source=readFileSync(new URL('../extension/desk.js',import.meta.url),'utf8');
const origin='https://rscsiyu-sit.baozun.com',employee_id='employee';
const url=origin+'/workspace/workbench-p4?brand_id='+bapeScope.brand_id;
const ids={task_id:'a'.repeat(32),execution_id:'b'.repeat(32)};
const read={type:'OPS_BAPE_CLOSURE_CHECK_V1',...ids};
const meURL=origin+'/api/core/v1/me';
const path=origin+'/api/core/v1/automation/review-recovery/'+ids.execution_id;
const getURL=path+'?brand_id='+bapeScope.brand_id;
const sha=(text,format='hex')=>createHash('sha256').update(text).digest(format);
const code_challenge=sha('new isolated verifier','base64url');
const challenge='c'.repeat(64),proof='d'.repeat(64);
const required={...bapeScope,...ids,shop_id:'22',revision:17,device_suffix:'123abc',device_status:'OFFLINE',
  last_heartbeat_at:null,can_cancel:false,can_unlock:false,store_held:true,closure_received:false,
  recovery_mode:'NONE',state:'OUTCOME_UNKNOWN',device_confirmation:{phase:'ARCHIVE_REQUIRED',challenge}};
const running={...required,device_confirmation:{phase:'ARCHIVING',challenge:'e'.repeat(64)}};
const archived={...required,state:'EXECUTION_COMPLETED',revision:18,store_held:false,closure_received:true,
  recovery_mode:'AUTO',device_confirmation:{phase:'ARCHIVED',challenge:'f'.repeat(64)}};

test('同一原机证明绑定旧任务、当前挑战和新的授权挑战，不能与未导出收尾互换',async()=>{
  const binding={device_bearer:'synthetic-device'},job={verifier:'A'.repeat(43)};
  const oldGrant=sha(job.verifier,'base64url');
  const signed=await archiveProof(binding,job,challenge,code_challenge);
  const expected=createHmac('sha256',sha(binding.device_bearer))
    .update(['ops-core/bape-archive/v1',challenge,oldGrant,code_challenge].join('\n')).digest('hex');
  assert.equal(signed,expected);
  assert.notEqual(signed,await closureProof(binding,job,challenge));
  assert.notEqual(signed,await archiveProof(binding,job,proof,code_challenge));
  assert.notEqual(signed,await archiveProof(binding,job,challenge,sha('other','base64url')));
  for(const code of [undefined,'',oldGrant,'X'.repeat(43),code_challenge+'='])
    await assert.rejects(archiveProof(binding,job,challenge,code),/UNCONFIRMED/);
  await assert.rejects(archiveProof(binding,{},challenge,code_challenge),/UNCONFIRMED/);
});

test('只接受同一扩展的顶层工作台传来固定格式的原单核对请求',()=>{
  const sender={id:'ext',origin,frameId:0,url,tab:{id:5,url}};
  for(const operation of ['archiveInspect','archiveConfirm','archiveRun','archiveReceived']){
    const m={kind:'bape-closure',...ids,operation,challenge,employee_id};
    assert.equal(closureRequest(m,sender,'ext'),true);
    for(const change of [{proof},{code_challenge},{employee_id:''},{challenge:'bad'},{operation:'ARCHIVE'}]){
      assert.equal(closureRequest({...m,...change},sender,'ext'),false);
    }
    for(const wrong of [url+'#other',url+'&brand_id='+bapeScope.brand_id,url.replace('p4','p3')]){
      assert.equal(closureRequest(m,{...sender,url:wrong,tab:{...sender.tab,url:wrong}},'ext'),false);
    }
    assert.equal(closureRequest(m,{...sender,frameId:1},'ext'),false);
    assert.equal(closureRequest(m,{...sender,tab:{...sender.tab,pendingUrl:url}},'ext'),false);
  }
});

function fixture(row=required){
  const events={},calls=[],writes=[],worker=[],published=[];
  const f={row,archive:true,me:{status:'ACTIVE',is_superadmin:true,employee_id},csrf:'synthetic',
    write:()=>{f.row=running;},reply:m=>m.operation==='archiveConfirm'?{ok:true,proof,code_challenge}:{ok:true}};
  const location={origin,href:url};
  let listener;
  const document={addEventListener:(name,fn,capture)=>{if(name==='click'&&capture)listener=fn;}};
  const button={isConnected:true,ownerDocument:document,dataset:{taskId:ids.task_id,executionId:ids.execution_id},
    hasAttribute:name=>name==='data-bape-closure'||name==='data-bape-archive'&&f.archive};
  const window={document,addEventListener:(type,fn)=>{events[type]=fn;},
    postMessage:(data,target)=>published.push({data:structuredClone(data),target})};
  window.top=window;
  const runtime={id:'ext',onMessage:{addListener(){}},sendMessage:async m=>{
    if(m.kind!=='bape-closure')return;
    worker.push(structuredClone(m));
    return f.reply(m);
  }};
  const fetch=async(url,init)=>{
    calls.push({url,...init});
    if(init.method==='POST'){
      writes.push(JSON.parse(init.body));
      await f.write();
    }
    return {url,redirected:false,status:200,json:async()=>structuredClone(url===meURL?f.me:url===getURL?f.row:null)};
  };
  runInNewContext(source,{window,location,chrome:{runtime},fetch,AbortSignal,setInterval:()=>1,clearInterval(){},
    cookieStore:{get:async()=>({value:f.csrf})}});
  return Object.assign(f,{events,location,button,calls,writes,published,worker,ops:()=>worker.map(m=>m.operation),
    read:(data=read,extra={})=>events.message({source:window,origin,data,...extra}),
    click:(isTrusted=true,enabled=true)=>listener({isTrusted,target:{closest:selector=>
      enabled&&selector==='button[data-bape-closure]:enabled'?button:null}}),
    state:()=>published.at(-1)?.data.state});
}

test('真实点击仅发一次归档确认，等待服务端回读再通知原机，页面只收到任务状态',async()=>{
  const f=fixture();
  await f.read();
  assert.equal(f.state(),'ready');
  assert.deepEqual(f.ops(),['archiveInspect']);
  const writing=f.click();
  await Promise.all([writing,f.click(),f.read()]);
  assert.deepEqual(f.writes,[{brand_id:bapeScope.brand_id,task_id:ids.task_id,expected_revision:17,
    idempotency_key:'bape-archive-'+ids.execution_id,action:'ARCHIVE',device_confirmation:{challenge,proof,code_challenge}}]);
  assert.deepEqual(f.ops(),['archiveInspect','archiveConfirm','archiveRun']);
  assert.equal(f.worker.at(-1).challenge,running.device_confirmation.challenge);
  assert.equal(f.state(),'pending');
  f.row=archived;
  await f.read();
  assert.equal(f.state(),'closed');
  assert.equal(f.ops().at(-1),'archiveReceived');
  assert.equal(f.worker.at(-1).challenge,archived.device_confirmation.challenge);
  for(const c of f.calls){
    assert.equal(c.credentials,'same-origin');
    assert.equal(c.redirect,'error');
    assert.equal(c.cache,'no-store');
    if(c.method==='POST'){
      assert.equal(c.url,path);
      assert.equal(c.headers['X-CSRF-Token'],'synthetic');
    }else assert.ok(c.method==='GET'&&[meURL,getURL].includes(c.url));
  }
  for(const {data,target} of f.published){
    assert.equal(target,origin);
    assert.deepEqual(data,{type:'OPS_BAPE_CLOSURE_RESULT_V1',...ids,state:data.state});
  }
});

test('工作台消息、伪造点击和旧收尾按钮均不能触发归档确认，归档按钮也不能解锁旧单',async()=>{
  for(const row of [required,{...required,device_confirmation:{phase:'REQUIRED',challenge}}]){
    const f=fixture(row);
    await f.click();
    await f.read({...read,operation:'archiveConfirm'});
    await f.read({...read,proof});
    await f.read(read,{origin:origin+'.other'});
    await f.read(read,{source:{}});
    assert.deepEqual(f.calls,[]);
    await f.read();
    await f.click(false);
    await f.click(true,false);
    f.archive=row!==required;
    await f.click();
    assert.deepEqual(f.ops(),[row===required?'archiveInspect':'inspect']);
    assert.deepEqual(f.writes,[]);
  }
});

test('确认前后校验用途、挑战、本人身份和原机证明，发生变化停止写入',async()=>{
  for(const change of [
    f=>{f.csrf='';},f=>{f.me.is_superadmin=false;},f=>{f.me.employee_id='other';},
    f=>{f.row={...required,revision:18};},f=>{f.row={...required,device_confirmation:{phase:'REQUIRED',challenge}};},
    f=>{f.row={...required,device_confirmation:{phase:'ARCHIVE_REQUIRED',challenge:proof}};},
    f=>{f.reply=()=>({ok:true,proof});},f=>{f.reply=()=>({ok:true,proof:'',code_challenge});},
    f=>{f.reply=()=>({ok:true,proof,code_challenge:'A'.repeat(42)+'B'});},
    f=>{f.reply=()=>{f.archive=false;return {ok:true,proof,code_challenge};};},
    f=>{f.reply=()=>{f.me.employee_id='other';return {ok:true,proof,code_challenge};};},
    f=>{f.reply=()=>{f.events['portal-auth-expired']();return {ok:true,proof,code_challenge};};}
  ]){
    const f=fixture();
    await f.read();
    change(f);
    await f.click();
    assert.deepEqual(f.writes,[]);
    assert.equal(f.ops().includes('archiveRun'),false);
  }
});

test('响应丢失后不重发，确认中只读原单，复查不接受回退、错单或旧终态',async()=>{
  const f=fixture();
  f.write=()=>{throw Error('lost');};
  await f.read();
  await f.click();
  await f.read();
  await f.click();
  assert.deepEqual(f.ops(),['archiveInspect','archiveConfirm']);
  assert.equal(f.state(),'pending');
  for(const row of [{...running,revision:18},{...archived,revision:17},{...archived,revision:19},
    {...archived,state:'FAILED',recovery_mode:'MANUAL',device_confirmation:{phase:'RECEIVED',challenge}}]){
    f.row=row;
    await f.read();
    assert.equal(f.state(),'pending');
    assert.deepEqual(f.ops(),['archiveInspect','archiveConfirm']);
  }
  f.row=running;
  await f.read();
  f.row=required;
  await f.read();
  await f.click();
  assert.deepEqual(f.ops(),['archiveInspect','archiveConfirm','archiveRun']);
  assert.equal(f.writes.length,1);
});

test('点击后获取确认信息失败，原页面核实未提交后恢复本人确认，不自动提交',async()=>{
  const f=fixture();
  await f.read();
  f.csrf='';
  await f.click();
  f.csrf='synthetic';
  await f.read();
  assert.equal(f.state(),'reconfirm');
  assert.deepEqual(f.ops(),['archiveInspect','archiveInspect']);
  assert.equal(f.writes.length,0);
  await f.click();
  assert.equal(f.writes.length,1);
});

test('确认未被受理，必须重新读回新挑战并本人再次点击，不自动发送',async()=>{
  const f=fixture();
  f.write=()=>{throw Error('lost');};
  await f.read();
  await f.click();
  f.row={...required,device_confirmation:{phase:'ARCHIVE_REQUIRED',challenge:'9'.repeat(64)}};
  f.reply=m=>m.operation==='archiveInspect'?{ok:true,reconfirm:true}:{ok:true,proof,code_challenge};
  await f.read();
  assert.equal(f.state(),'reconfirm');
  assert.equal(f.writes.length,1);
  f.write=()=>{f.row=running;};
  await f.click();
  assert.equal(f.writes.length,2);
  assert.equal(f.ops().at(-1),'archiveRun');
  f.row=required;
  await f.read();
  assert.equal(f.state(),'pending');
});

test('重载后只据归档中读回恢复，拒绝并发重入，终态须同时核实原机和签收',async()=>{
  const f=fixture(running);
  let release;
  f.reply=()=>new Promise(resolve=>{release=resolve;});
  const started=f.read();
  await new Promise(resolve=>setImmediate(resolve));
  await Promise.all([f.read(),f.click(),f.read()]);
  assert.deepEqual(f.ops(),['archiveRun']);
  assert.equal(f.state(),'pending');
  release({ok:true});
  await started;
  f.reply=()=>({ok:true});
  await f.read();
  assert.deepEqual(f.ops(),['archiveRun','archiveRun']);
  assert.equal(f.calls.filter(c=>c.url===getURL).length,2);
  f.row=archived;
  f.reply=()=>({ok:false});
  await f.read();
  assert.equal(f.state(),'pending');
  f.reply=()=>({ok:true});
  await f.read();
  assert.equal(f.state(),'closed');
  assert.deepEqual(f.writes,[]);
  for(const row of [{...required,store_held:false},{...running,closure_received:true},{...running,can_unlock:true},
    {...running,task_id:ids.execution_id},{...running,shop_id:'23'},{...running,recovery_mode:'AUTO'},
    {...archived,store_held:true},{...archived,closure_received:false},{...archived,state:'FAILED'},
    {...archived,recovery_mode:'MANUAL'},{...archived,device_confirmation:{phase:'ARCHIVED',challenge:'bad'}}]){
    const bad=fixture(row);
    await bad.read();
    await bad.click();
    assert.deepEqual(bad.ops(),[]);
    assert.equal(bad.state(),'unavailable');
    assert.deepEqual(bad.writes,[]);
  }
});

test('另一页完成确认后只按相同版本续办，签收必须恰好推进一个版本',async()=>{
  for(const row of [{...running,revision:18},{...archived,revision:17},{...archived,revision:19}]){
    const f=fixture();
    await f.read();
    f.row=row;
    await f.read();
    assert.deepEqual(f.ops(),['archiveInspect']);
    assert.equal(f.state(),'unavailable');
  }
  const f=fixture();
  await f.read();
  f.row=running;
  await f.read();
  f.row=archived;
  await f.read();
  assert.deepEqual(f.ops(),['archiveInspect','archiveRun','archiveReceived']);
  assert.equal(f.state(),'closed');
  assert.deepEqual(f.writes,[]);
});

test('原件确认须有新阶段和本人点击，确认键与首次归档隔离，丢失响应只读原单',async()=>{
  const row={...required,device_confirmation:{phase:'SNAPSHOT_REQUIRED',challenge}};
  const f=fixture(row);
  f.reply=m=>m.operation==='archiveSnapshotConfirm'?{ok:true,proof,code_challenge}:{ok:true};
  await f.read();
  assert.equal(f.state(),'ready');
  await f.click(false);
  assert.equal(f.writes.length,0);
  f.write=()=>{f.row=running;throw Error('lost');};
  await f.click();await f.read();
  assert.deepEqual(f.writes,[{brand_id:bapeScope.brand_id,task_id:ids.task_id,expected_revision:17,
    idempotency_key:'bape-snapshot-'+ids.execution_id,action:'ARCHIVE',device_confirmation:{challenge,proof,code_challenge}}]);
  assert.deepEqual(f.ops().slice(0,3),['archiveSnapshotInspect','archiveSnapshotConfirm','archiveRun']);
  const g=fixture(row);
  await g.read();g.row=required;await g.click();
  assert.equal(g.writes.length,0);
});
