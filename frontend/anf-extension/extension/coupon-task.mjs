import {readMerchantContext} from './merchant-context.mjs';
import {collectRapido,coversFrozenCoupons} from './rapido-coupon.mjs';

const host = 'https://rscsiyu-sit.baozun.com';
const core = '/api/core/v1/automation/';
import {bapeSite} from './bape-page.mjs';
import {archiveCompletionRevision,bapeTask,bapeScope} from './bape-task.mjs';
const couponScope = {brand_id:'842552234f8c9496f6c55ba2359ae221',application_id:'p4-rapido-review'};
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
  const upload=body instanceof FormData;
  const response = await fetch(url,{
    method:upload?'PUT':body===undefined?'GET':'POST', signal:AbortSignal.any([signal,AbortSignal.timeout(upload?120000:15000)]),
    credentials:'omit',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',
    headers:{Accept:'application/json',...(token?{Authorization:'Bearer '+token}:{}),
      ...(upload||body===undefined?{}:{'Content-Type':typeof body==='string'?'text/plain':'application/json'}), ...extra},
    body:upload||typeof body==='string'?body:JSON.stringify(body)
  });
  valid(response.url===url && !response.redirected);
  if(!response.ok){
    const result=await response.json().catch(()=>null);
    const code=result?.error?.code;
    const expired=response.status===410 && code==='REVIEW_SESSION_APPROVAL_EXPIRED';
    const stale=response.status===409 && code==='REVISION_CONFLICT';
    const denied=response.status===403 && ['PERMISSION_DENIED','BRAND_DISABLED','BRAND_NOT_ENABLED'].includes(code);
    const terminal=expired && ['unclaimed','available','binding_id','execution_id','task_id'].some(k=>Object.hasOwn(result,k))
      ? result : undefined;
    throw Object.assign(Error('UNCONFIRMED'),{status:response.status,expired,stale,denied,terminal,
      captureRejected:response.status===422 && path.endsWith('/bape-result') &&
        result?.detail==='BAPE_CAPTURE_INVALID',
      retryCapture:response.status===409 && path.endsWith('/bape-result') &&
        ['BAPE_CAPTURE_NOT_RECEIVED','BAPE_ARCHIVE_RESUBMISSION_REQUIRED'].includes(result?.detail??code)});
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

async function stopProof(issued,expected,localRun,now,noExport=false) {
  const {key,key_id}=issued;
  valid(typeof key==='string' && /^[a-zA-Z0-9_-]{43}$/.test(key));
  match(issued.scope,expected);
  valid(Object.keys(issued.scope).length===Object.keys(expected).length);
  const bytes=Uint8Array.from(atob(key.replaceAll('-','+').replaceAll('_','/')+'='),c=>c.charCodeAt(0));
  valid(key_id==='task-v1-'+hex(await crypto.subtle.digest('SHA-256',bytes)));
  const signer=await crypto.subtle.importKey('raw',bytes,{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const payload={...expected,local_run_id:localRun,version:noExport?'P4_BAPE_NO_EXPORT_V1':'P4_STOP_V1',key_id,active_operations:0,
    control_channel:'CLOSED',stopped_at:new Date(now()).toISOString()};
  const signature=hex(await crypto.subtle.sign('HMAC',signer,text(canonical(payload))));
  return {payload,signature};
}

// This path never polls a device, claims a task or renews a lease. Only the
// separately approved archive grant can read the original under its old fence.
export async function archiveStep({browser,original,attempt,persist,now,signal,request=send,openMerchant}) {
  const completion=archiveCompletionRevision(original);
  // Archive progress cannot rewrite the original execution's event cursor.
  valid(original.phase==='downloading'&&completion&&
    !Object.hasOwn(attempt.work??{},'runningRevision')&&!Object.hasOwn(attempt.work??{},'waitingRevision'));
  const {task_id,execution_id,resource_id,assignment:a,binding_id,binding_generation,employee_id}=original;
  const owner={employee_id,binding_id,binding_generation};
  const task={...bapeScope,task_id}, execution={...task,execution_id};
  const resource={resource_id,resource_generation:1};
  match(a,{...execution,message_type:'EXECUTION_ASSIGNMENT',source_application:'ops-p4-review'});
  valid(autoResource(resource_id)&&id(a.lease_id)&&Number.isSafeInteger(a.fencing_token)&&a.fencing_token>0);
  const lease={...resource,lease_id:a.lease_id,fencing_token:a.fencing_token};
  const {verifier}=attempt;
  valid(/^[A-Za-z0-9_-]{43}$/.test(verifier)&&verifier!==original.verifier&&original.expires<=now());
  const access=async()=>{
    signal.throwIfAborted();
    valid(await browser.permissions.contains(bapeSite));
    signal.throwIfAborted();
  };
  const update=async patch=>{
    signal.throwIfAborted();
    attempt={...attempt,...patch};
    await persist(attempt);
  };
  await access();
  const token='p4s.'+b64(new Uint8Array(await digest('ops-core/bape-archive/v1\0'+verifier)));
  if(!attempt.expires){
    if(attempt.snapshot){
      valid(!attempt.redeemSent);
      await update({redeemSent:true});
    }
    const receipt=await request(core+'review-session-grants/redeem',
      {archive_only:true,code_verifier:verifier},null,signal);
    match(receipt,{...execution,...resource,archive_only:true,device_bearer:token});
    const expires=Date.parse(receipt.expires_at);
    valid(expires>now()&&expires-now()<=7205000);
    await update({expires});
  }
  const run=(path,body)=>request(core+'executions/'+execution_id+'/'+path,body,token,signal);
  const checkpoint=async()=>{
    await access();
    valid(attempt.expires>now());
    const check=await run('lease-checks',{...lease,...task});
    match(check,{...execution,...lease,...owner,chrome_bape_price:true,execution_target:'EMPLOYEE_AGENT',archive_only:true});
    valid(attempt.snapshot===true ? check.bape_export_snapshot===true : !Object.hasOwn(check,'bape_export_snapshot'));
    valid(Number.isSafeInteger(check.execution_revision)&&check.execution_revision>0&&
      Date.parse(check.archive_expires_at)===attempt.expires&&attempt.expires>now()&&
      Date.parse(check.lease_expires_at)<=now()&&/^[a-f0-9]{32}$/.test(check.archive_ref));
    if(!attempt.ref)await update({ref:check.archive_ref,revision:check.execution_revision});
    valid(attempt.ref===check.archive_ref&&attempt.revision===check.execution_revision);
    signal.throwIfAborted();
  };
  const headers={'X-P4-Resource-Id':resource_id,'X-P4-Resource-Generation':'1',
    'X-P4-Execution-Id':execution_id,'X-P4-Lease-Id':a.lease_id,'X-P4-Fencing-Token':String(a.fencing_token)};
  const p4=async (path,body,extra)=>{
    const prefix='tasks/'+task_id+'/';
    valid(path.startsWith(prefix)&&!extra&&!attempt.finalSent&&
      ['input','bape-result','bape-capture','stop-credential','stop-proof'].includes(path.slice(prefix.length)));
    await access();
    valid(attempt.expires>now());
    if(attempt.snapshot && path===prefix+'stop-proof'){
      valid(!attempt.proofSent);
      await update({proofSent:true});
    }
    return request('/api/p4/v1/'+path,body,token,signal,headers);
  };
  const event=async(status,revision)=>{
    valid(status==='EXECUTION_COMPLETED'&&revision===completion&&attempt.work?.phase==='finish'&&!attempt.finalSent);
    await checkpoint();
    await update({finalSent:true});
    const event_id=task_id+'-'+revision;
    const reply=await run('events',{...a,message_type:'EXECUTION_REPORT',status,event_id,
      event_revision:revision,progress:100,result_ref:task_id,error_code:null});
    match(reply,{event_id,dispatch_state:status,business_validation_required:false,
      closure_state:'RECEIVED',lease_current:false,execution_revision:attempt.revision+1});
    valid(id(reply.receipt_id));
  };
  valid(!attempt.finalSent);
  await checkpoint();
  const save=patch=>update({work:{...attempt.work,...patch}});
  const job={...original,phase:'downloading',...attempt.work,verifier,expires:attempt.expires};
  // An interrupted read is uncertain. A completed upload can only be looked
  // up, never submitted again, even after suspension of this worker.
  if(job.phase==='downloading')valid(!attempt.readStarted);
  return bapeTask({browser,job,owner,execution,lease,checkpoint,p4,event,stopProof,save,archiveOnly:true,exportSnapshot:attempt.snapshot===true,
    startDownload:()=>update({readStarted:true}),
    persist:async value=>{valid(value===null&&attempt.finalSent);await update({received:true});},
    now,signal,canonical,openMerchant});
}

// The encrypted registration journal contains only the current task and its
// original idempotency inputs. A suspended worker never reruns a merchant read.
export async function couponStep({browser, binding, bearer, job, persist, now, signal, checkOnly=false, deferRead=false, collect=collectRapido, request=send, enableBape=false, onlyBrand, openMerchant, onBape}) {
  const canBape=enableBape && await browser.permissions.contains(bapeSite);
  const canCoupon=await browser.permissions.contains(merchant);
  const capabilities={...(canBape?{chrome_bape_price:true}:{}),...(canCoupon?{chrome_rapido_coupon:true}:{})};
  const pickup=job?.task_id?(job.bape?'bape':'rapido'):onlyBrand;
  if(!job?.task_id && (pickup==='bape'&&!canBape||pickup==='rapido'&&!canCoupon))return;
  let scope=job?.bape?bapeScope:couponScope;
  const allowed=()=>job?.bape ? enableBape && browser.permissions.contains(bapeSite)
    :job?.task_id?browser.permissions.contains(merchant):canBape||canCoupon;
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
  const preClaim=()=>['poll','redeem'].includes(job.phase) &&
    !['resource_id','claim','assignment','started','expires'].some(k=>Object.hasOwn(job,k));
  const renewOffer=error=>{
    if(error.expired!==true || error.terminal || !preClaim())throw error;
    return save({verifier:b64(crypto.getRandomValues(new Uint8Array(32))),renewOffer:true,
      previousVerifier:job.task_id ? job.previousVerifier??job.verifier : undefined});
  };
  const unclaimed=async (proof,retryPoll=false)=>{
    signal.throwIfAborted();
    // Redemption alone allocates a temporary resource. Never abandon a
    // durable claim request, even if the first claim response was lost.
    const allocated=job.phase==='claim' && autoResource(job.resource_id) && Number.isSafeInteger(job.expires) && job.expires>0 &&
      !['claim','assignment','started'].some(key=>Object.hasOwn(job,key));
    valid((preClaim() || allocated) && id(proof?.task_id) && id(proof?.execution_id));
    match(proof?.error,{code:'REVIEW_SESSION_APPROVAL_EXPIRED',outcome:'NOT_APPLIED'});
    match(proof,{...(!job.task_id&&canBape&&proof.application_id===bapeScope.application_id?bapeScope:scope),available:false,unclaimed:true,binding_id:owner.binding_id,
      resource_generation:owner.binding_generation});
    if(allocated)match(proof,{review_resource_id:job.resource_id,review_resource_generation:1});
    else valid(!Object.hasOwn(proof,'review_resource_id') && !Object.hasOwn(proof,'review_resource_generation'));
    if(job.phase==='redeem' || allocated)match(proof,{task_id:job.task_id,execution_id:job.execution_id});
    else valid(!job.task_id && !job.execution_id);
    // If another offer arrived on the new challenge, retrace that poll on
    // the next alarm. Never redeem it in the old order's recovery step.
    await persist(retryPoll ? {phase:'poll',...owner,verifier:job.verifier} : null);
    return 'unclaimed';
  };
  if(['poll','redeem','claim'].includes(job.phase)){
    if(!await allowed()) return;
    const poll=async verifier=>{
      valid(typeof verifier==='string' && /^[A-Za-z0-9_-]{43}$/.test(verifier));
      const code_challenge=b64(new Uint8Array(await digest(verifier)));
      signal.throwIfAborted();
      const flags={...capabilities};
      if(pickup && canBape && canCoupon)flags.pickup_only=pickup==='bape'?'chrome_bape_price':'chrome_rapido_coupon';
      return request(device,{...flags,code_challenge},bearer,signal);
    };
    let offer;
    try {
      offer=await poll(job.verifier);
    } catch(error) {
      if(error.status===410 && error.expired && error.terminal)return unclaimed(error.terminal);
      // A previous challenge may have an outstanding offer. Keep it even
      // when a subsequent poll is denied. Never discard a redeem or claim.
      if(fresh && job.phase==='poll' && !signal.aborted && error.denied===true)return 'rapidoDenied';
      // Only an explicit pre-claim expiry can rotate this challenge.
      return renewOffer(error);
    }
    if(job.renewOffer && job.task_id){
      // A new challenge may encounter another queued task if the old offer
      // reached its final deadline while Chrome slept. Only the old challenge
      // can prove the original task never acquired a resource.
      if(job.previousVerifier && (offer?.available!==true || offer.task_id!==job.task_id ||
          offer.execution_id!==job.execution_id)){
        try {await poll(job.previousVerifier);}
        catch(error){
          if(error.status===410 && error.expired && error.terminal)return unclaimed(error.terminal,offer?.available===true);
          throw error;
        }
      }
      match(offer,{...scope,available:true,task_id:job.task_id,execution_id:job.execution_id});
      await save({renewOffer:false,previousVerifier:undefined});
    }
    if(job.phase==='poll'){
      if(offer.available===false) return persist(null);
      const bape=offer.chrome_bape_price===true;
      valid(!pickup||pickup===(bape?'bape':'rapido'));
      valid(bape ? canBape && !offer.chrome_rapido_coupon : canCoupon);
      scope=bape?bapeScope:couponScope;
      match(offer,{...scope,available:true});
      valid(id(offer.task_id)&&id(offer.execution_id));
      await save({phase:'redeem',...(bape?{bape:true}:{}),task_id:offer.task_id,execution_id:offer.execution_id});
    } else if(offer.available!==false){
      match(offer,{...scope,available:true,task_id:job.task_id,execution_id:job.execution_id});
    }
  }
  if(job.bape)onBape?.();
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
  // A rejected or ambiguous transfer cannot be replayed. Check the original
  // closure as soon as the wait event is recorded, even before session expiry.
  const awaitingClosure=job.bape && job.waitingRevision &&
    ['unconfirmed','changed','rejected'].includes(job.phase);
  // The last coupon event may have committed before Chrome went to sleep.
  // Once the grant expires, only the original device can read that receipt.
  const couponFinal=!job.bape && job.closed===true && job.phase==='finish' && job.index===4;
  if((job.bape || couponFinal) && job.assignment && Number.isSafeInteger(job.expires) && job.expires>0 &&
      (job.expires<=now() || awaitingClosure)){
    valid((!job.bape || enableBape) && autoResource(resource.resource_id));
    match(job.assignment,{...execution,message_type:'EXECUTION_ASSIGNMENT',source_application:'ops-p4-review'});
    signal.throwIfAborted();
    const code_challenge=b64(new Uint8Array(await digest(job.verifier)));
    const lookup=job.bape?{chrome_bape_status:true}:{chrome_rapido_coupon_status:true};
    let receipt;
    try {
      receipt=await request(device,{...lookup,code_challenge,task_id:job.task_id,
        execution_id:job.execution_id},bearer,signal);
    } catch(error) {
      if(awaitingClosure && error.status===409 && job.expires>now())return;
      throw error;
    }
    const expected={...execution,...(job.bape?{chrome_bape_price:true}:{chrome_rapido_coupon:true}),
      binding_id:owner.binding_id,resource_generation:owner.binding_generation,closure_state:'RECEIVED',lease_current:false};
    match(receipt,expected);
    valid(Object.keys(receipt).every(k=>Object.hasOwn(expected,k)||k==='status'||k==='error_code'));
    const failed=job.bape && receipt.status==='FAILED';
    const rejected=failed && receipt.error_code==='BAPE_EXPORT_REJECTED';
    valid(failed ? rejected ? Boolean(job.rejection)&&!job.noExport :
      !awaitingClosure && !job.rejection && receipt.error_code==='BAPE_NO_EXPORT' :
      receipt.status==='EXECUTION_COMPLETED' && receipt.error_code===null);
    signal.throwIfAborted();
    await persist(null);
    return rejected?'exportRejected':failed?'noExport':'completed';
  }
  valid(autoResource(resource.resource_id)&&job.expires>now());
  const token='p4s.'+b64(new Uint8Array(await digest('ops-core/p4-review/session\0'+job.verifier)));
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
  const p4=(path,body,extra)=>request('/api/p4/v1/'+path,body,token,signal,extra?{...headers,...extra}:headers);
  const path='rapido/tasks/'+a.task_id+'/';
  const original='tasks/'+a.task_id+'/';
  let renewal=0;
  async function checkpoint(){
    signal.throwIfAborted();
    valid(job.expires>now()&&await allowed());
    const check=await run(executionPath+'/lease-checks',{...lease,...task});
    match(check,{...execution,...lease,...owner,...(job.bape?{chrome_bape_price:true}:{chrome_rapido_coupon:true}),execution_target:'EMPLOYEE_AGENT'});
    if(now()>=renewal){
      await heartbeat();
      valid(Number.isSafeInteger(check.execution_revision)&&check.execution_revision>0);
      const renewed=await run(executionPath+'/lease-renewals',{...lease,expected_revision:check.execution_revision,idempotency_key:crypto.randomUUID()});
      match(renewed,{execution_id:a.execution_id,lease_id:a.lease_id,fencing_token:a.fencing_token,revision:check.execution_revision+1});
      valid(Date.parse(renewed.lease_expires_at)>now());
      renewal=now()+10000;
    }
  }
  // Before login interruptions were reported every job started with revision 1.
  // Each verified wait/resume pair adds two revisions to the same execution.
  const runningRevision=job.runningRevision??1;
  valid(Number.isSafeInteger(runningRevision) && runningRevision>0 && runningRevision%2===1);
  async function event(status,revision){
    signal.throwIfAborted();
    valid(Number.isSafeInteger(revision) && revision>0);
    const event_id=a.task_id+'-'+revision;
    const failed=job.bape&&status==='FAILED';
    const final=status==='EXECUTION_COMPLETED'||failed;
    const reply=await run(executionPath+'/events',{...a,message_type:'EXECUTION_REPORT',status,event_id,
      event_revision:revision,progress:final?100:1,result_ref:!failed&&(final||status==='VALIDATING')?a.task_id:null,error_code:failed?(job.rejection?'BAPE_EXPORT_REJECTED':'BAPE_NO_EXPORT'):null});
    match(reply,{event_id,dispatch_state:status,business_validation_required:false});
    valid(id(reply.receipt_id)&&Number.isSafeInteger(reply.execution_revision)&&reply.execution_revision>0);
    if(final)valid(reply.closure_state==='RECEIVED'&&reply.lease_current===false);
    else valid(reply.lease_current===true);
  }
  if(job.bape)return bapeTask({browser,job,owner,execution,lease,checkpoint,p4,event,stopProof,
    save,persist,now,signal,canonical,openMerchant});
  async function reportLoginWait(){
    // The closed page is already recorded. Replaying the identical event
    // after suspension reads its original receipt instead of issuing a new alert.
    const waitingRevision=(job.runningRevision??1)+1;
    await checkpoint();
    await event('WAITING_FOR_USER',waitingRevision);
    await save({waitingRevision});
  }
  if(job.phase==='reading')return save({phase:'uncertain'});
  if(job.phase==='uncertain')return;
  const target={...execution,tool:'rapido',operation:'coupon',shop_id:'sit-rapido-review',employee_id:binding.employee_id};
  if(job.phase==='start'||job.phase==='login'){
    const login=job.phase==='login';
    if(login && !job.waitingRevision)return reportLoginWait();
    await checkpoint();
    if(login){
      valid(job.waitingRevision===runningRevision+1);
      // Keep the lease while an independent activity is reading the browser.
      if(deferRead)return;
      if(!job.resuming){
        const verified=await merchantLists(browser,signal);
        if(!Array.isArray(job.oldLists))return save({oldLists:verified});
        if(!verified.some(doc=>!job.oldLists.includes(doc)))return;
        await checkpoint();
      }
    }else await event('RUNNING',runningRevision);
    const context=await p4(path+'collector-context');
    match(context,target);
    valid(hash(context.standard_sha256)&&Array.isArray(context.coupon_ids)&&context.coupon_ids.length>0);
    const revision=login?job.waitingRevision+1:runningRevision;
    if(login){
      valid(job.standard===context.standard_sha256 && canonical(job.coupons)===canonical(context.coupon_ids));
      if(!job.resuming)await save({resuming:true});
      await event('RUNNING',revision);
    }
    await save({phase:'reading',standard:context.standard_sha256,coupons:context.coupon_ids,
      runningRevision:revision,waitingRevision:null,resuming:false,oldLists:null});
    let captured;
    try {
      captured=await collect({browser,context,checkpoint,signal});
    }catch(error){
      if(error.code!=='RAPIDO_LOGIN'||error.closed!==true||signal.aborted)throw error;
      await save({phase:'login'});
      let oldLists;
      try { oldLists=await merchantLists(browser,signal); }
      catch { signal.throwIfAborted(); }
      if(oldLists)await save({oldLists});
      return reportLoginWait();
    }
    valid(captured.closed===true);
    match(captured.packet,{task_id:a.task_id,standard_sha256:job.standard,operation:'coupon',collection_complete:true});
    valid(coversFrozenCoupons(captured.packet,job.coupons));
    await checkpoint();
    await save({phase:'upload',closed:true,capture:hex(await digest(canonical(captured.packet)))});
    // Storage can yield long enough for the site grant or task to be revoked.
    valid(await allowed() && job.expires>now());
    signal.throwIfAborted();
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
    // A login can resume and reach the final receipt during this same poll.
    await event(['UPLOAD_PENDING','VALIDATING','EXECUTION_COMPLETED'][i-2],(job.runningRevision??1)+i-1);
    if(i<4)await save({index:i+1});
  }
  await persist(null);
  return 'completed';
}
