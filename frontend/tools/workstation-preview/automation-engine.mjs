import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';

const waiting = new Set(['SCHEDULED','AWAITING_APPROVAL']);
function fail(status, message) { throw Object.assign(new Error(message), {status}); }
function field(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 512) fail(422,'计划参数无效。');
  return value;
}

// The local preview owns one engine per store; persist claims before calling a module.
export function createAutomationEngine({storePath,authorize,execute,now=Date.now}) {
  let records;
  try { records = JSON.parse(readFileSync(storePath,'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; records=[]; }
  const clock=()=>new Date(now()).toISOString();
  function save(next) {
    const path=storePath+'.tmp';
    writeFileSync(path,JSON.stringify(next),{mode:0o600,flush:true});
    renameSync(path,storePath);
    records=next;
  }
  function update(row,changes) {
    const next={...row,...changes,updatedAt:clock()};
    save(records.map(item=>item.id===row.id?next:item));
    return structuredClone(next);
  }
  for (const row of records.filter(item=>item.status==='RUNNING')) {
    update(row,{status:'UNKNOWN',notice:'服务恢复后需核对原执行结果。'});
  }
  function owned(owner,id) {
    const row=records.find(item=>item.owner===owner && item.id===id);
    if(!row) fail(404,'找不到该计划。');
    return row;
  }
  function create(owner,input) {
    const {brand,application,action,inputRef,dueAt,batchId=null,requestId=null,runMode='scheduled',requiresApproval=false}=input;
    for(const value of [owner,brand,application,action,inputRef,dueAt]) field(value);
    if(!['now','scheduled'].includes(runMode)) fail(422,'执行方式无效。');
    if(batchId!==null) field(batchId);
    if(typeof requiresApproval!=='boolean' || !/(Z|[+-]\d\d:\d\d)$/.test(dueAt) || !Number.isFinite(Date.parse(dueAt))) fail(422,'请核对执行时间和确认要求。');
    if(requestId!==null) {
      field(requestId);
      const old=records.find(row=>row.owner===owner && row.requestId===requestId);
      if(old){
        if(old.brand!==brand || old.application!==application || old.action!==action || old.inputRef!==inputRef ||
           (old.runMode??'scheduled')!==runMode || old.batchId!==batchId || old.dueAt!==new Date(dueAt).toISOString() || old.requiresApproval!==requiresApproval)
          fail(409,'该提交编号已用于其他计划。');
        return structuredClone(old);
      }
    }
    const row={id:randomUUID(),owner,brand,application,action,inputRef,batchId,requestId,runMode,
      dueAt:new Date(dueAt).toISOString(),createdAt:clock(),updatedAt:clock(),
      status:requiresApproval?'AWAITING_APPROVAL':'SCHEDULED',requiresApproval,
      notice:requiresApproval?'请确认计划后执行。':null,result:null};
    save([...records,row]);return structuredClone(row);
  }
  function approve(owner,id) {
    const row=owned(owner,id);
    if(row.status!=='AWAITING_APPROVAL') fail(409,'此计划当前无需确认。');
    return update(row,{status:'SCHEDULED',approvedAt:clock(),notice:null});
  }
  function cancel(owner,id) {
    const row=owned(owner,id);
    if(!waiting.has(row.status)) fail(409,'此计划已开始处理。');
    return update(row,{status:'CANCELLED',notice:null});
  }
  async function dispatch() {
    for(const id of records.map(row=>row.id)) {
      const row=records.find(item=>item.id===id);
      if(row.status!=='SCHEDULED' || row.dueAt>clock()) continue;
      let allowed;
      try { allowed=await authorize(row.owner,structuredClone(row)); }
      catch { allowed=false; }
      if(records.find(item=>item.id===id)!==row) continue;
      if(allowed!==true) {update(row,{status:'BLOCKED',notice:'请核对当前品牌和应用授权。'});continue;}
      const startedAt=clock();
      const claim=update(row,{status:'RUNNING',startedAt});
      let outcome;
      try { outcome=await execute(row.owner,claim); } catch { outcome=null; }
      const status=['SUCCEEDED','FAILED'].includes(outcome?.status)?outcome.status:'UNKNOWN';
      const finishedAt=status==='UNKNOWN'?null:clock();
      update(claim,{status,finishedAt,result:outcome?.result??null,notice:{SUCCEEDED:'任务已完成。',FAILED:'任务执行失败，请查看结果。',UNKNOWN:'执行结果待核实，请检查原任务。'}[status]});
    }
  }
  let pending;
  function tick() {
    if(!pending) pending=dispatch().finally(()=>{pending=null;});
    return pending;
  }
  return {create,approve,cancel,tick,list:owner=>structuredClone(records.filter(row=>row.owner===owner).reverse().map(row=>{
    const span=start=>{
      const ms=Date.parse(row.finishedAt)-Date.parse(start);
      return Number.isSafeInteger(ms) && ms>=0 ? ms : null;
    };
    return {...row,timing:{executionMs:span(row.startedAt),deliveryMs:span(row.dueAt)}};
  }))};
}