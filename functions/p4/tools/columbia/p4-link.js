// Optional integration used only when launched with ?p4_task=<registered task>.
// Existing local snapshots remain the evidence source; only a summary is copied.
const host='com.ops.p4.agent';
const taskKey='p4.bound.task';
function rememberTask(){
  const url=new URL(location.href),explicit=url.searchParams.has('p4_task')?url.searchParams.get('p4_task'):null;
  if(explicit!==null&&!/^[A-Za-z0-9_-]{1,160}$/.test(explicit))throw new Error('P4 任务标识无效');
  if(typeof sessionStorage==='undefined'){
    if(explicit!==null)throw new Error('P4 标签页绑定不可用');
    return null;
  }
  const saved=sessionStorage.getItem(taskKey);
  if(saved&&!/^[A-Za-z0-9_-]{1,160}$/.test(saved))throw new Error('P4 标签页绑定无效');
  if(saved&&explicit!==null&&saved!==explicit)throw new Error('P4 标签页已绑定其他任务');
  if(explicit!==null)sessionStorage.setItem(taskKey,explicit);
  return saved||explicit;
}
const pageTask=rememberTask();
const pendingPrefix='p4.pending.task.';
async function registerPending(tid){
  if(!tid)return;
  if(!chrome.storage?.local)throw new Error('P4 任务恢复记录不可用');
  await chrome.storage.local.set({[pendingPrefix+tid]:true});
}
// Record platform use before the first user action; survive a full browser restart.
const registration=registerPending(pageTask);
void registration.catch(()=>{});
async function boundTask(){
  await registration;
  const tid=rememberTask()||pageTask;
  if(tid){await registerPending(tid);return tid;}
  if(chrome.storage?.local){
    const records=await chrome.storage.local.get(null);
    for(const key of Object.keys(records).filter(key=>key.startsWith(pendingPrefix))){
      const pending=key.slice(pendingPrefix.length);
      const status=await rpc({op:'binding_status',task_id:pending});
      if(status.task_id!==pending||status.released!==true)
        throw new Error('存在未协调的 P4 任务，请从原任务入口恢复，不能按独立流程执行');
      await chrome.storage.local.remove(key);
    }
  }
  return null;
}
function rpc(message){return new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(new Error('P4 本机连接超时，任务仍待协调，请勿自动重试')),15000);
  try{chrome.runtime.sendNativeMessage(host,message,reply=>{
    clearTimeout(timer);
    if(chrome.runtime.lastError||!reply?.ok)reject(new Error('P4 本机连接未确认：'+(reply?.error||'通信中断')));
    else resolve(reply.result);
  });}catch(error){clearTimeout(timer);reject(error);}
});}
async function sourceHash(tool,manifest,directory){
  const role=tool==='columbia'?'brand':'price';
  const input=manifest.inputs.find(x=>x.role===role);
  if(!input)throw new Error('本次 P4 任务未找到已保存的标准文件');
  const file=await(await directory.getFileHandle(input.snapshot)).getFile();
  const actual=[...new Uint8Array(await crypto.subtle.digest('SHA-256',await file.arrayBuffer()))].map(x=>x.toString(16).padStart(2,'0')).join('');
  if(actual!==input.sha256)throw new Error('本机标准快照发生变化');
  return actual;
}
export async function bindP4(tool,manifest,directory){
  const tid=await boundTask();if(!tid)return null;
  const task=await rpc({op:'context',task_id:tid});
  if(task.task_id!==tid||task.tool!==tool||await sourceHash(tool,manifest,directory)!==task.standard_sha256)throw new Error('P4 任务与实际标准文件不一致');
  return task;
}
export async function confirmP4Bound(tool,manifest,directory){
  const bound=manifest.p4_binding;if(!bound)return;
  const current=await rpc({op:'context',task_id:bound.task_id});
  if(current.task_id!==bound.task_id||current.tool!==tool||current.standard_sha256!==bound.standard_sha256||
     await sourceHash(tool,manifest,directory)!==bound.standard_sha256)throw new Error('P4 任务或标准已变化，停止执行');
}
export async function prepareP4Archive(manifest){
  const task=manifest.p4_binding;
  if(task?.archive_enabled)await rpc({op:'archive_inputs',task_id:task.task_id,local_ref:manifest.task_id});
}
export function reviewSummary(tool,result){
  if(tool==='columbia'){
    const summary=result?.summary;
    const status=summary?.status;
    const workflow=result?.browser_module;
    if(workflow==='coupon'){
      if(summary?.coupons?.length!==2||summary?.counts?.['待确认']||summary?.rule_counts?.['待确认'])
        return {complete:false,outcome:'UNKNOWN'};
      if(status==='款号及券金额核对通过')return {complete:true,outcome:'PASS'};
      if(summary?.counts?.['缺失']||summary?.rule_counts?.['不一致'])return {complete:true,outcome:'FAIL'};
    }
    if(workflow==='web'&&summary?.collection_complete===true){
      if(status==='本次生效中任务日期与文案全部一致')return {complete:true,outcome:'PASS'};
      if(status==='存在日期或文案差异')return {complete:true,outcome:'FAIL'};
    }
    if(workflow==='membership'){
      if(status==='商品与数量一致')return {complete:true,outcome:'PASS'};
      if(status==='发现商品清单差异')return {complete:true,outcome:'FAIL'};
    }
    if(workflow==='direct'){
      if(status==='已核对价格全部一致')return {complete:true,outcome:'PASS'};
      if(status==='发现价格差异'&&!summary?.counts?.['待确认'])return {complete:true,outcome:'FAIL'};
      return {complete:false,outcome:'UNKNOWN'};
    }
    if(status==='导出范围内全部一致')return {complete:true,outcome:'PASS'};
    if(status==='发现价格差异')return {complete:true,outcome:'FAIL'};
    return {complete:false,outcome:'UNKNOWN'};
  }
  const report=result?.report;
  if(!report?.results?.length||report.sourceOnly?.length||report.results.some(r=>!['一致','不一致'].includes(r.status)))return {complete:false,outcome:'UNKNOWN'};
  return {complete:true,outcome:report.results.some(r=>r.status==='不一致')?'FAIL':'PASS'};
}
export async function finishP4(tool,manifest,directory,result){
  const task=manifest.p4_binding;if(!task)return null;
  if(task.tool!==tool||await sourceHash(tool,manifest,directory)!==task.standard_sha256)throw new Error('P4 标准证据不一致，结果未上报');
  const summary=reviewSummary(tool,result);
  const resultSha=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(result))))].map(x=>x.toString(16).padStart(2,'0')).join('');
  const details={local_run_id:manifest.task_id,local_result_sha256:resultSha};
  if(task.archive_enabled){
    try{
      const files=['完整结果.json','复核日志.jsonl'];
      if(['web','coupon'].includes(manifest.browser_module))files.push('网页原始记录.json');
      details.archive_hashes={};
      for(const name of files){
        const artifact=await(await directory.getFileHandle(name)).getFile();
        if(artifact.size>10*1024**2)throw new Error('FILE_SIZE_LIMIT');
        details.archive_hashes[name]=[...new Uint8Array(await crypto.subtle.digest('SHA-256',await artifact.arrayBuffer()))].map(x=>x.toString(16).padStart(2,'0')).join('');
      }
    }catch{details.archive_error='ARCHIVE_LOCAL_EVIDENCE_UNAVAILABLE';}
  }
  const receipt=await rpc({op:'result',task_id:task.task_id,result:{task_id:task.task_id,tool:task.tool,standard_sha256:task.standard_sha256,...summary,details}});
  if(receipt.persisted!==true)throw new Error('P4 未返回落盘回执');
  // A persisted result is not authoritative execution completion. Retain the
  // marker until an operator reconciles the execution; never silently release it.
  return receipt;
}
