import {ApiError,coreRequest} from './core';
import {isPlainTemplate,type TemplateScope,type WorkflowTemplate} from '../workspace/workflowTemplate';

export type WorkflowTemplateBody={brand_id:string;application_id:string;name:string;description:string;scope:TemplateScope};
type Submission={version:1;actor:string;key:string;body:WorkflowTemplateBody;attempted:boolean};
const id=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(v);
const failure=()=>new Error('无法核实原模板保存记录，请保留原操作，不要重复保存。');
const storageKey=(actor:string)=>{if(!id(actor))throw failure();return 'ops-workflow-template:create:'+actor;};
function validBody(body:WorkflowTemplateBody){
  return body&&Object.keys(body).sort().join(',')==='application_id,brand_id,description,name,scope'&&id(body.brand_id)&&id(body.application_id)&&
    typeof body.name==='string'&&body.name.trim()===body.name&&body.name.length>0&&[...body.name].length<=60&&typeof body.description==='string'&&[...body.description].length<=500&&
    !/[\u0000]/.test(body.name+body.description)&&['personal','company'].includes(body.scope);
}
function sameBody(left:WorkflowTemplateBody,right:WorkflowTemplateBody) {
  return left.brand_id===right.brand_id && left.application_id===right.application_id && left.name===right.name &&
    left.description===right.description && left.scope===right.scope;
}
export function pendingWorkflowTemplate(actor:string):Submission|null {
  try{
    const raw=localStorage.getItem(storageKey(actor));if(raw===null)return null;
    const row=JSON.parse(raw) as Submission;
    if(!row||Object.keys(row).sort().join(',')!=='actor,attempted,body,key,version'||row.version!==1||row.actor!==actor||!id(row.key)||typeof row.attempted!=='boolean'||!validBody(row.body))throw failure();
    return row;
  }catch{throw failure();}
}
function persist(row:Submission,previous:Submission|null){
  if(JSON.stringify(pendingWorkflowTemplate(row.actor))!==JSON.stringify(previous))throw failure();
  const key=storageKey(row.actor),encoded=JSON.stringify(row);localStorage.setItem(key,encoded);
  if(localStorage.getItem(key)!==encoded)throw failure();
}
function complete(row:Submission,template:WorkflowTemplate|undefined,state:'SAVED'|'NOT_APPLIED'){
  const key=storageKey(row.actor),encoded=JSON.stringify({submission:row,template_id:template?.template_id??null,state});
  const history=key+':'+state.toLowerCase()+':'+row.key;
  const previous=localStorage.getItem(history);if(previous!==null&&previous!==encoded)throw failure();
  localStorage.setItem(history,encoded);if(localStorage.getItem(history)!==encoded||JSON.stringify(pendingWorkflowTemplate(row.actor))!==JSON.stringify(row))throw failure();
  localStorage.removeItem(key);if(localStorage.getItem(key)!==null)throw failure();
}
export async function submitWorkflowTemplate(actor:string,body:WorkflowTemplateBody,signal:AbortSignal):Promise<WorkflowTemplate>{
  if(!validBody(body)||!navigator.locks)throw failure();
  return navigator.locks.request(storageKey(actor),{mode:'exclusive',ifAvailable:true},async lock=>{
    if(!lock)throw new Error('原模板正在另一个页面保存，请回原页面核对。');
    signal.throwIfAborted();
    if(!validBody(body))throw failure();
    let row=pendingWorkflowTemplate(actor);
    if(row&&!sameBody(row.body,body))throw new Error('还有一项模板保存结果待核实，请先核对原操作。');
    if(!row){row={version:1,actor,key:crypto.randomUUID(),body:structuredClone(body),attempted:false};persist(row,null);}
    if(!row.attempted){
      const next={...row,attempted:true};persist(next,row);row=next;
      try{await coreRequest('/me/workflow-templates',{method:'POST',body:row.body,idempotencyKey:row.key,signal});}
      catch(error){
        // This is the original workflow idempotency contract, not a 0006 ACK.
        if(error instanceof ApiError&&error.outcome==='NOT_APPLIED')complete(row,undefined,'NOT_APPLIED');
        throw error;
      }
    }
    const result=await coreRequest<{status:string;template:WorkflowTemplate|null}>('/me/workflow-template-submissions/'+encodeURIComponent(row.key),{signal});
    if(result.status==='NOT_FOUND'&&result.template===null)throw new ApiError(0,'NETWORK_UNAVAILABLE','','UNKNOWN');
    const template=result.template;
    if(result.status!=='FOUND'||!template||!id(template.template_id)||template.brand_id!==body.brand_id||template.application_id!==body.application_id||
      template.name!==body.name||template.description!==body.description||template.scope!==body.scope||typeof template.archived!=='boolean'||
      typeof template.can_use!=='boolean'||!Number.isSafeInteger(template.revision)||template.revision<1||
      template.preset!==undefined)throw failure();
    signal.throwIfAborted();complete(row,template,'SAVED');return template;
  });
}

type ArchiveSubmission={version:1;actor:string;key:string;template_id:string;brand_id:string;application_id:string;expected_revision:number;attempted:boolean};
const archiveKey=(actor:string)=>storageKey(actor).replace(':create:',':archive:');
export function pendingTemplateArchive(actor:string):ArchiveSubmission|null {
  try{
    const raw=localStorage.getItem(archiveKey(actor));if(raw===null)return null;
    const value=JSON.parse(raw) as ArchiveSubmission;
    if(!value||Object.keys(value).sort().join(',')!=='actor,application_id,attempted,brand_id,expected_revision,key,template_id,version'||value.version!==1||value.actor!==actor||
      ![value.key,value.template_id,value.brand_id,value.application_id].every(id)||!Number.isSafeInteger(value.expected_revision)||value.expected_revision<1||typeof value.attempted!=='boolean')throw failure();
    return value;
  }catch{throw failure();}
}
function storeArchive(value:ArchiveSubmission,previous:ArchiveSubmission|null){
  if(JSON.stringify(pendingTemplateArchive(value.actor))!==JSON.stringify(previous))throw failure();
  const key=archiveKey(value.actor),encoded=JSON.stringify(value);localStorage.setItem(key,encoded);if(localStorage.getItem(key)!==encoded)throw failure();
}
function finishArchive(value:ArchiveSubmission,state:'ARCHIVED'|'NOT_APPLIED'){
  const key=archiveKey(value.actor),history=key+':'+state.toLowerCase()+':'+value.key,encoded=JSON.stringify({submission:value,state});
  if(localStorage.getItem(history)!==null&&localStorage.getItem(history)!==encoded)throw failure();
  localStorage.setItem(history,encoded);if(localStorage.getItem(history)!==encoded||JSON.stringify(pendingTemplateArchive(value.actor))!==JSON.stringify(value))throw failure();
  localStorage.removeItem(key);if(localStorage.getItem(key)!==null)throw failure();
}
export async function archiveWorkflowTemplate(actor:string,template:WorkflowTemplate|undefined,signal:AbortSignal):Promise<void>{
  if(!navigator.locks)throw failure();
  return navigator.locks.request(archiveKey(actor),{mode:'exclusive',ifAvailable:true},async lock=>{
    if(!lock)throw new Error('原模板正在另一个页面归档，请回原页面核对。');
    signal.throwIfAborted();
    if(template && !isPlainTemplate(template))throw failure();
    let row=pendingTemplateArchive(actor);
    if(row&&template&&(template.template_id!==row.template_id||template.brand_id!==row.brand_id||template.application_id!==row.application_id||template.revision!==row.expected_revision))throw failure();
    // A pending archive stores the version but not the template settings. Check them again before a first write.
    if(row && !row.attempted){
      const original=await coreRequest<WorkflowTemplate>('/me/workflow-templates/'+encodeURIComponent(row.template_id),{signal});
      if(!isPlainTemplate(original) || original.template_id!==row.template_id || original.brand_id!==row.brand_id ||
        original.application_id!==row.application_id || original.revision!==row.expected_revision)throw failure();
      signal.throwIfAborted();
    }
    if(!row){
      if(!template||![template.template_id,template.brand_id,template.application_id].every(id)||template.archived!==false||!Number.isSafeInteger(template.revision)||template.revision<1)throw failure();
      row={version:1,actor,key:crypto.randomUUID(),template_id:template.template_id,brand_id:template.brand_id,application_id:template.application_id,expected_revision:template.revision,attempted:false};storeArchive(row,null);
    }
    if(!row.attempted){
      const next={...row,attempted:true};storeArchive(next,row);row=next;
      try{await coreRequest('/me/workflow-templates/'+encodeURIComponent(row.template_id)+'/archives',{method:'POST',body:{expected_revision:row.expected_revision},idempotencyKey:row.key,signal});}
      catch(error){if(error instanceof ApiError&&error.outcome==='NOT_APPLIED')finishArchive(row,'NOT_APPLIED');throw error;}
    }
    const current=await coreRequest<WorkflowTemplate>('/me/workflow-templates/'+encodeURIComponent(row.template_id),{signal});
    if(current.preset!==undefined||current.template_id!==row.template_id||current.brand_id!==row.brand_id||current.application_id!==row.application_id||typeof current.archived!=='boolean'||!Number.isSafeInteger(current.revision)||current.revision<row.expected_revision)throw failure();
    if(!current.archived||current.revision===row.expected_revision)throw new ApiError(0,'NETWORK_UNAVAILABLE','','UNKNOWN');
    signal.throwIfAborted();finishArchive(row,'ARCHIVED');
  });
}
