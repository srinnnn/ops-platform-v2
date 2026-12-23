// Local Core HTTP fixture; the category and all mutations are synthetic.
import {claimClearance,recoverClearance} from '../extension/clearance-session.mjs';
import {rollbackClearance} from '../extension/clearance-runner.mjs';
let input='';for await(const part of process.stdin)input+=part;
const s=JSON.parse(input),origin=new URL(s.origin);
if(origin.protocol!=='http:' || origin.hostname!=='127.0.0.1' || !origin.port || origin.pathname!=='/' ||
   origin.username || origin.password || origin.search || origin.hash)throw Error('local fixture only');
const endpoint=origin.origin+'/api/core/v1/automation/resources/'+s.resource_id+'/clearance-session';
const calls=[],journal=[],writes=[];
async function request(execution_id,action,body){
  const reply=await fetch(endpoint,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json',
    Authorization:'Bearer '+s.device_bearer},body:JSON.stringify({execution_id,action,body})});
  if(!reply.ok)throw Error('Core '+action+' rejected '+reply.status);
  calls.push(action);const value=await reply.json();
  if(action==='report' && body?.event?.event_id==='rollback-final')throw Error('fixture drops committed final response');
  return value;
}
const session=await claimClearance({identity:{employee_id:'user',resource_id:s.resource_id,resource_generation:1},
  executionId:s.execution_id,expectedTaskId:s.task_id,expectedBrandId:s.brand_id,claimKey:'rollback-claim',request,
  journal:{async create(row){journal.push(row);},async update(row){journal.push(row);}}});
const plan=session.frozenTask(), original={...plan};delete original.rollback_of;
const runRows=[{state:'RUNNING',task_id:s.task_id,plan:original},
  {state:'CATEGORY_CREATED',task_id:s.task_id,category_id:'owned-category'},
  {state:'RESULT_SAVED',result:{task_id:s.task_id,category_id:'owned-category',member_count:1,sync:'人工确认，非程序验证'}}];
const sessionRows=[{state:'CLAIM_PENDING',execution_id:s.original_execution_id,task_id:s.task_id,brand_id:s.brand_id},
  {state:'RECEIPT',execution_id:s.original_execution_id,task_id:s.task_id,event_id:'node-final',receipt_id:s.original_receipt}];
let category={id:'owned-category',name:plan.target_category,channel:plan.channel,
  path:'首页专属 > 清仓活动 > '+plan.target_category,platform:'已同步'},members=['KIC_1-1-1-1'],sequence=0;
const operations={async observeShop(){return {shop_id:plan.execution_scope.shop_id,tab_id:1,document_id:'fixture-document'};},
  async category(){return category;},async pendingCategories(){return [];},
  async members(){return {count:members.length,codes:[...members]};},
  async unbindBatch(_id,batch){writes.push('unbind');members=members.filter(code=>!batch.includes(code));},
  async deleteCategory(){writes.push('delete');category=null;},async syncVoid(){throw Error('unexpected void');}};
await session.report({eventId:'rollback-running',status:'RUNNING'});
const result=await rollbackClearance({session,operations,runRows,sessionRows,newId:()=>`rollback-renew-${++sequence}`,
  journal:{async start(row){journal.push(row);},async write(row){journal.push(row);}}});
await session.report({eventId:'rollback-upload',status:'UPLOAD_PENDING',resultRef:result.category_id});
await session.report({eventId:'rollback-validating',status:'VALIDATING',resultRef:result.category_id});
const proof={...result,preview_sha256:plan.preview_sha256,members_sha256:plan.members_sha256,
  batch_count:plan.batches.length,bridge_stopped:true};
let lost=false;
try {await session.report({eventId:'rollback-final',status:'EXECUTION_COMPLETED',resultRef:result.category_id,result:proof});}
catch {lost=true;}
if(!lost || journal.at(-1)?.state!=='FINAL_REPORT_PENDING')throw Error('missing pending original event');
const readback=await recoverClearance({executionId:s.execution_id,taskId:s.task_id,eventId:'rollback-final',result:proof,request});
console.log(JSON.stringify({writes,calls,category:result.category_id,sync:result.sync,readback}));
