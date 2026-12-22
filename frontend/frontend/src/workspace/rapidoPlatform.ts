import {csrfValue} from '../api/http.js';

export class StandardError extends Error {
  constructor(message:string,readonly status:number){super(message);}
}

export type PlatformAccess={employee:string;execute:boolean};
export const readerHelp='请在 Chrome 中连接员工数字工作站插件，授权 RAPIDO 网站，并打开已登录的常规促销列表后重试。';
const reader='/api/p4/v1/rapido/promotion-reader/';
const idPattern=/^[a-f0-9]{32}$/;

// A revoked brand can be hidden by Core with 404. The old screen must disappear immediately.
export async function accessStatus(response:Response){
  if(response.status!==404)return response.status;
  const payload=await response.clone().json().catch(()=>null);
  return payload?.error?.code==='ACCESS_DENIED'?403:404;
}

export async function platformRequest(path:string,signal:AbortSignal,employee:string,activity?:string,body:object={}){
  const csrf=csrfValue();
  if(!csrf)throw new StandardError('登录状态已失效，请重新登录。',401);
  const res=await fetch(path,{
    method:'POST',mode:'same-origin',credentials:'same-origin',cache:'no-store',redirect:'error',signal,
    headers:{'X-Rapido-Employee':employee,'Content-Type':'application/json','X-CSRF-Token':csrf,
      ...(activity&&{'X-Rapido-Activity':activity})},body:JSON.stringify(body),
  });
  signal.throwIfAborted();
  const status=await accessStatus(res);
  if(status===401)window.dispatchEvent(new CustomEvent('portal-auth-expired'));
  if(status===401||status===403)
    throw new StandardError('当前账号已无法查看这场促销，请重新登录或核对品牌权限。',status);
  return res;
}

function delay(signal:AbortSignal,ms:number) {
  signal.throwIfAborted();
  return new Promise<void>((resolve,reject)=>{
    const cancel=()=>{clearTimeout(timer);reject(signal.reason);};
    const timer=setTimeout(()=>{signal.removeEventListener('abort',cancel);resolve();},ms);
    signal.addEventListener('abort',cancel,{once:true});
  });
}

// Page messages are invitations only. The employee session reads the authoritative task back from the service.
export async function collect(path:string,employee:string,signal:AbortSignal,activity?:string,progress?:(status:string)=>void){
  if(!employee)throw new StandardError('未核实当前员工，请重新登录。',401);
  const response=await platformRequest(path,signal,employee,activity);
  if(response.status!==202)return response;
  const ticket=await response.json();
  const id=ticket?.task_id;
  if(ticket?.mode!=='PLATFORM'||typeof id!=='string'||!idPattern.test(id))
    throw new StandardError('未能核实读取任务，请重试。',502);
  signal.throwIfAborted();
  window.postMessage({type:'ops-rapido-promotion',task_id:id,employee_id:employee},location.origin);
  progress?.('读取任务已创建，正在等待本机插件接单。');
  for(let turn=0;!signal.aborted;turn++){
    await delay(signal,turn<5?500:1800);
    const status=await platformRequest(reader+'status',signal,employee,undefined,{task_id:id});
    if(status.status!==200&&status.status!==202){
      const error=(await status.clone().json().catch(()=>null))?.error?.code;
      if(status.status===409&&error==='REVISION_CONFLICT')
        throw new StandardError('取数期间配置工作台已确认新版标准。请重新取数并按新版复查。',409);
      if(error==='MISMATCH')throw new StandardError('商家主体或场次与任务不符，已停止读取。请检查店铺和活动。',422);
      if([422,503].includes(status.status)||error==='TASK_EXPIRED')
        throw new StandardError('本次未能完成读取。'+readerHelp,status.status);
      return status;
    }
    const result=await status.clone().json();
    if(result?.task_id!==id||result?.mode!=='PLATFORM')
      throw new StandardError('返回结果与本次任务不符，请重新核对。',502);
    if(status.status===200)return status;
    if(result.claimed===true)progress?.('插件已接单，正在读取活动。请保持工作台和商家列表页打开。');
    else if(turn===7)progress?.('尚未收到插件接单回执。'+readerHelp);
  }
  throw signal.reason;
}
