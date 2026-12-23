// Local Core fixture only. Device credentials are consumed from stdin and are
// never printed or written to the extension package.
import {claimClearance, recoverClearance} from '../extension/clearance-session.mjs';
import {executeClearance} from '../extension/clearance-runner.mjs';

let input='';
for await (const part of process.stdin) input+=part;
const settings=JSON.parse(input), origin=new URL(settings.origin);
if (origin.protocol!=='http:' || origin.hostname!=='127.0.0.1' || !origin.port ||
    origin.username || origin.password || origin.pathname!=='/' || origin.search || origin.hash) throw Error('local fixture only');
const path=origin.origin+'/api/core/v1/automation/resources/'+settings.resource_id+'/clearance-session';
const events=[];let manualOpen=false,manualRenewals=0;
async function request(execution,action,body) {
  const response=await fetch(path,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json',
    Authorization:'Bearer '+settings.device_bearer},body:JSON.stringify({execution_id:execution,action,body})});
  if (!response.ok) throw Error('Core rejected '+action+' ('+response.status+')');
  const data=await response.json();events.push(action);
  if(action==='renew' && manualOpen)manualRenewals++;
  if(action==='report' && body.event?.status==='EXECUTION_COMPLETED') throw Error('fixture drops final response');
  return data;
}
const journal=[];
const session=await claimClearance({identity:{employee_id:'user',resource_id:settings.resource_id,resource_generation:1},
  executionId:settings.execution_id,expectedTaskId:settings.task_id,expectedBrandId:settings.brand_id,claimKey:'node-claim',request,
  journal:{async create(row){if(journal.length)throw Error('existing journal');journal.push(row);},
    async update(row){journal.push(row);}}});
await session.renew('node-renew');
await session.report({eventId:'node-running',status:'RUNNING'});
if (settings.failure && !['revoke-after-create','manual-wait','operation-error'].includes(settings.failure)) {
  const control=await fetch(origin.origin+'/__fixture/'+settings.failure,{method:'POST'});
  if (!control.ok) throw Error('fixture control failed');
  let rejected=false;
  try { await session.renew('node-renew-after-change'); } catch { rejected=true; }
  if (!rejected) throw Error('renewal survived revoked scope or expired lease');
  let stopped=false;
  try { session.check(); } catch { stopped=true; }
  if (!stopped) throw Error('session did not stop');
  console.log(JSON.stringify({events,stopped}));
} else {
const plan=session.frozenTask(), writes=[], operationJournal=[];
let category=null,members=[];
const operations={
  async observeShop(){return {shop_id:plan.execution_scope.shop_id,tab_id:1,document_id:'fixture-document'};},
  async category(){return category;},
  async pendingCategories(){return category?.platform==='待同步'?[{id:category.id,channel:plan.channel}]:[];},
  async createCategory(){writes.push('create');category={id:'owned-category',name:plan.target_category,channel:plan.channel,
    path:'首页专属 > 清仓活动 > '+plan.target_category,platform:'待同步'};
    if(settings.failure==='revoke-after-create'){
      const response=await fetch(origin.origin+'/__fixture/revoke',{method:'POST'});
      if(!response.ok)throw Error('fixture control failed');
    }
    return category;},
  async syncCategory(){writes.push('sync');category.platform='已同步';},
  async members(){return {count:members.length,codes:[...members]};},
  async bindBatch(_category,batch){writes.push('bind');if(settings.failure==='operation-error')throw Error('fixture mutation unknown');members.push(...batch);},
  async manualSync(category_id,codes,batch){
    writes.push('manual');manualOpen=true;
    if(settings.failure==='manual-wait')await new Promise(resolve=>setTimeout(resolve,2200));
    manualOpen=false;return {confirmed:true,category_id,codes,batch};
  }
};
let serial=0;
let actual;
try {
  actual=await executeClearance({session,operations,newId:()=>`node-check-${++serial}`,
    journal:{async start(row){if(operationJournal.length)throw Error('already running');operationJournal.push(row);},
      async write(row){operationJournal.push(row);}}});
} catch (error) {
  if(!['revoke-after-create','operation-error'].includes(settings.failure) || operationJournal.at(-1)?.state!=='OUTCOME_UNKNOWN')throw error;
}
if(settings.failure==='operation-error') {
  if(actual || !await session.markUnknown('node-unknown'))throw Error('Core did not accept unknown event');
  console.log(JSON.stringify({events,writes,stopped:true,finalState:operationJournal.at(-1).state}));
} else if(settings.failure==='revoke-after-create') {
  if(actual)throw Error('revoked execution returned success');
  console.log(JSON.stringify({events,writes,stopped:true,finalState:operationJournal.at(-1).state}));
} else {
await session.report({eventId:'node-upload',status:'UPLOAD_PENDING',resultRef:'owned-category'});
await session.report({eventId:'node-validating',status:'VALIDATING',resultRef:'owned-category'});
const result={...actual,batch_count:1,
  preview_sha256:settings.preview_sha256,members_sha256:settings.members_sha256,
  bridge_stopped:true};
let dropped=false;
try {await session.report({eventId:'node-final',status:'EXECUTION_COMPLETED',resultRef:'owned-category',result});}
catch {dropped=true;}
if (!dropped || journal.at(-1)?.state!=='FINAL_REPORT_PENDING') throw Error('final response was not retained as uncertain');
const receipt=await recoverClearance({executionId:settings.execution_id,taskId:settings.task_id,eventId:'node-final',result,request});
console.log(JSON.stringify({events,receipt,writes,manualRenewals,finalState:journal.at(-1).state}));
}
}
