import ReviewContinue from './ReviewContinue';
import ReviewRecovery from './ReviewRecovery';
import './three-brand-review.css';
import {useReviewComputer} from './ReviewComputerChoice';
import {TaskStepNotApplied} from '../api/taskStepFailure';
import {prepareReviewTask,confirmReviewTask,BapeComputerUnavailable,BapeMappingRejected,ReviewNoticeCorrection,type ReviewFlow,type ReviewTask} from './reviewTaskSubmission';
import { useEffect, useLayoutEffect, useState, useRef } from 'react';
import BapeMapping, { readBapeMapping, type BapeInspection } from './BapeMapping';
import type { FormEvent } from 'react';
import { coreRequest } from '../api/core';
import { csrfValue } from '../api/http.js';
import { referenceId } from '../api/p4';
import { pilotLaunchUrl, pilotScope } from './pilotHandoff';

const p4Prefix = '/api/p4/v1';
const bapeTaskPath=p4Prefix+'/bape/price-verifications';
type Scope = {brandId:string; applicationId:string; employeeId:string; canCreate:boolean; openTask?:string|null;expectedExecution?:string;canExecute?:boolean;canRetryArchive?:boolean;suspended?:boolean;flow?:ReviewFlow};
type Shop = {shop_id:string; label?:string};
type PilotFile = {file_id:string; name:string};
type PilotTask = ReviewTask & {
  task_id:string; brand_id:string; application_id:string; shop_id:string;
  state:string; failure_reason?:string; review_outcome?:string; result?:{matched_skus?:number;different_skus?:number;issues?:number;verification_result?:string};
  file_archive?:{state?:string; inputs?:{state?:string;files?:PilotFile[]}; output?:{state?:string;files?:PilotFile[]}};
};
type Preview = BapeInspection;
type Intent = {key:string; task?:string};
const startLabels={
  MANUAL:'尚未登记自动执行。',AUTO:'已登记自动执行，请保持指定电脑在线。',AUTHORIZED:'已授权本机执行，等待员工机领取。',
  STORE_BUSY:'同店有任务占用，正在排队，请保持员工机运行。',EXPIRED:'本次授权已过期，请联系管理员核对原任务。',
  UNAVAILABLE:'暂时无法核实执行授权，请核对原电脑和登录状态。'
};
type StartStatus=keyof typeof startLabels;
const pending = new Set(['QUEUED','CLAIMED','RUNNING','WAITING_FOR_USER','AUTH_EXPIRED','UPLOAD_PENDING','VALIDATING','ARCHIVE_PENDING','UNKNOWN','CLEANUP_PENDING','CANCEL_REQUESTED','OUTCOME_UNKNOWN']);
const stateLabel: Record<string,string> = {
  CLEANUP_PENDING:'等待清理',CANCEL_REQUESTED:'正在取消',QUARANTINED:'已暂停接单',
  PREPARED:'等待确认执行设置',SCHEDULED:'已排期',EXPIRED:'已过期',OUTCOME_UNKNOWN:'执行结果待确认',
  QUEUED:'等待员工端',CLAIMED:'员工端已领取',RUNNING:'正在执行',WAITING_FOR_USER:'等待员工操作',
  AUTH_EXPIRED:'等待重新登录',UPLOAD_PENDING:'正在交付文件',VALIDATING:'正在校验结果',ARCHIVE_PENDING:'结果已收到，待归档',
  COMPLETED:'已完成',INCOMPLETE:'核验不完整',SUCCEEDED:'已完成',FAILED:'失败',UNKNOWN:'待核对执行结果',CANCELLED:'已取消',
};
async function request(url:string, method='GET', body?:BodyInit, headers:Record<string,string>={}, signal?:AbortSignal) {
  const csrf=method==='GET'?'':csrfValue();
  if(method!=='GET'&&!csrf) throw new Error('请重新登录再操作。');
  const response=await fetch(url,{method,body,headers:{...headers,...(csrf?{'X-CSRF-Token':csrf}:{})},
    signal: signal?AbortSignal.any([signal,AbortSignal.timeout(60000)]):AbortSignal.timeout(60000),
    credentials:'same-origin',cache:'no-store',redirect:'error'});
  if(response.status===401) window.dispatchEvent(new CustomEvent('portal-auth-expired'));
  if(!response.ok) {
    const error=await response.json().catch(()=>null);
    const detail=typeof error?.detail==='string'&&/^[A-Z0-9_]{1,80}$/.test(error.detail)?error.detail:'HTTP_'+response.status;
    if(response.status===401) throw new Error('登录已过期，请重新登录。');
    if(response.status===403) throw new Error('当前员工无权执行此操作。');
    if(response.status===503||detail==='CORE_REQUEST_REJECTED') throw new Error('暂时无法连接中台服务。');
    if(url===bapeTaskPath&&method==='POST'&&response.status===422&&detail==='BAPE_INVALID_FIELD_MAPPING')
      throw new BapeMappingRejected('表头或选列未通过核验。请核对表头行，确保编码、目标价和辅助列都有列名且互不重复。已保留文件和选择，请先在任务记录核对是否已创建，勿重复提交。');
    throw new Error(`请求未完成（${detail}）。`);
  }
  return response;
}
function pathId(value:string) {
  if(!referenceId(value)) throw new Error('任务或文件编号无效。');
  return encodeURIComponent(value);
}

export default function PilotReview({brandId,applicationId,employeeId,canCreate,openTask,flow,expectedExecution,canExecute,canRetryArchive,suspended=false}:Scope) {
  const submission=useRef<AbortController|null>(null);
  useLayoutEffect(()=>{if(suspended){submission.current?.abort();submission.current=null;setBusy(false);}},[suspended]);
  useEffect(()=>()=>submission.current?.abort(),[]);
  const bape=applicationId==='p4-bape-price-verification';
  const archivePrefix=bape?'/api/core/v1/bape':p4Prefix;
  const taskPath=bape?bapeTaskPath:p4Prefix+'/tasks';
  const scope={brand_id:brandId,application_id:applicationId};
  const query='?'+new URLSearchParams(scope);
  const storageKey='review-pilot:'+JSON.stringify([employeeId,brandId,applicationId]);
  const [shops,setShops]=useState<Shop[]>([]);
  const [shop,setShop]=useState('');
  const digestScope=JSON.stringify([employeeId,brandId,applicationId,shop]);
  const digests=useRef({scope:digestScope,files:new WeakMap<File,Promise<string>>()});
  if(digests.current.scope!==digestScope)digests.current={scope:digestScope,files:new WeakMap()};
  function bapeFileDigest(file:File){
    let digest=digests.current.files.get(file);
    if(!digest){const cache=digests.current.files;digest=file.arrayBuffer().then(bytes=>crypto.subtle.digest('SHA-256',bytes)).then(bytes=>Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,'0')).join('')).catch(error=>{cache.delete(file);throw error;});cache.set(file,digest);}
    return digest;
  }
  const [file,setFile]=useState<File|null>(null);
  const [preview,setPreview]=useState<Preview|null>(null);
  const [selectedMapping,setSelectedMapping]=useState('');
  const [rejectedMapping,setRejectedMapping]=useState('');
  const [confirmedTask,setConfirmedTask]=useState<string>(),[failedSetting,setFailedSetting]=useState<'name'|'notification'>();
  const [task,setTask]=useState<PilotTask|null>(null);
  const settingsReady=Boolean(task&&task.task_id===confirmedTask);
  const [message,setMessage]=useState('');
  const [section,setSection]=useState<'create'|'history'>(canCreate&&!openTask?'create':'history');
  const [shopError,setShopError]=useState('');
  const [listError,setListError]=useState('');
  const [shopRevision,refreshShops]=useState(0);
  const [busy,setBusy]=useState(false);
  const device=useReviewComputer({employee_id:employeeId,...scope,shop_id:shop},'price_review',
    Boolean(flow&&bape&&canCreate&&canExecute!==false&&!confirmedTask&&!openTask&&!suspended&&preview&&shops.some(item=>item.shop_id===shop)),flow?.plannedTime,busy);
  const [waitingSeconds,setWaitingSeconds]=useState(0);
  useEffect(()=>{if(!bape||!busy)return;const start=Date.now();setWaitingSeconds(0);const timer=setInterval(()=>setWaitingSeconds(Math.floor((Date.now()-start)/1000)),1000);return()=>clearInterval(timer);},[bape,busy]);
  const [lookup,setLookup]=useState('');
  const [readTask,setReadTask]=useState(referenceId(openTask) ? openTask : '');
  const [recent,setRecent]=useState<PilotTask[]>([]);
  const [listingRevision,setListingRevision]=useState(0);
  const [intent,setIntent]=useState<Intent|null>(()=>openTask?null:JSON.parse(sessionStorage.getItem(storageKey)||'null'));
  const [portableReady,setPortableReady]=useState<string|null>(null);
  const [portableIssue,setPortableIssue]=useState<{key:string;message:string}>();
  const [portableRevision,refreshPortable]=useState(0);
  const [registration,setRegistration]=useState<{key:string;status:StartStatus}>();
  const queuedScope = !suspended && (!flow||settingsReady) && (canExecute??canCreate) && task?.state === 'QUEUED'
    && task.brand_id === brandId && task.application_id === applicationId
    ? pilotScope(brandId, applicationId, task.task_id)
    : null;
  const statusKey=bape && !suspended && (canExecute??canCreate) && task?.execution_id && (task.state==='QUEUED'||task.state==='SCHEDULED')
    ?JSON.stringify([storageKey,task.task_id,task.execution_id]):null;
  const status=registration?.key===statusKey?registration.status:undefined;
  const needsStatus=bape && Boolean(task?.execution_id);
  const launchCheck=queuedScope && (!needsStatus || status==='MANUAL')
    ? JSON.stringify([storageKey, queuedScope.task_id,task?.execution_id,portableRevision]):null;
  useEffect(()=>{
    if(!statusKey||!task?.execution_id||busy){setRegistration(undefined);return;}
    const {execution_id,task_id}=task;
    const key=statusKey;
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    async function checkStart(){
      const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(10000)]);
      let status:StartStatus='UNAVAILABLE';
      try{
        const value=await coreRequest<{task_id:string;execution_id:string;start_status:StartStatus}>(
          '/automation/my-review-starts/'+pathId(execution_id),{signal});
        if(value?.task_id===task_id&&value.execution_id===execution_id&&
          typeof value.start_status==='string'&&Object.hasOwn(startLabels,value.start_status))status=value.start_status;
      }catch{/* An unknown approval cannot enable manual launch. */}
      if(controller.signal.aborted)return;
      setRegistration({key,status});
      if(status!=='EXPIRED')timer=setTimeout(checkStart,4000);
    }
    void checkStart();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[statusKey,busy]);
  const save=(next:Intent|null)=>{
    setIntent(next);
    if(next) sessionStorage.setItem(storageKey,JSON.stringify(next));
    else sessionStorage.removeItem(storageKey);
  };
  function verify(data:PilotTask,id?:string){
    if((flow||expectedExecution)&&data?.employee_id!==employeeId||id&&expectedExecution&&data.execution_id!==expectedExecution||!referenceId(data?.task_id)||data.brand_id!==brandId||data.application_id!==applicationId||(openTask&&openTask!==data.task_id)||(id&&id!==data.task_id)) {
      throw new Error('返回任务与当前品牌或应用不符。');
    }
    return data;
  }
  useEffect(()=>{
    const controller=new AbortController();
    if (!canCreate||openTask) return;
    setShopError('');
    request(p4Prefix+'/pilot-shops'+query,'GET',undefined,{},controller.signal).then(r=>r.json()).then(data=>{
      if(controller.signal.aborted)return;
      if(!Array.isArray(data.items)) throw new Error('店铺响应无效。');
      setShops(data.items.filter((item:Shop)=>referenceId(item.shop_id)));
      if(data.items.length===1) setShop(data.items[0].shop_id);
    }).catch(error=>{if(!controller.signal.aborted)setShopError(error.message);});
    return ()=>controller.abort();
  },[query,canCreate,shopRevision,openTask]);
  useEffect(()=>{
    setRecent([]);setListError('');if(openTask)return;
    const controller=new AbortController();
    request(p4Prefix+'/tasks'+query,'GET',undefined,{},controller.signal).then(r=>r.json()).then(data=>{
      if(controller.signal.aborted)return;
      if(!Array.isArray(data.items))throw new Error('任务列表无效。');
      setRecent(data.items.map((item:PilotTask)=>verify(item)));
    }).catch(error=>{if(!controller.signal.aborted)setListError(error.message);});
    return ()=>controller.abort();
  },[query,listingRevision,employeeId,openTask]);
  useEffect(()=>{
    const id=openTask||readTask||intent?.task;
    setTask(null);setMessage('');if(openTask)setSection('history');
    if(!id) return;
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    async function load(){
      try {
        const current=verify(await (await request(taskPath+'/'+pathId(id!), 'GET',undefined,{},controller.signal)).json(),id);
        if(controller.signal.aborted)return;
        setTask(current);
        if(pending.has(current.state)||bape&&current.state==='SCHEDULED')timer=setTimeout(load,4000);
      }catch(error){if(!controller.signal.aborted)setMessage((error as Error).message);}
    }
    void load();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[readTask,intent?.task,taskPath,query,openTask,expectedExecution,employeeId]);

  useEffect(()=>{
    setPortableReady(null);
    setPortableIssue(undefined);
    if(!launchCheck) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    coreRequest<{ portable_review_available?: unknown }>('/automation/my-review-resources'+query,{signal})
      .then(data=>{
        if(controller.signal.aborted)return;
        if(!signal.aborted && data?.portable_review_available === true) setPortableReady(launchCheck);
        else setPortableIssue({key:launchCheck,message:data?.portable_review_available===false
          ?'当前账号暂不能从网页打开员工端。请打开本人电脑的员工机客户端，确认已连接。'
          :'暂时无法确认员工端是否可用。请稍后重新检查。'});
      })
      .catch(()=>{if(!controller.signal.aborted)setPortableIssue({key:launchCheck,message:'暂时无法确认员工端是否可用。请稍后重新检查。'});});
    return ()=>controller.abort();
  },[launchCheck,query]);

  function input(){
    if(!file||!shop)throw new Error('请选择店铺和 Excel 文件。');
    const data=new FormData();
    Object.entries({...scope,shop_id:shop,file}).forEach(([key,value])=>data.set(key,value));
    return {file,data};
  }
  async function inspect(){
    if(suspended||submission.current)return;const controller=new AbortController();submission.current=controller;
    setBusy(true);setMessage('');
    try{
      const {data}=input();
      const value:Preview=await (await request(taskPath+'/inspection','POST',data,{},controller.signal)).json();
      if(!value.sheets?.length)throw new Error('没有可用工作表。');
      if(!controller.signal.aborted)setPreview(value);
    }catch(error){if(!controller.signal.aborted)setMessage((error as Error).message);}finally{if(submission.current===controller){submission.current=null;setBusy(false);}}
  }
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();if(suspended||submission.current)return;
    if(flow&&intent?.task&&intent.task===confirmedTask){setSection('history');return;}
    if(bape&&rejectedMapping){setSection('history');setListingRevision(n=>n+1);return;}
    const controller=new AbortController();submission.current=controller;setBusy(true);setMessage('');setReadTask('');
    try{
      const {file,data}=input();
      const fields=new FormData(event.currentTarget);
      const key=intent?.key||crypto.randomUUID();
      let created:PilotTask;
      if(bape){
        if(!preview){setMessage('请先预览表头，确认商品编码和目标价。');return;}
        const {error,mapping}=readBapeMapping(preview,fields);
        if(!mapping){setMessage(error);return;}
        data.set('mapping',JSON.stringify(mapping));
        const create=async(originalKey:string)=>{
          save({key:originalKey,task:intent?.task});
          return verify(await (await request(taskPath,'POST',data,{'Idempotency-Key':originalKey},controller.signal)).json());
        };
        created=flow?await prepareReviewTask({employee_id:employeeId,...scope,shop_id:shop},{sha256:await bapeFileDigest(file),mapping:data.get('mapping')},flow,create,controller.signal,{intent:device.select(),confirmed:device.confirmed}):await create(key);
        setTask(created);
        if(flow){
          created=await confirmReviewTask({employee_id:employeeId,...scope,shop_id:shop},created,controller.signal,device.confirmed.current);
          controller.signal.throwIfAborted();
          setConfirmedTask(created.task_id);
          if(!device.confirmed.current||device.confirmed.current.registered)flow.onSubmitted?.();
        }
      }else{
        save({key,task:intent?.task});
        const sha=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await file.arrayBuffer())),n=>n.toString(16).padStart(2,'0')).join('');
        const payload={...scope,shop_id:shop,tool:'anf',operation:'activity_review',standard_sha256:sha,
          parameters:{activity_id:String(fields.get('activity_id')).trim(),sheets:String(fields.get('sheets')).split(/[，,]/).map(n=>n.trim()).filter(Boolean)}};
        const row=verify(await (await request(taskPath,'POST',JSON.stringify(payload),{'Idempotency-Key':key,'Content-Type':'application/json'})).json());
        save({key,task:row.task_id});
        const id=pathId(row.task_id);
        await request(taskPath+'/'+id+'/original','PUT',file,{'Content-Type':'application/octet-stream','X-P4-Filename':encodeURIComponent(file.name)});
        created=verify(await (await request(taskPath+'/'+id+'/dispatch','POST')).json(),row.task_id);
      }
      setTask(created);save({key,task:created.task_id});setSection('history');setListingRevision(n=>n+1);
    }catch(error){
      if(controller.signal.aborted)return;
      if(error instanceof BapeComputerUnavailable){setMessage(error.message);return;}
      if(error instanceof BapeMappingRejected){
        setRejectedMapping(selectedMapping);
        setMessage(error.message);
        setSection('history');
        setListingRevision(n=>n+1);
        return;
      }
      if(error instanceof TaskStepNotApplied)setFailedSetting(error.step);
      else if(error instanceof ReviewNoticeCorrection)setFailedSetting('notification');
      setMessage((error as Error).message+(bape?' 请先到任务记录核对，勿重复创建。':' 请先到任务记录核对。需要重试时，保留原表和映射，点击「继续本次提交」。'));
    }finally{if(submission.current===controller){submission.current=null;setBusy(false);}}
  }
  async function download(value:PilotFile){
    if(!task||suspended||submission.current)return;
    const controller=new AbortController();submission.current=controller;setBusy(true);
    try{
      const path=archivePrefix+'/tasks/'+pathId(task.task_id)+'/files/'+pathId(value.file_id);
      const ticket=await (await request(path+'/access-authorizations','POST',undefined,{},controller.signal)).json();
      if(!referenceId(ticket.authorization_id))throw new Error('文件授权回执无效。');
      const authorized=new URLSearchParams({authorization_id:ticket.authorization_id});
      const response=await request(path+'?'+authorized,'GET',undefined,{},controller.signal);
      const link=document.createElement('a');
      const blob=await response.blob();if(controller.signal.aborted)return;link.href=URL.createObjectURL(blob);link.download=value.name;
      link.click();setTimeout(()=>URL.revokeObjectURL(link.href),30000);
    }catch(error){if(!controller.signal.aborted)setMessage((error as Error).message);}finally{if(submission.current===controller){submission.current=null;setBusy(false);}}
  }
  async function retryArchive(){
    if(!task||!allowArchiveRetry||suspended||submission.current)return;
    const controller=new AbortController();submission.current=controller;setBusy(true);setMessage('');
    try{
      const id=task.task_id;
      const response=await request(archivePrefix+'/tasks/'+pathId(id)+'/archive/retry','POST',undefined,{},controller.signal);
      const current=verify(await response.json(),id);if(!controller.signal.aborted){setTask(current);setListingRevision(n=>n+1);}
    }catch(error){if(!controller.signal.aborted)setMessage((error as Error).message);}finally{if(submission.current===controller){submission.current=null;setBusy(false);}}
  }
  const launchScope = !busy && launchCheck && portableReady === launchCheck ? queuedScope : null;
  const archivePending=task?.file_archive?.inputs?.state==='PENDING'||task?.file_archive?.output?.state==='PENDING';
  const allowArchiveRetry=archivePending&&(!bape?(canExecute??canCreate):
    (canRetryArchive??canExecute??canCreate)&&task&&Object.hasOwn(stateLabel,task.state)&&
    task.state!=='UNKNOWN'&&task.state!=='OUTCOME_UNKNOWN'&&!suspended);
  const files=[...(task?.file_archive?.inputs?.files||[]),...(task?.file_archive?.output?.files||[])];
  return <section className={"biore-review pilot-workspace"+(bape?" three-brand-review":"")} aria-label={bape?'BAPE 价格核验':'活动复查'}>
    {!canCreate&&!expectedExecution&&<p>你可以查看已有任务和结果。发起新任务需要此品牌的执行权限。</p>}
    <div className="pilot-navigation">
      {!openTask&&<div className="pilot-switch" role="group" aria-label="任务视图" onKeyDown={event=>{
        if(!canCreate||!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
        event.preventDefault();
        const next=event.key==='Home'?'create':event.key==='End'?'history':section==='create'?'history':'create';
        setSection(next);
        event.currentTarget.querySelector<HTMLButtonElement>('[aria-controls="pilot-'+next+'"]')?.focus();
      }}>
        {canCreate&&<button type="button" aria-controls="pilot-create" aria-pressed={section==='create'} onClick={()=>setSection('create')}>新建任务</button>}
        <button type="button" aria-controls="pilot-history" aria-pressed={section==='history'} onClick={()=>setSection('history')}>任务记录</button>
      </div>}
      <a href={'/downloads?brand_id='+encodeURIComponent(brandId)+(bape ? '&application_id=p4-bape-price-verification' : '')}>下载员工客户端 <span aria-hidden="true">↗</span></a>
    </div>
    {flow&&!openTask&&task&&canCreate&&<ReviewContinue key={task.task_id} scope={{employee_id:employeeId,brand_id:brandId,application_id:applicationId,shop_id:task.shop_id}}
      taskId={task.task_id} intent={device.confirmed.current} busy={busy||suspended} step={failedSetting}
      resume={async(prepare,manualKey)=>{
        if(suspended||submission.current)return;
        const controller=new AbortController();submission.current=controller;setBusy(true);setMessage('');
        try{
          await prepare(controller.signal);setFailedSetting(undefined);
          const scope={employee_id:employeeId,brand_id:brandId,application_id:applicationId,shop_id:task.shop_id};
          const current=await confirmReviewTask(scope,task,controller.signal,device.confirmed.current,manualKey);
          if(!controller.signal.aborted){
            setTask(current);setConfirmedTask(current.task_id);setSection('history');
            if(!device.confirmed.current||device.confirmed.current.registered)flow.onSubmitted?.();
          }
        }catch(e){
          if(controller.signal.aborted)return;
          if(e instanceof TaskStepNotApplied)setFailedSetting(e.step);
          else if(e instanceof ReviewNoticeCorrection)setFailedSetting('notification');
          setMessage((e as Error).message);
        }finally{if(submission.current===controller){submission.current=null;setBusy(false);}}
      }}/>}
    {canCreate&&!openTask&&<form id="pilot-create" className="pilot-form" hidden={section!=='create'} onSubmit={submit}>
      <h3>{bape?'导入目标价表':'导入复查原表'}</h3>
      <label>店铺<select value={shop} disabled={bape&&busy} onChange={event=>{setShop(event.target.value);setPreview(null);setSelectedMapping('');setRejectedMapping('');setMessage('');}} required>
        <option value="">选择已登记店铺</option>{shops.map(item=><option key={item.shop_id} value={item.shop_id}>{item.label||item.shop_id}</option>)}
      </select></label>
      {shopError&&<div className="pilot-feedback" role="status">店铺未能读取。{shopError}
        <button type="button" onClick={()=>refreshShops(n=>n+1)}>重新读取店铺</button></div>}
      <label>{bape?'目标价表':'复查原表'}<input type="file" accept=".xlsx" disabled={bape&&busy} onChange={event=>{setFile(event.target.files?.[0]||null);setPreview(null);setSelectedMapping('');setRejectedMapping('');setMessage('');digests.current.files=new WeakMap();}} required/></label>
      {bape?<>{!preview&&<button className="pilot-primary" type="button" onClick={inspect} disabled={busy||!file||!shop}>{busy?'正在读取表头…':'预览表头'}</button>}
        {preview&&<BapeMapping inspection={preview} onMappingChange={setSelectedMapping} busy={busy}/>}</>:<>
        <label>活动编号<input name="activity_id" pattern="P[0-9]+" required/></label>
        <label>复查工作表（多表用逗号分隔）<input name="sheets" required/></label>
      </>}
      {device.field}
      {bape&&rejectedMapping&&<button type="button" onClick={()=>{setSection('history');setListingRevision(n=>n+1);}}>核对任务记录</button>}
      {(!bape||preview)&&!(flow&&intent?.task&&intent.task===confirmedTask)&&<button className="pilot-primary" type="submit" disabled={device.blocked||busy||!shop||!file||bape&&(!selectedMapping||!!rejectedMapping)||Boolean(task?.task_id===intent?.task&&task&&pending.has(task.state))}>
        {bape&&rejectedMapping?'结果待确认':intent?'继续本次提交':bape?'发起价格核验':'发起活动复查'}
      </button>}
      {intent&&(!bape||intent.task)&&<button type="button" disabled={busy} onClick={()=>{save(null);setTask(null);setConfirmedTask(undefined);device.confirmed.current=undefined;setReadTask('');setMessage('已清空当前表单的任务关联。');}}>开始新任务</button>}
    </form>}
    <div id="pilot-history" className="pilot-history" hidden={section!=='history'}>
    <h3>{openTask?'任务详情':'任务记录'}</h3>
    {!openTask&&<><form className="pilot-lookup" onSubmit={event=>{event.preventDefault();if(referenceId(lookup)){setTask(null);setReadTask(lookup);}}}>
      <label>查询已有任务<input value={lookup} onChange={event=>setLookup(event.target.value)} required/></label>
      <button type="submit">查看任务</button>
    </form>
    {listError&&<div role="status" className="pilot-feedback">任务记录未能读取。{bape&&intent&&!intent.task?'提交结果待确认，请重新读取记录，勿重复创建。':listError}
      <button type="button" onClick={()=>setListingRevision(n=>n+1)}>重新读取记录</button></div>}
    {recent.length>0&&<ul aria-label="我的任务">{recent.map(item=><li key={item.task_id}>
      <button type="button" onClick={()=>{setTask(null);setReadTask(item.task_id);}}>{item.task_id} · {stateLabel[item.state]||item.state}</button>
    </li>)}</ul>}</>}
    {task&&<div>
      <p>任务 {task.task_id} · {stateLabel[task.state]||task.state}</p>
      {bape && task.state==='WAITING_FOR_USER' && <p role="status">请在员工机打开的智慧商城窗口登录。确认店铺后将自动继续本次核验。</p>}
      {bape && task.failure_reason==='BAPE_NO_EXPORT' && <p role="status">采集在导出前停止，未生成核价结论。{task.state==='FAILED'?'请核对店铺和登录状态。':'正在核实店铺占用，请勿重复发起。'}</p>}
      {statusKey&&<p role="status">{status?startLabels[status]:'正在核对执行授权…'}</p>}
      {bape&&!suspended&&<ReviewRecovery task={task}/>}
      {bape&&task.state==='QUEUED'&&!launchScope&&(!needsStatus||status==='MANUAL')&&(!expectedExecution||canExecute)&&<div className="pilot-feedback" role="status">
        {suspended?'正在核对访问权限。':!(canExecute??canCreate)?'当前账号只能查看任务，请由有执行权限的员工处理。':
          flow&&!settingsReady?'请先核对原任务的执行设置。':portableIssue?.key===launchCheck?<>{portableIssue.message}
            <button type="button" onClick={()=>refreshPortable(n=>n+1)}>重新检查员工端</button>
          </>:'正在检查员工端是否可用…'}
      </div>}
      {launchScope && <p>
        <a href={pilotLaunchUrl(launchScope)}>{bape?'打开员工端采集价格':'打开员工端执行任务'}</a>
        {' · '}如果未打开，请先下载并安装员工客户端。
      </p>}
      {bape&&task.result&&<dl>
        <dt>价格一致</dt><dd>{task.result.matched_skus??'待核对'}</dd>
        <dt>价格不一致</dt><dd>{task.result.different_skus??'待核对'}</dd>
        <dt>核验异常项</dt><dd>{task.result.issues??'待核对'}</dd>
      </dl>}
      {task.review_outcome&&<p>结果 {{PASS:'通过',FAIL:'有差异',UNKNOWN:'核验不完整'}[task.review_outcome]||task.review_outcome}</p>}
      {task.file_archive?.state&&<p>归档 {task.file_archive.state==='VERIFIED'?'已核验':'待回执'}</p>}
      {allowArchiveRetry&&<button type="button" disabled={busy} onClick={()=>void retryArchive()}>补交未确认的文件</button>}
      {files.filter(value=>referenceId(value.file_id)).map(value=><button key={value.file_id} onClick={()=>void download(value)}>下载 {value.name}</button>)}
    </div>}
    </div>
    {(message||bape&&busy)&&<p role="status" className="pilot-feedback">{message||`正在读取或提交… 已等待 ${waitingSeconds} 秒`}</p>}
  </section>;
}
