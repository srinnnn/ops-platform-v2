// Optional integration used only when launched with ?p4_task=<registered task>.
// Existing local snapshots remain the evidence source; only a summary is copied.
const host='com.ops.p4.agent';
function rpc(message){return new Promise((resolve,reject)=>chrome.runtime.sendNativeMessage(host,message,reply=>{
  if(chrome.runtime.lastError||!reply?.ok)reject(new Error('P4 本机连接未确认：'+(reply?.error||'通信中断')));
  else resolve(reply.result);
}));}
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
  const tid=new URL(location.href).searchParams.get('p4_task');if(!tid)return null;
  const task=await rpc({op:'context',task_id:tid});
  if(task.tool!==tool||await sourceHash(tool,manifest,directory)!==task.standard_sha256)throw new Error('P4 任务与实际标准文件不一致');
  return task;
}
export function reviewSummary(tool,result){
  if(tool==='columbia'){
    const status=result?.summary?.status;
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
  const receipt=await rpc({op:'result',task_id:task.task_id,result:{...task,...summary,details:{local_run_id:manifest.task_id,local_result_sha256:resultSha}}});
  if(receipt.persisted!==true)throw new Error('P4 未返回落盘回执');
  return receipt;
}
