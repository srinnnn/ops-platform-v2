// Platform-bound execution transports raw material only; Functions owns every verdict.
export function platformTask(){
  const value=new URL(location.href).searchParams.get('p4_task')||globalThis.sessionStorage?.getItem('p4.bound.task');
  if(value&&!/^[A-Za-z0-9_-]{1,128}$/.test(value))throw Error('任务标识无效');
  return value;
}
function nativeRpc(message){return new Promise((resolve,reject)=>{
  chrome.runtime.sendNativeMessage('com.ops.p4.agent',message,reply=>{
    if(chrome.runtime.lastError||!reply?.ok)reject(Error(reply?.error||'采集连接未确认，请从原任务恢复'));
    else resolve(reply.result);
  });
});}
const CHUNK=192*1024;
function encode64(bytes){let text='';for(let i=0;i<bytes.length;i+=8192)text+=String.fromCharCode(...bytes.subarray(i,i+8192));return btoa(text);}
async function sha256(bytes){return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),v=>v.toString(16).padStart(2,'0')).join('');}
async function rpc(message){
  const bytes=new TextEncoder().encode(JSON.stringify(message));let value;
  if(bytes.length>384*1024){
    const start=await nativeRpc({op:'collector_upload_start',task_id:message.task_id,size:bytes.length,sha256:await sha256(bytes)});
    for(let offset=0;offset<bytes.length;offset+=CHUNK){
      const chunk=bytes.subarray(offset,offset+CHUNK);
      const ack=await nativeRpc({op:'collector_upload_chunk',task_id:message.task_id,upload_id:start.upload_id,offset,data:encode64(chunk)});
      if(ack.offset!==offset+chunk.length)throw Error('采集传输未确认，请保留原任务');
    }
    value=await nativeRpc({op:'collector_upload_commit',task_id:message.task_id,upload_id:start.upload_id});
  }else value=await nativeRpc(message);
  const transfer=value?.collector_download;
  if(!transfer)return value;
  if(!Number.isInteger(transfer.size)||transfer.size<1||transfer.size>10*1024*1024)throw Error('中台回执大小无效');
  const result=new Uint8Array(transfer.size);let offset=0;
  while(offset<result.length){
    const chunk=await nativeRpc({op:'collector_download_chunk',task_id:message.task_id,download_id:transfer.download_id,offset});
    const data=Uint8Array.from(atob(chunk.data),c=>c.charCodeAt(0));
    if(!data.length||offset+data.length>result.length||chunk.offset!==offset+data.length)throw Error('中台回执传输未确认');
    result.set(data,offset);offset+=data.length;
  }
  if(await sha256(result)!==transfer.sha256)throw Error('中台回执摘要不一致');
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(result));
}
export async function finishCollector(context){return rpc({op:'collector_finish',task_id:context.task_id});}
export async function submitCouponReview(context,packet){
  const task=await rpc({op:'collector_coupon_review',task_id:context.task_id,packet});
  if(task.task_id!==context.task_id||task.execution_id!==context.execution_id||task.standard_sha256!==context.standard_sha256||task.review_result?.producer!=='FUNCTIONS')throw Error('人工复核回执归属不一致');
  return task;
}
export async function collectorContext(tool,taskId=platformTask()){
  if(!taskId)return null;
  const value=await rpc({op:'collector_context',task_id:taskId});
  if(value.task_id!==taskId||value.tool!==tool||!value.execution_id||!/^[a-f0-9]{64}$/.test(value.standard_sha256))throw Error('采集任务归属未确认');
  return value;
}
export async function submitCapture(context,raw){
  const packet={task_id:context.task_id,standard_sha256:context.standard_sha256,operation:context.operation,
    collection_complete:raw.collection_complete===true};
  if(raw.records)packet.records=raw.records;
  if(raw.platform_identity)packet.platform_identity=raw.platform_identity;
  if(raw.files){
    packet.files={};
    for(const [role,file]of Object.entries(raw.files)){
      if(!file)throw Error('请选择本次采集文件');
      const bytes=new Uint8Array(await file.arrayBuffer());let text='';
      for(let i=0;i<bytes.length;i+=8192)text+=String.fromCharCode(...bytes.subarray(i,i+8192));
      packet.files[role]={name:file.name,base64:btoa(text)};
    }
  }
  const task=await rpc({op:'collector_capture',task_id:context.task_id,packet});
  if(task.task_id!==context.task_id||task.standard_sha256!==context.standard_sha256||task.execution_id!==context.execution_id)throw Error('中台回执归属不一致');
  if(!task.result||task.review_result?.producer!=='FUNCTIONS')throw Error('中台尚未形成复核结果，请保留原任务');
  if(context.tool!=='rapido'||context.operation!=='coupon')await finishCollector(context);
  return task;
}
