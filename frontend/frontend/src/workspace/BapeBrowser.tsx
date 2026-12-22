import {useEffect, useState} from 'react';
import {chromeDevices, type ReviewComputer} from '../api/anfReviewStart';
import {ApiError, coreRequest} from '../api/core';
import {referenceId} from '../api/p4';
import {readReviewSubmission, type ReviewTask} from './reviewTaskSubmission';

const scope={brand_id:'b3fcfcc319ba669fae2a92780cc62601',application_id:'p4-bape-price-verification'};
const query={...scope,client:'chrome'};
const approvals='/automation/my-review-starts';
const keyOf=(row:ReviewComputer)=>[row.binding_id,row.resource_id,row.resource_generation].join(':');
const label=(row:ReviewComputer)=>row.device_name+'（登记尾号 '+row.binding_id.slice(-6)+'）';

export function isBapeStore(brand:string,app:string,shop:string) {
  return brand===scope.brand_id&&app===scope.application_id&&shop==='22';
}

async function browsers(employee:string,due:number,signal:AbortSignal) {
  const items=await chromeDevices(employee,signal,query);
  return items.filter(item=>!due||item.scheduled_reviews===true&&Date.parse(item.expires_at)>due);
}

export async function checkBapeBrowser(employee:string,due:number,key:string,signal:AbortSignal) {
  if(!key||due&&due<=Date.now())throw Error('请核对采集浏览器和执行时间。');
  const device=(await browsers(employee,due,signal)).find(item=>keyOf(item)===key);
  if(!device)throw Error('本次选择的浏览器已离线或授权发生变化，请检查插件连接。');
  return device;
}

// A single eligible browser is named in the export confirmation. If there are
// several, never choose between accounts or silently move a pending submission.
export function useBapeBrowser(employee:string,due:number,enabled:boolean,pinned?:string) {
  const key=JSON.stringify([employee,due,pinned]);
  const [list,setList]=useState<{key:string;items:ReviewComputer[];error?:boolean}>();
  const [choice,choose]=useState('');
  const [revision,setRevision]=useState(0);
  useEffect(()=>{
    setList(undefined);
    choose('');
    if(!enabled)return;
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const rows=await browsers(employee,due,AbortSignal.any([controller.signal,AbortSignal.timeout(10000)]));
        if(controller.signal.aborted)return;
        const items=pinned?rows.filter(row=>keyOf(row)===pinned):rows;
        setList({key,items});
        if(items.length)return;
      }catch{
        if(controller.signal.aborted)return;
        setList({key,items:[],error:true});
      }
      timer=setTimeout(load,5000);
    }
    void load();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[employee,due,enabled,pinned,key,revision]);
  const ready=enabled&&list?.key===key?list:undefined;
  const rows=ready?.items??[];
  const selected=rows.length===1?keyOf(rows[0]):rows.find(item=>keyOf(item)===choice)?choice:'';
  const prompt=!ready?'正在核对本人已连接的浏览器…':ready.error?'暂时无法核对插件连接，正在重试。':
    pinned?'请重新连接本单原先的浏览器，恢复后会自动识别。':
    due?'暂无授权覆盖预约时间的浏览器。请在插件中核对预约接单和智慧商城权限。':
    '请连接 Chrome 插件并授权访问智慧商城，连接后会自动识别。';
  const fields=rows.length===0?<p role="status">{prompt}</p>:<>
    {rows.length===1?<p>采集浏览器 · {label(rows[0])}</p>:
      <label>采集浏览器<select value={selected} onChange={event=>choose(event.target.value)} required>
        <option value="">选择已登录 BAPE 的浏览器</option>
        {rows.map(row=><option key={keyOf(row)} value={keyOf(row)}>{label(row)}</option>)}
      </select></label>}
    <p>浏览器插件将从智慧商城 BAPE 店铺（22）导出一次全部商品及规格，仅用于核价，不修改价格。
      {due?'在登记有效期内，中台登录自然过期后仍可按预约导出，主动退出中台或解除登记即停止。请在预约时保持商家后台登录。':'请保持中台和商家后台已登录。'}核验期间请勿另行导出。</p>
  </>;
  return {selected,fields,refresh:()=>setRevision(n=>n+1)};
}

type BrowserTask=ReviewTask&{tool?:string;operation?:string;capture_sha256?:string;result?:unknown};
export function originalBrowser(task:ReviewTask,employee:string) {
  if(!isBapeStore(task.brand_id,task.application_id,task.shop_id)||task.employee_id!==employee||
    task.export_confirmed!==true||!referenceId(task.task_id)||!referenceId(task.execution_id))return;
  const journal=readReviewSubmission({employee_id:employee,...scope,shop_id:'22'},task.task_id);
  if(journal?.task_id===task.task_id&&journal.execution_id===task.execution_id&&
    (journal.due?task.scheduled_for&&Date.parse(journal.due)===Date.parse(task.scheduled_for):!task.scheduled_for))return journal.bapeBrowser;
}

export async function approveBapeBrowser(task:BrowserTask,employee:string,signal:AbortSignal,recover=false) {
  const key=originalBrowser(task,employee);
  const due=task.scheduled_for;
  if(!key||task.tool!=='bape'||task.operation!=='price_review'||task.capture_sha256||task.result||
    (due?task.state!=='SCHEDULED'||!referenceId(task.schedule_id):task.state!=='QUEUED'||task.schedule_id))
    throw Error('本单的浏览器授权或执行状态尚未核实，请核对原任务。');
  const statusPath=approvals+'/'+encodeURIComponent(task.execution_id!);
  const [binding_id,,generation]=key.split(':');
  const body={...scope,binding_id,resource_generation:Number(generation),task_id:task.task_id,
    execution_id:task.execution_id,chrome_bape_price:true,...(due?{scheduled_reviews:true,due_at:due}:{})};
  const matches=(reply:Record<string,unknown>)=>reply&&Object.keys(reply).length===Object.keys(body).length&&
    Object.entries(body).every(([field,value])=>field==='due_at'?typeof reply[field]==='string'&&
      Date.parse(reply[field])===Date.parse(due!):reply[field]===value);
  const timeout=()=>AbortSignal.any([signal,AbortSignal.timeout(10000)]);
  async function readReceipt(){
    const params=new URLSearchParams({binding_id,resource_generation:generation});
    try{
      const receipt=await coreRequest<Record<string,unknown>>(statusPath+'?'+params,{signal:timeout()});
      if(!matches(receipt))throw Error();
      return true;
    }catch(error){
      if(error instanceof ApiError&&error.status===404&&error.code==='RESOURCE_NOT_FOUND')return false;
      throw Error('暂时无法核对原浏览器授权，请勿重复提交。');
    }
  }
  if(recover&&await readReceipt())return;
  const current=await coreRequest<{task_id:string;execution_id:string;start_status:string;chrome_bape_price?:boolean}>(statusPath,{signal:timeout()});
  if(current?.task_id!==task.task_id||current.execution_id!==task.execution_id||current.start_status!=='MANUAL'||current.chrome_bape_price!==true)
    throw Error('尚未确认本单可以交给浏览器，请在原任务中核对进度。');
  await checkBapeBrowser(employee,due?Date.parse(due):0,key,timeout());
  signal.throwIfAborted();
  try{
    const receipt=await coreRequest<Record<string,unknown>>(approvals,{method:'POST',body,signal:timeout()});
    if(matches(receipt))return;
  }catch{signal.throwIfAborted();}
  if(!await readReceipt())throw Error('还未读到浏览器授权，请在原任务中继续。');
}
