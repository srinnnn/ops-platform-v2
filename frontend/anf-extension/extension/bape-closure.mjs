import { bapeScope } from './bape-task.mjs';

const desk='https://rscsiyu-sit.baozun.com';
const uuid=value=>typeof value==='string' && /^[a-f0-9]{32}$/.test(value);
const fields=['kind','operation','employee_id','task_id','execution_id','challenge'];
const releaseOps=['inspect','confirm','received'];
const archiveOps=['archiveInspect','archiveConfirm','archiveSnapshotInspect','archiveSnapshotConfirm','archiveRun','archiveReceived'];

export function closureRequest(message,sender,extensionId) {
  if (sender.id!==extensionId || sender.frameId!==0 || sender.origin!==desk ||
      !Number.isInteger(sender.tab?.id) || sender.tab.id<0 || sender.tab.pendingUrl || sender.tab.discarded ||
      sender.tab.url!==sender.url || !sender.url?.startsWith(desk+'/') ||
      (sender.documentLifecycle && sender.documentLifecycle!=='active')) return false;
  const page=new URL(sender.url);
  const brands=page.searchParams.getAll('brand_id');
  return page.pathname==='/workspace/workbench-p4' && brands.length===1 && brands[0]===bapeScope.brand_id &&
    message?.kind==='bape-closure' && Object.keys(message).length===fields.length &&
    fields.every(field=>Object.hasOwn(message,field)) &&
    (releaseOps.includes(message.operation) || archiveOps.includes(message.operation) &&
      sender.url===desk+'/workspace/workbench-p4?brand_id='+bapeScope.brand_id) &&
    typeof message.employee_id==='string' && /^[A-Za-z0-9_-]{1,128}$/.test(message.employee_id) &&
    uuid(message.task_id) && uuid(message.execution_id) &&
    typeof message.challenge==='string' && /^[a-f0-9]{64}$/.test(message.challenge);
}

// 0.2.8 saved the assignment in the BAPE lane or, before the first split,
// in the combined lane. Never replace a second outstanding job or poll.
export function closureJob(record,request,bindingId,now) {
  const {binding,job,bapeJob}=record;
  if (!releaseOps.includes(request.operation) || record.version!=='0.2.8' ||
      !['active','denied','paused','pauseUnconfirmed'].includes(record.mode) ||
      !bindingId || binding.origin!==desk || binding.employee_id!==request.employee_id ||
      !uuid(binding.resource_id) || !Number.isSafeInteger(binding.resource_generation) || binding.resource_generation<1 ||
      (job && bapeJob)) return;
  const original=bapeJob ?? job;
  const assignment=original?.assignment;
  if (original?.bape!==true || original.employee_id!==request.employee_id ||
      original.binding_id!==bindingId || original.binding_generation!==binding.resource_generation ||
      original.task_id!==request.task_id || original.execution_id!==request.execution_id ||
      typeof original.verifier!=='string' || !/^[A-Za-z0-9_-]{43}$/.test(original.verifier) ||
      typeof original.resource_id!=='string' || !/^autostart-[a-f0-9]{32}$/.test(original.resource_id) ||
      !Number.isSafeInteger(original.expires) || original.expires<=0 || original.expires>now ||
      assignment?.message_type!=='EXECUTION_ASSIGNMENT' || assignment.source_application!=='ops-p4-review' ||
      assignment.task_id!==original.task_id || assignment.execution_id!==original.execution_id ||
      assignment.brand_id!==bapeScope.brand_id || assignment.application_id!==bapeScope.application_id) return;
  const phase=original.phase==='login'?original.resume:original.phase;
  if (!['start','catalog','noExport'].includes(phase) || original.intent || original.bound ||
      original.candidate || original.file || original.capture || original.proof || original.closed || original.rejection) return;
  return original;
}

const utf8=value=>new TextEncoder().encode(value);
const sha256=async value=>new Uint8Array(await crypto.subtle.digest('SHA-256',utf8(value)));
const hex=bytes=>Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');

// Restrict the upgrade hold to the same task/execution pair as Core.
export async function originalOrder(job) {
  return job?.bape===true && uuid(job.task_id) && uuid(job.execution_id) &&
    hex(await sha256(job.task_id+'/'+job.execution_id))==='c66de7ea02ca183e2bbb1ac9508d38be87c3edd6020fe901525c486a93fd7468';
}

// Only the isolated desk receives this domain-specific response. The worker
// never refreshes the expired registration or presents it as authorization.
async function deviceProof(binding,job,purpose,challenge,codeChallenge) {
  const key=await crypto.subtle.importKey('raw',utf8(hex(await sha256(binding.device_bearer))),
    {name:'HMAC',hash:'SHA-256'},false,['sign']);
  const task=btoa(String.fromCharCode(...await sha256(job.verifier)))
    .replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
  const content=[purpose,challenge,task];
  if (codeChallenge!==undefined) {
    if (codeChallenge===task) throw Error('BAPE_UNCONFIRMED');
    content.push(codeChallenge);
  }
  return hex(new Uint8Array(await crypto.subtle.sign('HMAC',key,utf8(content.join('\n')))));
}

export function closureProof(binding,job,challenge) {
  return deviceProof(binding,job,'ops-core/bape-close/v1',challenge);
}

export async function archiveProof(binding,job,challenge,code_challenge) {
  if (typeof binding?.device_bearer!=='string'||!binding.device_bearer||
      typeof job?.verifier!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(job.verifier)||
      typeof challenge!=='string'||!/^[a-f0-9]{64}$/.test(challenge)||
      typeof code_challenge!=='string'||!/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(code_challenge))
    throw Error('BAPE_UNCONFIRMED');
  return deviceProof(binding,job,'ops-core/bape-archive/v1',challenge,code_challenge);
}
