// Candidate P3 session logic used by the extension task coordinator.
// The registered device transport and durable journal are supplied by the worker.
import {verifyFrozenPlan} from './clearance-plan.mjs';

const id = x => typeof x === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(x);
const hash = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const stamp = x => typeof x === 'string' ? Date.parse(x) : NaN;
const requireValue = ok => { if (!ok) throw Error('CLEARANCE_SESSION_INVALID'); };
const brands = {
  e4df136a99874a164cf5910e8f8921c9: ['unex2', 'ANF0S01'],
  ac21743329a6a4f80f7be4438c19c5ef: ['hco', 'HCO0S01']
};

// Journal must be durable before the associated request is sent. A journal
// already present on restart is never used to re-claim or replay Pioneer work.
export async function claimClearance({identity, executionId, expectedTaskId, expectedBrandId, claimKey, request, journal, now = Date.now, monotonic = () => performance.now()}) {
  requireValue(id(executionId) && id(expectedTaskId) && id(expectedBrandId) && id(claimKey) && id(identity?.employee_id) && id(identity?.resource_id) &&
    Number.isSafeInteger(identity.resource_generation) && identity.resource_generation > 0 &&
    typeof request === 'function' && typeof journal?.create === 'function');
  await journal.create({state:'CLAIM_PENDING', execution_id:executionId, claim_key:claimKey,
    task_id:expectedTaskId, brand_id:expectedBrandId, employee_id:identity.employee_id,
    device_id:identity.resource_id, device_generation:identity.resource_generation});
  const response = await request(executionId, 'claim', {idempotency_key:claimKey});
  const a = response?.assignment, task = response?.task, scope = task?.execution_scope;
  const t = now(), issued = stamp(a?.issued_at), deadline = stamp(a?.expires_at), expiry = stamp(response?.lease_expires_at);
  const brand = brands[task?.brand_id];
  requireValue(a && task && scope && brand && task.state === 'FROZEN' &&
    a.protocol_version === '1.1-draft.1' && a.message_type === 'EXECUTION_ASSIGNMENT' &&
    a.execution_target === 'EMPLOYEE_AGENT' && a.source_application === 'ops-p3-config' &&
    a.application_id === 'p3-anf-hco-clearance-config' && ['clearance','clearance-rollback'].includes(a.task_type) &&
    a.execution_id === executionId && a.task_id === expectedTaskId && a.task_id === task.task_id && a.payload_ref === task.task_id &&
    a.brand_id === expectedBrandId && a.brand_id === task.brand_id && task.employee_id === identity.employee_id &&
    scope.resource_id === identity.resource_id && scope.resource_generation === identity.resource_generation &&
    scope.shop_id === brand[1] && task.channel === brand[0] &&
    id(a.lease_id) && Number.isSafeInteger(a.fencing_token) && a.fencing_token > 0 &&
    id(response.resource_id) && response.resource_id !== identity.resource_id && response.resource_generation === 1 &&
    Number.isSafeInteger(response.execution_revision) && response.execution_revision >= 2 &&
    Number.isFinite(issued) && Number.isFinite(deadline) && issued <= t && t < deadline && issued < deadline &&
    Number.isFinite(expiry) && expiry > t && hash(task.preview_sha256));
  if (a.task_type === 'clearance-rollback') {
    requireValue(id(response.rollback_of?.execution_id) && id(response.rollback_of?.category_id) &&
      response.rollback_of.execution_id !== executionId);
  } else requireValue(response.rollback_of === undefined);
  const frozen=await verifyFrozenPlan(task);
  await journal.update({state:'CLAIMED', execution_id:executionId, task_id:task.task_id});
  return new ClearanceSession({request, executionId, assignment:a, resourceId:response.resource_id,
    revision:response.execution_revision, expiry, now, monotonic, journal, task:frozen, rollback:response.rollback_of});
}

class ClearanceSession {
  #request; #execution; #assignment; #resource; #revision; #expiry; #now; #mono; #monoExpiry; #lastWall; #journal;
  #eventRevision = 0; #failed = false; #pending = false; #reportUncertain = false; #closed = false; #task; #rollback;
  constructor({request, executionId, assignment, resourceId, revision, expiry, now, monotonic, journal, task, rollback}) {
    this.#request=request; this.#execution=executionId; this.#assignment=structuredClone(assignment);
    this.#resource=resourceId; this.#revision=revision; this.#expiry=expiry; this.#now=now; this.#mono=monotonic;
    this.#lastWall=now(); this.#monoExpiry=monotonic()+Math.max(0,expiry-this.#lastWall); this.#journal=journal;
    this.#task=task; this.#rollback=rollback;
  }
  frozenTask() { this.check(); return structuredClone({...this.#task,...(this.#rollback?{rollback_of:this.#rollback}:{})}); }
  stop() { this.#failed = true; }
  check() {
    const wall=this.#now();
    if (this.#pending) throw Error('CLEARANCE_LEASE_UNAVAILABLE');
    if (this.#failed || !Number.isFinite(wall) || wall < this.#lastWall || wall >= this.#expiry ||
        wall >= stamp(this.#assignment.expires_at) || this.#mono() >= this.#monoExpiry) {
      this.#failed=true;
      throw Error('CLEARANCE_LEASE_UNAVAILABLE');
    }
    this.#lastWall=wall;
  }
  remaining() {
    this.check();
    return Math.max(0,Math.min(this.#expiry-this.#now(),this.#monoExpiry-this.#mono(),
      stamp(this.#assignment.expires_at)-this.#now()));
  }
  async renew(key) {
    this.check();
    requireValue(id(key));
    const remaining=this.remaining();
    this.#pending = true;
    let timer;
    try {
      const a=this.#assignment, revision=this.#revision;
      const request=this.#request(this.#execution, 'renew', {resource_id:this.#resource, resource_generation:1,
        lease_id:a.lease_id, fencing_token:a.fencing_token, expected_revision:revision, idempotency_key:key});
      const receipt=await Promise.race([request,new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Error('CLEARANCE_LEASE_UNAVAILABLE')),Math.max(0,Math.floor(remaining)));
      })]);
      const expiry=stamp(receipt?.lease_expires_at), wall=this.#now(), mono=this.#mono();
      requireValue(receipt?.execution_id===this.#execution && receipt.lease_id===a.lease_id &&
        receipt.fencing_token===a.fencing_token && receipt.revision===revision+1 &&
        Number.isFinite(wall) && Number.isFinite(mono) && wall>=this.#lastWall &&
        wall<this.#expiry && mono<this.#monoExpiry && wall<stamp(a.expires_at) &&
        Number.isFinite(expiry) && expiry>wall && !this.#failed);
      this.#revision=receipt.revision; this.#expiry=expiry;
      this.#lastWall=wall; this.#monoExpiry=mono+Math.max(0,expiry-wall);
    } catch (error) { this.#failed=true; throw error; }
    finally { clearTimeout(timer); this.#pending=false; }
  }
  async report({eventId, status, resultRef=null, errorCode=null, result}) {
    this.check();
    requireValue(id(eventId) && ['RUNNING','UPLOAD_PENDING','VALIDATING','EXECUTION_COMPLETED','OUTCOME_UNKNOWN'].includes(status) &&
      (resultRef===null || id(resultRef)) && (errorCode===null || id(errorCode)) &&
      (status==='EXECUTION_COMPLETED' ? result && result.bridge_stopped===true && result.category_id===resultRef &&
        result.task_id===this.#assignment.task_id : result===undefined));
    this.#pending=true;
    const event={...this.#assignment,message_type:'EXECUTION_REPORT',event_id:eventId,event_revision:this.#eventRevision+1,
      status,progress:status==='EXECUTION_COMPLETED'?100:0,result_ref:resultRef,error_code:errorCode};
    try {
      if (result) await this.#journal.update({state:'FINAL_REPORT_PENDING',execution_id:this.#execution,
        task_id:event.task_id,event_id:eventId,result:structuredClone(result)});
      this.#reportUncertain=true;
      const response=await this.#request(this.#execution,'report',result?{event,clearance_result:result}:event);
      requireValue(response?.event_id===eventId && id(response.receipt_id) &&
        response.execution_revision===this.#revision+1 && !this.#failed &&
        (status==='OUTCOME_UNKNOWN' || response.business_validation_required===false));
      this.#revision=response.execution_revision; this.#eventRevision++; this.#reportUncertain=false;
      if (result) { this.#closed=true; await this.#journal.update({state:'RECEIPT',execution_id:this.#execution,task_id:event.task_id,
        event_id:eventId,receipt_id:response.receipt_id}); this.#failed=true; }
      return response.receipt_id;
    } catch(error) { this.#failed=true; throw error; }
    finally { this.#pending=false; }
  }
  // Only a known prior event cursor may be advanced. A lost report could
  // already have completed the task, so never follow it with UNKNOWN.
  async markUnknown(eventId) {
    if (this.#pending || this.#closed || this.#reportUncertain || this.#eventRevision<1 || !id(eventId)) return false;
    this.#failed=true;this.#pending=true;
    const event={...this.#assignment,message_type:'EXECUTION_REPORT',event_id:eventId,event_revision:this.#eventRevision+1,
      status:'OUTCOME_UNKNOWN',progress:0,result_ref:null,error_code:'CLEARANCE_READBACK_REQUIRED'};
    try {
      await this.#journal.update({state:'UNKNOWN_REPORT_PENDING',execution_id:this.#execution,task_id:event.task_id,event_id:eventId});
      this.#reportUncertain=true;
      const receipt=await this.#request(this.#execution,'report',event);
      requireValue(receipt?.event_id===eventId && id(receipt.receipt_id) && receipt.execution_revision===this.#revision+1);
      this.#revision=receipt.execution_revision;this.#eventRevision++;
      await this.#journal.update({state:'UNKNOWN_RECEIPT',execution_id:this.#execution,task_id:event.task_id,
        event_id:eventId,receipt_id:receipt.receipt_id});
      return true;
    } catch {return false;}
    finally {this.#pending=false;}
  }
}

// Completion recovery is read-only and only for the exact saved event/result.
export async function recoverClearance({executionId, taskId, eventId, result, request}) {
  requireValue([executionId, taskId, eventId, result?.category_id].every(id) &&
    result?.task_id===taskId && result.bridge_stopped===true);
  const read=await request(executionId, 'read', {event_id:eventId});
  const receipt=read?.receipt;
  const equal=(a,b) => {
    if (a===b) return true;
    if (!a || !b || typeof a!=='object' || typeof b!=='object' || Array.isArray(a)!==Array.isArray(b)) return false;
    const keys=Object.keys(a).sort(), other=Object.keys(b).sort();
    return keys.length===other.length && keys.every((k,i)=>k===other[i] && equal(a[k],b[k]));
  };
  requireValue(read?.execution_id===executionId && read.task_id===taskId && read.dispatch_state==='EXECUTION_COMPLETED' &&
    read.result_ref===result.category_id && receipt?.event_id===eventId && id(receipt.receipt_id) &&
    receipt.business_validation_required===false && equal(receipt.clearance_result,result));
  return receipt.receipt_id;
}
