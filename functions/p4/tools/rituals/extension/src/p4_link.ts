type P4Context={task_id:string;tool:string;standard_sha256:string;archive_enabled?:boolean};
type BatchReceipt={run_id:string;p4_standard_sha256:string;p4_archive_manifest_sha256?:string;p4_archive_error?:string;
  result:{status:string;rows:Array<{channels:Record<string,{complete:boolean}>}>}};
function rpc(message:Record<string,unknown>):Promise<any>{return new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(new Error('P4 本机连接超时，任务仍待协调，请勿自动重试')),15000);
  try{chrome.runtime.sendNativeMessage('com.ops.p4.agent',message,reply=>{
    clearTimeout(timer);
    if(chrome.runtime.lastError||!reply?.ok)reject(new Error('P4 本机连接未确认，原核验结果仍保存在本机'));
    else resolve(reply.result);
  });}catch(error){clearTimeout(timer);reject(error);}
});}
export function p4PageUrl(...urls:(string|undefined)[]):string|null{
  let selected:string|null=null,taskId:string|null=null;
  for(const url of urls){
    if(!url)continue;
    const parsed=new URL(url),values=parsed.searchParams.getAll('p4_task');
    if(!values.length)continue;
    if(values.length!==1||!values[0]||(taskId!==null&&taskId!==values[0]))throw new Error('P4 任务标识不一致');
    taskId=values[0];selected=url;
  }
  return selected;
}
export async function confirmP4Capture(...urls:(string|undefined)[]):Promise<P4Context|null>{
  const pageUrl=p4PageUrl(...urls);if(!pageUrl)return null;
  const tid=new URL(pageUrl).searchParams.get('p4_task')!;
  return confirmP4Task(tid);
}
export async function confirmP4Task(tid:string):Promise<P4Context>{
  const task=await rpc({op:'context',task_id:tid}) as P4Context;
  if(task.task_id!==tid||task.tool!=='rituals')throw new Error('P4 任务与当前工具不一致');
  return task;
}
export async function registerP4Archive(task:P4Context,standardId:unknown){
  await rpc({op:'archive_inputs',task_id:task.task_id,local_ref:standardId});
}
export async function p4BindingReleased(tid:string):Promise<boolean>{
  const status=await rpc({op:'binding_status',task_id:tid});
  return status.task_id===tid&&status.released===true;
}
export async function publishP4Batch(pageUrl:string,raw:unknown){
  const tid=new URL(pageUrl).searchParams.get('p4_task');if(!tid)return null;
  return publishP4Task(tid,raw);
}
export async function publishP4Task(tid:string,raw:unknown){
  const task=await rpc({op:'context',task_id:tid}) as P4Context;
  const receipt=raw as BatchReceipt;
  if(task.task_id!==tid||task.tool!=='rituals'||!receipt.run_id||receipt.p4_standard_sha256!==task.standard_sha256)throw new Error('P4 任务与本机确认标准不一致');
  const complete=receipt.result.rows.length>0&&receipt.result.rows.every(row=>
    Object.keys(row.channels).length>0&&Object.entries(row.channels).every(([channel,value])=>
      ['mini_program','wechat_shop'].includes(channel)&&value.complete===true));
  const outcome=complete&&['PASS','FAIL'].includes(receipt.result.status)?receipt.result.status:'UNKNOWN';
  const details={local_run_id:receipt.run_id,...(receipt.p4_archive_manifest_sha256?
    {local_artifact_sha256:receipt.p4_archive_manifest_sha256}:{}),...(receipt.p4_archive_error?
    {archive_error:receipt.p4_archive_error}:{})};
  const saved=await rpc({op:'result',task_id:tid,result:{task_id:task.task_id,tool:task.tool,
    standard_sha256:task.standard_sha256,complete,outcome,details}});
  if(saved.persisted!==true)throw new Error('P4 未返回落盘回执');
  return saved;
}
