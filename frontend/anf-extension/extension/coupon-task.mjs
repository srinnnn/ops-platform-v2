import {readMerchantContext} from './merchant-context.mjs';
import {collectRapido} from './rapido-coupon.mjs';

const host = 'https://rscsiyu-sit.baozun.com';
const core = '/api/core/v1/automation/';
const scope = {brand_id:'842552234f8c9496f6c55ba2359ae221',application_id:'p4-rapido-review'};
const merchant = {origins:['https://innoadmin.innourl.cn/*'],permissions:['scripting']};
const text = value => new TextEncoder().encode(value);
const b64 = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
const hex = bytes => Array.from(new Uint8Array(bytes), n=>n.toString(16).padStart(2,'0')).join('');
const digest = value => crypto.subtle.digest('SHA-256',text(value));
function canonical(value) {
  if (Array.isArray(value)) return '['+value.map(canonical).join(',')+']';
  if (value && typeof value==='object')
    return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}';
  return JSON.stringify(value);
}
const id = value => typeof value==='string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value);
const autoResource = value => typeof value==='string' && /^autostart-[a-f0-9]{32}$/.test(value);
const hash = value => typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const valid = ok => { if(!ok) throw Error('UNCONFIRMED'); };
function match(record, fields) {
  valid(record && Object.entries(fields).every(([key,value])=>record[key]===value));
}

async function send(path, body, token, signal, extra={}) {
  const url = host+path;
  const response = await fetch(url,{
    method:body===undefined?'GET':'POST', signal:AbortSignal.any([signal,AbortSignal.timeout(15000)]),
    credentials:'omit',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',
    headers:{Accept:'application/json',...(token?{Authorization:'Bearer '+token}:{}),
      ...(body===undefined?{}:{'Content-Type':typeof body==='string'?'text/plain':'application/json'}), ...extra},
    body:typeof body==='string'?body:JSON.stringify(body)
  });
  valid(response.url===url && !response.redirected);
  if(!response.ok){
    const code=(await response.json().catch(()=>null))?.error?.code;
    const expired=response.status===410 && code==='REVIEW_SESSION_APPROVAL_EXPIRED';
    const stale=response.status===409 && code==='REVISION_CONFLICT';
    const denied=response.status===403 && ['PERMISSION_DENIED','BRAND_DISABLED','BRAND_NOT_ENABLED'].includes(code);
    throw Object.assign(Error('UNCONFIRMED'),{status:response.status,expired,stale,denied});
  }
  const raw=await response.text();
  valid(raw.length<=16*1024*1024);
  return JSON.parse(raw);
}

// Ignore stale list pages left open before a login interruption. No list
// contents leave the page. New documents can only trigger a fresh scope check.
async function merchantLists(browser,signal){
  const list='https://innoadmin.innourl.cn/inno/bonus.php';
  const tabs=await browser.tabs.query({url:list+'*'});
  const documents=[];
  for(const tab of tabs){
    if(tab.status!=='complete'||tab.pendingUrl||![list,list+'?from=pre'].includes(tab.url)||!Number.isInteger(tab.id))continue;
    signal.throwIfAborted();
    if(!await browser.permissions.contains(merchant))break;
    try{
      const frames=await browser.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},
        world:'ISOLATED',func:readMerchantContext,args:['rapido',new URL(list).origin]});
      if(frames.length===1 && frames[0]?.frameId===0 && frames[0].result?.status==='page' && id(frames[0].documentId))
        documents.push(frames[0].documentId);
    }catch{/* A closed or navigating tab is not evidence of a completed login. */}
  }
  return documents;
}

async function stopProof(issued,expected,localRun,now) {
  const {key,key_id}=issued;
  valid(typeof key==='string' && /^[a-zA-Z0-9_-]{43}$/.test(key));
  match(issued.scope,expected);
  valid(Object.keys(issued.scope).length===Object.keys(expected).length);
  const bytes=Uint8Array.from(atob(key.replaceAll('-','+').replaceAll('_','/')+'='),c=>c.charCodeAt(0));
  valid(key_id==='task-v1-'+hex(await crypto.subtle.digest('SHA-256',bytes)));
  const signer=await crypto.subtle.importKey('raw',bytes,{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const payload={...expected,local_run_id:localRun,version:'P4_STOP_V1',key_id,active_operations:0,
    control_channel:'CLOSED',stopped_at:new Date(now()).toISOString()};
  const signature=hex(await crypto.subtle.sign('HMAC',signer,text(canonical(payload))));
  return {payload,signature};
}

// The encrypted registration journal contains only the current task and its
// original idempotency inputs. A suspended worker never reruns a merchant read.
export async function couponStep({browser, binding, bearer, job, persist, now, signal, checkOnly=false, collect=collectRapido, request=send}) {
  const allowed=()=>browser.permissions.contains(merchant);
  const device=core+'resources/'+binding.resource_id+'/review-starts';
  const owner={employee_id:binding.employee_id,binding_id:binding.device_bearer.split('.')[1],
    binding_generation:binding.resource_generation};
  const save=async patch=>{
    job={...job,...patch};
    await persist(job);
  };
  const fresh=!job;
  if(!job) {
    if(!await allowed()) return;
    await save({phase:'poll',...owner,verifier:b64(crypto.getRandomValues(new Uint8Array(32)))});
  }
  match(job,owner);
  valid(/^[A-Za-z0-9_-]{43}$/.test(job.verifier));
  const renewOffer=error=>{
    if(error.expired!==true || !['poll','redeem'].includes(job.phase))throw error;
    return save({verifier:b64(crypto.getRandomValues(new Uint8Array(32))),renewOffer:true});
  };
  if(['poll','redeem','claim'].includes(job.phase)){
    if(!await allowed()) return;
    const code_challenge=b64(new Uint8Array(await digest(job.verifier)));
    let offer;
    try {
      offer=await request(device,{chrome_rapido_coupon:true,code_challenge},bearer,signal);
    } catch(error) {
      // A previous challenge may have an outstanding offer. Keep it even
      // when a subsequent poll is denied. Never discard a redeem or claim.
      if(fresh && job.phase==='poll' && !signal.aborted && error.denied===true)return 'rapidoDenied';
      // Only an explicit pre-claim expiry can rotate this challenge.
      return renewOffer(error);
    }
    if(job.renewOffer && job.task_id){
      match(offer,{...scope,available:true,task_id:job.task_id,execution_id:job.execution_id});
      await save({renewOffer:false});
    }
    if(job.phase==='poll'){
      if(offer.available===false) return persist(null);
      match(offer,{...scope,available:true});
      valid(id(offer.task_id)&&id(offer.execution_id));
      await save({phase:'redeem',task_id:offer.task_id,execution_id:offer.execution_id});
    } else if(offer.available!==false){
      match(offer,{...scope,available:true,task_id:job.task_id,execution_id:job.execution_id});
    }
  }
  // A manual status check can re-establish polling but cannot claim work.
  if(checkOnly)return;
  const task={...scope,task_id:job.task_id};
  valid(id(task.task_id)&&id(job.execution_id));
  if(job.phase==='redeem'){
    let grant;
    try {
      grant=await request(core+'review-session-grants/redeem',{code_verifier:job.verifier},null,signal);
    } catch(error) {
      return renewOffer(error);
    }
    match(grant,{...task,resource_generation:1});
    valid(autoResource(grant.resource_id)&&grant.device_bearer==='p4s.'+b64(new Uint8Array(await digest('ops-core/p4-review/session\0'+job.verifier))));
    const expires=Date.parse(grant.expires_at);
    valid(expires>now() && expires-now()<=7205000);
    await save({phase:'claim',resource_id:grant.resource_id,expires});
  }
  const resource={resource_id:job.resource_id,resource_generation:1};
  const execution={...task,execution_id:job.execution_id};
  const token='p4s.'+b64(new Uint8Array(await digest('ops-core/p4-review/session\0'+job.verifier)));
  valid(autoResource(resource.resource_id)&&job.expires>now());
  const run=(path,body)=>request(core+path,body,token,signal);
  const resourcePath='resources/'+job.resource_id;
  const executionPath='executions/'+job.execution_id;
  async function heartbeat(){
    const row=await run(resourcePath);
    match(row,resource);
    valid(Number.isSafeInteger(row.revision)&&row.revision>0&&row.runtime_version);
    const ack=await run(resourcePath+'/heartbeats',{resource_generation:1,expected_revision:row.revision,
      event_id:crypto.randomUUID(),runtime_version:row.runtime_version,observed_at:new Date(now()).toISOString()});
    match(ack,{...resource,revision:row.revision+1});
    return ack.revision;
  }
  if(job.phase==='claim'){
    valid(await allowed());
    const revision=await heartbeat();
    if(!job.claim)await save({claim:{resource_generation:1,expected_revision:revision,idempotency_key:crypto.randomUUID()}});
    let assignment;
    try {
      ({assignment}=await run(resourcePath+'/claims',job.claim));
    } catch(error){
      // Core replays an existing receipt before checking the revision. Only
      // a confirmed conflict on the old request permits a fresh claim.
      if(error.stale!==true || revision===job.claim.expected_revision)throw error;
      await save({claim:null});
      return;
    }
    if(assignment===null){await save({claim:null});return;}
    match(assignment,{...execution,message_type:'EXECUTION_ASSIGNMENT',source_application:'ops-p4-review'});
    valid(id(assignment.lease_id)&&Number.isSafeInteger(assignment.fencing_token)&&assignment.fencing_token>0);
    await save({phase:'start',assignment,started:new Date(now()).toISOString()});
  }
  const a=job.assignment;
  match(a,execution);
  const lease={...resource,lease_id:a.lease_id,fencing_token:a.fencing_token};
  const headers={'X-P4-Resource-Id':resource.resource_id,'X-P4-Resource-Generation':'1',
    'X-P4-Execution-Id':a.execution_id,'X-P4-Lease-Id':a.lease_id,'X-P4-Fencing-Token':String(a.fencing_token)};
  const p4=(path,body)=>request('/api/p4/v1/'+path,body,token,signal,headers);
  const path='rapido/tasks/'+a.task_id+'/';
  const original='tasks/'+a.task_id+'/';
  let renewal=0;
  async function checkpoint(){
    signal.throwIfAborted();
    valid(job.expires>now()&&await allowed());
    const check=await run(executionPath+'/lease-checks',{...lease,...task});
    match(check,{...execution,...lease,...owner,chrome_rapido_coupon:true,execution_target:'EMPLOYEE_AGENT'});
    if(now()>=renewal){
      await heartbeat();
      valid(Number.isSafeInteger(check.execution_revision)&&check.execution_revision>0);
      const renewed=await run(executionPath+'/lease-renewals',{...lease,expected_revision:check.execution_revision,idempotency_key:crypto.randomUUID()});
      match(renewed,{execution_id:a.execution_id,lease_id:a.lease_id,fencing_token:a.fencing_token,revision:check.execution_revision+1});
      valid(Date.parse(renewed.lease_expires_at)>now());
      renewal=now()+10000;
    }
  }
  async function event(index){
    const status=['','RUNNING','UPLOAD_PENDING','VALIDATING','EXECUTION_COMPLETED'][index];
    const event_id=a.task_id+'-'+index;
    const reply=await run(executionPath+'/events',{...a,message_type:'EXECUTION_REPORT',status,event_id,
      event_revision:index,progress:index===4?100:1,result_ref:index>=3?a.task_id:null,error_code:null});
    match(reply,{event_id,dispatch_state:status,business_validation_required:false});
    valid(Number.isSafeInteger(reply.execution_revision)&&reply.execution_revision>0);
    if(index===4)valid(reply.closure_state==='RECEIVED'&&reply.lease_current===false);
    else valid(reply.lease_current===true&&reply.business_validation_required===false);
  }
  if(job.phase==='reading')return save({phase:'uncertain'});
  if(job.phase==='uncertain')return;
  const target={...execution,tool:'rapido',operation:'coupon',shop_id:'sit-rapido-review',employee_id:binding.employee_id};
  if(job.phase==='start'||job.phase==='login'){
    await checkpoint();
    if(job.phase==='login'){
      // After a closed login prompt, wait for an operator-owned list page.
      // Do not repeatedly open merchant tabs or send a second RUNNING event.
      const verified=await merchantLists(browser,signal);
      if(!verified.some(doc=>!job.oldLists?.includes(doc)))return;
      await checkpoint();
    }else await event(1);
    const context=await p4(path+'collector-context');
    match(context,target);
    valid(hash(context.standard_sha256)&&Array.isArray(context.coupon_ids)&&context.coupon_ids.length>0);
    if(job.phase==='login')valid(job.standard===context.standard_sha256 && canonical(job.coupons)===canonical(context.coupon_ids));
    await save({phase:'reading',standard:context.standard_sha256,coupons:context.coupon_ids});
    let captured;
    try {
      captured=await collect({browser,context,checkpoint,signal});
    }catch(error){
      if(error.code!=='RAPIDO_LOGIN'||error.closed!==true||signal.aborted)throw error;
      const oldLists=await merchantLists(browser,signal);
      return save({phase:'login',oldLists});
    }
    valid(captured.closed===true);
    match(captured.packet,{task_id:a.task_id,standard_sha256:job.standard,operation:'coupon',collection_complete:true});
    await checkpoint();
    await save({phase:'upload',closed:true,capture:hex(await digest(canonical(captured.packet)))});
    const ack=await p4(path+'collector-captures',captured.packet);
    match(ack,{...target,standard_sha256:job.standard});
    valid(ack.capture_sha256===job.capture);
    await save({phase:'review'});
  }
  valid(job.closed===true);
  if(job.phase==='upload'||job.phase==='review'){
    await checkpoint();
    const result=await p4(path+'collector-result');
    match(result,{...target,...owner,standard_sha256:job.standard});
    valid(hash(job.capture) && result.capture_sha256===job.capture);
    if(job.phase==='upload')await save({phase:'review'});
    const checks=result.coupon_checks;
    if(result.stop_ready!==true||result.coupon_review_pending!==false){
      if(checks && Object.keys(checks).length===job.coupons.length && job.coupons.every(k=>Object.hasOwn(checks,k))){
        const done=job.coupons.filter(k=>['passed','problem'].includes(checks[k])).length;
        if(job.reviewed?.done!==done)await save({reviewed:{done,total:job.coupons.length}});
      }
      return;
    }
    valid(Number.isSafeInteger(result.coupon_review_revision)&&result.coupon_review_revision>0&&
      Object.keys(checks).length===job.coupons.length&&job.coupons.every(k=>Object.hasOwn(checks,k)&&['passed','problem'].includes(checks[k])));
    const fact=result.review_result;
    match(fact,{producer:'FUNCTIONS',standard_sha256:job.standard,capture_sha256:job.capture});
    const archive=result.file_archive;
    valid(hash(fact.result_sha256)&&archive.state==='VERIFIED'&&archive.output.state==='VERIFIED'&&archive.output.files.length===1);
    const [file]=archive.output.files;
    valid(id(file.file_id)&&hash(file.sha256)&&Number.isSafeInteger(file.size)&&file.size>0);
    const localRun=hex(await digest(JSON.stringify([a.task_id,fact.result_sha256,file.file_id,file.sha256,file.size]))).slice(0,32);
    valid(localRun===result.local_run_id);
    const issued=await p4(original+'stop-credential',job.verifier);
    const proof=await stopProof(issued,{...execution,...lease,store_id:target.shop_id,input_sha256:job.standard},localRun,now);
    await save({phase:'proof',proof,reviewRevision:result.coupon_review_revision});
  }
  if(job.phase==='proof'){
    await checkpoint();
    let ack;
    try {
      ack=await p4(original+'stop-proof',job.proof);
    } catch(error) {
      if(![409,422].includes(error.status))throw error;
      // A reviewer can update a decision between signing and recording.
      const latest=await p4(path+'collector-result');
      match(latest,{...target,...owner,standard_sha256:job.standard,capture_sha256:job.capture});
      if(latest.coupon_review_pending===true ||
        (Number.isSafeInteger(latest.coupon_review_revision)&&latest.coupon_review_revision>job.reviewRevision) ||
        (latest.stop_ready===true && id(latest.local_run_id) && latest.local_run_id!==job.proof.payload.local_run_id))
        return save({phase:'review',proof:null});
      throw error;
    }
    const proof_sha256=hex(await digest(canonical(job.proof)));
    match(ack,{task_id:a.task_id,execution_id:a.execution_id,proof_sha256,state:'RECORDED'});
    await save({phase:'finish',index:2});
  }
  valid(job.phase==='finish'&&[2,3,4].includes(job.index));
  for(let i=job.index;i<=4;i++){
    if(i<4)await checkpoint();
    await event(i);
    if(i<4)await save({index:i+1});
  }
  await persist(null);
  return 'completed';
}
