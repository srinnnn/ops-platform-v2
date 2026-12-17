import {OriginalReviewEntry} from './OriginalReviewEntry';
import './three-brand-review.css';
import {TaskStepNotApplied} from '../api/taskStepFailure';
import {BapeMappingRejected,prepareReviewTask,confirmReviewTask,renewReviewSetting,type ReviewFlow,type ReviewTask} from './reviewTaskSubmission';
import { useEffect, useLayoutEffect, useState, useRef } from 'react';
import {NespressoMapping,parameters,type Inspection,type NespressoPreview} from './NespressoMapping';
import ReviewComputerStart from './ReviewComputerStart';
import BapeMapping, { type BapeInspection } from './BapeMapping';
import type { FormEvent } from 'react';
import {onlineReviewComputers,registerBapeStart,type ReviewComputer} from '../api/anfReviewStart';
import {registeredReviewTool} from './reviewEnrollment';
import ReviewRecovery from './ReviewRecovery';
import { coreRequest } from '../api/core';
import { csrfValue } from '../api/http.js';
import { referenceId } from '../api/p4';
import { pilotLaunchUrl, pilotScope } from './pilotHandoff';

const p4Prefix = '/api/p4/v1';
type Scope = {brandId:string; applicationId:string; employeeId:string; canCreate:boolean; openTask?:string|null;expectedExecution?:string;canExecute?:boolean;suspended?:boolean;flow?:ReviewFlow};
type Shop = {shop_id:string; label?:string};
type PilotFile = {file_id:string; name:string};
type PilotTask = ReviewTask & {
  task_id:string; brand_id:string; application_id:string; shop_id:string;
  state:string; failure_reason?:string; review_outcome?:string; result?:{counts?:Record<string,number>;matched_skus?:number;different_skus?:number;issues?:number;verification_result?:string};
  file_archive?:{state?:string; inputs?:{state?:string;files?:PilotFile[]}; output?:{state?:string;files?:PilotFile[]}};
};
type Preview = BapeInspection & {sha256:string;file:File;scope:string};
type Intent = {key:string; task?:string};
const startLabels={
  MANUAL:'尚未登记自动执行。',AUTO:'已登记自动执行，请保持指定电脑在线。',AUTHORIZED:'已授权本机执行，等待员工机领取。',
  STORE_BUSY:'同店有任务占用，正在排队，请保持员工机运行。',EXPIRED:'本次授权已过期，请联系管理员核对原任务。',
  UNAVAILABLE:'暂时无法核实执行授权，请核对原电脑和登录状态。'
};
type StartStatus=keyof typeof startLabels;
const pending = new Set(['WAITING_LOGIN','QUEUED','CLAIMED','RUNNING','WAITING_FOR_USER','AUTH_EXPIRED','UPLOAD_PENDING','VALIDATING','ARCHIVE_PENDING','UNKNOWN','CLEANUP_PENDING','CANCEL_REQUESTED','OUTCOME_UNKNOWN']);
const stateLabel: Record<string,string> = {
  PREPARED:'等待确认派发',WAITING_LOGIN:'等待登录',CLEANUP_PENDING:'等待清理',CANCEL_REQUESTED:'正在取消',OUTCOME_UNKNOWN:'结果待核实',QUARANTINED:'已暂停接单',
  SCHEDULED:'已排期',QUEUED:'等待员工端',CLAIMED:'员工端已领取',RUNNING:'正在执行',WAITING_FOR_USER:'等待员工操作',
  AUTH_EXPIRED:'等待重新登录',UPLOAD_PENDING:'正在交付文件',VALIDATING:'正在校验结果',ARCHIVE_PENDING:'结果已收到，待归档',
  COMPLETED:'已完成',INCOMPLETE:'核验不完整',SUCCEEDED:'已完成',FAILED:'失败',UNKNOWN:'待核对执行结果',CANCELLED:'已取消',
};
class ReviewServiceUnavailable extends Error {}
async function pilotRequest(service:string|null, url:string, method='GET', body?:BodyInit, headers:Record<string,string>={}, signal?:AbortSignal) {
  const csrf=method==='GET'?'':csrfValue();
  if(method!=='GET'&&!csrf) throw new Error('请重新登录再操作。');
  const response=await fetch(url,{method,body,headers:{...headers,...(csrf?{'X-CSRF-Token':csrf}:{})},
    signal: signal?AbortSignal.any([signal,AbortSignal.timeout(60000)]):AbortSignal.timeout(60000),
    credentials:'same-origin',cache:'no-store',redirect:'error'});
  if(response.status===401) window.dispatchEvent(new CustomEvent('portal-auth-expired'));
  if(!response.ok) {
    const error=await response.json().catch(()=>null);
    const detail=typeof error?.detail==='string'&&/^[A-Z0-9_]{1,80}$/.test(error.detail)?error.detail:'HTTP_'+response.status;
    if(method==='POST'&&[p4Prefix+'/bape/price-verifications',p4Prefix+'/aape/price-verifications'].includes(url)&&response.status===422&&
      detail==='BAPE_MAPPING_REJECTED_BEFORE_CREATE')
      throw new BapeMappingRejected('未创建任务。请核对工作表、编码列和目标价列，修正后重新提交。');
    if(response.status===401) throw new Error('登录已过期，请重新登录。');
    if(response.status===403) throw new Error('当前员工无权执行此操作。');
    if(service&&(response.status===405||response.status===503&&(!error||error.code==='P4_ROUTING_NOT_CONFIGURED')))
      throw new ReviewServiceUnavailable(`当前环境暂未接通「${service}」服务，请联系管理员核对。`);
    if(url.endsWith('/archive/retry')&&[404,405,503].includes(response.status))
      throw new Error('文件补交结果待确认，请联系管理员核对原任务的归档记录。');
    if(url.includes('/files/')&&[404,409].includes(response.status))
      throw new Error('暂时无法下载文件，请在原任务中核对归档状态。');
    if(response.status===503||detail==='CORE_REQUEST_REJECTED') throw new Error('暂时无法连接中台服务。');
    throw new Error(`请求未完成（${detail}）。`);
  }
  return response;
}
function pathId(value:string) {
  if(!referenceId(value)) throw new Error('任务或文件编号无效。');
  return encodeURIComponent(value);
}

export default function PilotReview({brandId,applicationId,employeeId,canCreate,openTask,flow,expectedExecution,canExecute,suspended=false}:Scope) {
  const submission=useRef<AbortController|null>(null);
  useLayoutEffect(()=>{if(suspended){submission.current?.abort();submission.current=null;setBusy(false);}},[suspended]);
  useLayoutEffect(()=>()=>submission.current?.abort(),[employeeId,brandId,applicationId,canExecute,canCreate,openTask,flow?.plannedTime]);
  const nespresso=applicationId==='p4-nespresso-price-review';
  const aape=applicationId==='p4-aape-price-verification';
  const managed=nespresso||aape;
  const bape=applicationId==='p4-bape-price-verification';
  const request=pilotRequest.bind(null,nespresso?'雀巢报名价格复查':aape?'AAPE 价格核验':null);
  const retryPrefix=bape?'/api/core/v1/bape':p4Prefix;
  const taskPath=p4Prefix+(aape?'/aape/price-verifications':bape?'/bape/price-verifications':'/tasks');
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
  const [inspection,setInspection]=useState<Inspection|null>(null);
  const [inspectedPrice,setPreview]=useState<Preview|null>(null);
  const preview=inspectedPrice?.scope===digestScope&&inspectedPrice.file===file?inspectedPrice:null;
  function invalidatePreview(){
    digests.current={scope:digestScope,files:new WeakMap()};
    setPreview(null);setInspection(null);
  }
  const [task,setTask]=useState<PilotTask|null>(null);
  const [confirmedExecution,setConfirmedExecution]=useState<string>();
  const [settingError,setSettingError]=useState<{execution:string;step:'name'|'notification'}>();
  const executionKey=(item:PilotTask)=>JSON.stringify([employeeId,brandId,applicationId,item.shop_id,item.task_id,item.execution_id]);
  const settingsReady=!!task&&confirmedExecution===executionKey(task);
  const failedSetting=task&&settingError?.execution===executionKey(task)?settingError.step:undefined;
  const [message,setMessage]=useState('');
  const [section,setSection]=useState<'create'|'history'>(canCreate&&!openTask?'create':'history');
  const [shopError,setShopError]=useState('');
  const [listError,setListError]=useState('');
  const [shopRevision,refreshShops]=useState(0);
  const [busy,setBusy]=useState(false);
  const [waitingSeconds,setWaitingSeconds]=useState(0);
  useEffect(()=>{if(!(bape||managed)||!busy)return;const start=Date.now();setWaitingSeconds(0);const timer=setInterval(()=>setWaitingSeconds(Math.floor((Date.now()-start)/1000)),1000);return()=>clearInterval(timer);},[bape,managed,busy]);
  const [lookup,setLookup]=useState('');
  const [readTask,setReadTask]=useState(referenceId(openTask) ? openTask : '');
  const [recent,setRecent]=useState<PilotTask[]>([]);
  const [listingRevision,setListingRevision]=useState(0);
  const [intent,setIntent]=useState<Intent|null>(()=>openTask?null:JSON.parse(sessionStorage.getItem(storageKey)||'null'));
  const [portableReady,setPortableReady]=useState<string|null>(null);
  const due=flow?.plannedTime?Date.parse(flow.plannedTime):0;
  const canChoose=Boolean(flow && !openTask && !intent && !suspended && canCreate && canExecute!==false &&
    registeredReviewTool(brandId,applicationId)==='bape' && preview && shops.some(s=>s.shop_id===shop));
  const [refresh,refreshDevices]=useState(0);
  const [devices,setDevices]=useState<{items:ReviewComputer[];selected:string;error?:boolean}>();
  useEffect(()=>{
    setDevices(undefined);
    if(!canChoose)return;
    const controller=new AbortController();
    onlineReviewComputers(employeeId,AbortSignal.any([controller.signal,AbortSignal.timeout(10000)])).then(rows=>{
      if(!controller.signal.aborted)setDevices({items:rows.filter(item=>item.bape_ready===true&&Date.parse(item.expires_at)>due),selected:''});
    }).catch(()=>{if(!controller.signal.aborted)setDevices({items:[],selected:'',error:true});});
    return ()=>controller.abort();
  },[canChoose,digestScope,due,refresh,preview]);
  const selected=canChoose?devices?.items.find(item=>item.binding_id===devices.selected):undefined;
  const [registration,setRegistration]=useState<{key:string;status:StartStatus}>();
  const queuedScope = !managed && !suspended && (!flow||settingsReady) && (canExecute??canCreate) && task?.state === 'QUEUED'
    && task.brand_id === brandId && task.application_id === applicationId
    ? pilotScope(brandId, applicationId, task.task_id)
    : null;
  const statusKey=bape && !suspended && (canExecute??canCreate) && task?.execution_id && (task.state==='QUEUED'||task.state==='SCHEDULED')
    ?JSON.stringify([storageKey,task.task_id,task.execution_id]):null;
  const status=registration?.key===statusKey?registration.status:undefined;
  const needsStatus=bape && Boolean(task?.execution_id);
  const launchCheck=queuedScope && (!needsStatus || status==='MANUAL')
    ? JSON.stringify([storageKey, queuedScope.task_id,task?.execution_id]):null;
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
    if((flow||expectedExecution||managed)&&data?.employee_id!==employeeId||id&&expectedExecution&&data.execution_id!==expectedExecution||!referenceId(data?.task_id)||data.brand_id!==brandId||data.application_id!==applicationId||(openTask&&openTask!==data.task_id)||(id&&id!==data.task_id)) {
      throw new Error('返回任务与当前品牌或应用不符。');
    }
    return data;
  }
  useEffect(()=>{
    const controller=new AbortController();
    if (!canCreate||openTask) return;
    setShopError('');setShops([]);setShop('');
    request(p4Prefix+'/pilot-shops'+query,'GET',undefined,{},controller.signal).then(r=>r.json()).then(data=>{
      if(controller.signal.aborted)return;
      if(!Array.isArray(data.items)||(managed&&data.items.some((s:Shop&{brand_id?:string;application_id?:string;tool?:string})=>!s||!referenceId(s.shop_id)||(s.brand_id!==undefined&&s.brand_id!==brandId)||(s.application_id!==undefined&&s.application_id!==applicationId)||(s.tool!==undefined&&s.tool!==(nespresso?'nespresso':'aape'))))) throw new Error('店铺响应无效。');
      if(managed&&!data.items.length)throw Error('该品牌还没有登记可用店铺。');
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
    setTask(null);setRegistration(undefined);setMessage('');if(openTask)setSection('history');
    if(!id) return;
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    async function load(){
      try {
        const current=verify(await (await request(taskPath+'/'+pathId(id!), 'GET',undefined,{},controller.signal)).json(),id);
        if(controller.signal.aborted)return;
        setTask(current);
        if(pending.has(current.state)||(bape||managed)&&current.state==='SCHEDULED')timer=setTimeout(load,4000);
      }catch(error){if(!controller.signal.aborted)setMessage((error as Error).message);}
    }
    void load();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[readTask,intent?.task,taskPath,query,openTask,expectedExecution,employeeId]);

  useEffect(()=>{
    setPortableReady(null);
    if(!launchCheck) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    coreRequest<{ portable_review_available?: unknown }>('/automation/my-review-resources'+query,{signal})
      .then(data=>{
        if(!signal.aborted && data?.portable_review_available === true) setPortableReady(launchCheck);
      })
      .catch(()=>{ /* Task status and the existing employee tooling remain available. */ });
    return ()=>controller.abort();
  },[launchCheck,query]);

  function input(){
    if(!file||!shop)throw new Error('请选择店铺和 Excel 文件。');
    const data=new FormData();
    Object.entries({...scope,shop_id:shop,file}).forEach(([key,value])=>data.set(key,value));
    return {file,data};
  }
  async function inspect(sheet?:string,header?:number){
    const selection=digests.current;
    if(suspended||submission.current)return;const controller=new AbortController();submission.current=controller;
    setBusy(true);setMessage('');
    try{
      const {file,data}=input();
      if(nespresso){
        if(sheet){data.set('sheet',sheet);data.set('header_row',String(header));}
        const response=await request(p4Prefix+'/nespresso/inspection','POST',data,{},controller.signal);
        const inspected=await response.json();
        if(controller.signal.aborted)return;
        const selected:NespressoPreview=sheet?inspected:inspected.selected;
        if(!selected?.columns?.length||!selected.preview?.length||!file||inspected.sha256!==await bapeFileDigest(file)
          ||(sheet&&(selected.name!==sheet||selected.headerRow!==header))||(!sheet&&!inspected.sheets?.some((s:{name:string})=>s.name===selected.name)))
          throw Error('表头预览和原文件不一致，请重新选择原表。');
        if(!controller.signal.aborted&&selection===digests.current)setInspection(sheet?{...inspection!,selected}:inspected);
        return;
      }
      const [value,sha256]=await Promise.all([
        request(taskPath+'/inspection','POST',data,{},controller.signal).then(r=>r.json()),
        bapeFileDigest(file)
      ]);
      if(controller.signal.aborted||selection!==digests.current)return;
      if(value.sha256!==sha256)throw Error('预览与所选文件不符，请重新选择目标价表并预览。');
      if(!value.sheets?.length)throw new Error('没有可用工作表。');
      setPreview({sheets:value.sheets,sha256,file,scope:digestScope});
    }catch(error){if(!controller.signal.aborted&&selection===digests.current)setMessage((error as Error).message);}finally{if(submission.current===controller){submission.current=null;setBusy(false);}}
  }
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();if(suspended||submission.current)return;const controller=new AbortController();submission.current=controller;setBusy(true);setMessage('');setReadTask('');
    const selection=digests.current;
    let submitted:PilotTask|undefined;
    let checkingDevice=Boolean(selected);
    try{
      if(flow&&intent?.task&&settingsReady){setSection('history');return;}
      const {file,data}=input();
      const fields=new FormData(event.currentTarget);
      if(selected){
        const fresh=await onlineReviewComputers(employeeId,AbortSignal.any([controller.signal,AbortSignal.timeout(10000)]))
          .catch(()=>{throw Error('无法核实指定电脑，尚未创建任务。请刷新电脑列表。');});
        if(!fresh.some(row=>row.binding_id===selected.binding_id && row.resource_id===selected.resource_id &&
          row.resource_generation===selected.resource_generation && row.bape_ready===true && Date.parse(row.expires_at)>due))
          throw Error('指定电脑已离线、配置变化或授权到期，尚未创建任务。请刷新电脑列表后重新选择。');
      }
      controller.signal.throwIfAborted();
      if(nespresso&&(!inspection||inspection.sha256!==await bapeFileDigest(file)||selection!==digests.current)){
        setMessage('请先预览当前店铺的报名价表。');
        return;
      }
      if((bape||aape)&&(!preview||!preview.sheets.some(sheet=>sheet.name===fields.get('sheet'))||
          preview.sha256!==await bapeFileDigest(file)||selection!==digests.current)){
        setMessage('请重新预览当前店铺的目标价表并确认映射。');
        return;
      }
      controller.signal.throwIfAborted();
      checkingDevice=false;
      let key=intent?.key||crypto.randomUUID();
      if(!(bape||managed)||!flow)save({key,task:intent?.task});
      let created:PilotTask;
      if(bape||managed){
        if(nespresso&&inspection){
          data.set('parameters',JSON.stringify(parameters(fields,inspection)));
        }else{
        if(!preview)throw new Error('请先预览并确认表头映射。');
        data.set('mapping',JSON.stringify({sheet:fields.get('sheet'),header_row:Number(fields.get('header')),
          code_column:Number(fields.get('code')),price_column:Number(fields.get('price')),grain:fields.get('grain'),
          ...(fields.get('product') ? {product_column:Number(fields.get('product'))} : {})}));
        }
        const create=async(originalKey:string)=>{
          key=originalKey;
          if(flow)save({key});
          return verify(await (await request(nespresso?p4Prefix+'/nespresso/tasks':taskPath,'POST',data,{'Idempotency-Key':key},controller.signal)).json());
        };
        created=flow?await prepareReviewTask({employee_id:employeeId,...scope,shop_id:shop},{sha256:await bapeFileDigest(file),mapping:data.get(nespresso?'parameters':'mapping')},flow,create,controller.signal,Boolean(selected),intent??undefined):await create(key);
        submitted=created;setTask(created);
        if(flow){
          save({key,task:created.task_id});
          const reviewScope={employee_id:employeeId,...scope,shop_id:shop};
          created=await confirmReviewTask(reviewScope,created,controller.signal);
          controller.signal.throwIfAborted();
          setConfirmedExecution(executionKey(created));
          if(selected){
            const execution=created.execution_id;
            try{
              if(!referenceId(execution)||!['QUEUED','SCHEDULED'].includes(created.state))throw Error();
              if(Date.parse(selected.expires_at)<=due)throw Error();
              await registerBapeStart(reviewScope,selected,created,AbortSignal.any([controller.signal,AbortSignal.timeout(15000)]));
            }catch{
              controller.signal.throwIfAborted();
              setTask(created);save({key,task:created.task_id});setSection('history');setListingRevision(n=>n+1);
              return;
            }
          }
          if(!managed&&!controller.signal.aborted)flow.onSubmitted?.();
        }
      }else{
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
    }catch(error){if(controller.signal.aborted)return;if(error instanceof BapeMappingRejected){
        if(flow||!intent){save(null);setMessage(error.message);}
        else setMessage('原提交结果尚未确认，请到任务记录核对。');
        return;
      }
      if(error instanceof ReviewServiceUnavailable){setMessage(error.message+'提交结果待确认，请保留原表并核对任务记录，勿重复发起。');return;}
      if(submitted&&error instanceof TaskStepNotApplied)setSettingError({execution:executionKey(submitted),step:error.step});if(checkingDevice){setMessage((error as Error).message);return;}setMessage((error as Error).message+' 请先到任务记录核对。需要重试时，保留原表和映射，点击「继续本次提交」。');}finally{if(submission.current===controller){submission.current=null;setBusy(false);}}
  }
  async function download(value:PilotFile){
    if(!task||suspended||submission.current)return;
    const controller=new AbortController();submission.current=controller;setBusy(true);setMessage('');
    try{
      const path=p4Prefix+'/tasks/'+pathId(task.task_id)+'/files/'+pathId(value.file_id);
      const ticket=await (await request(path+'/access-authorizations','POST',undefined,{},controller.signal)).json();
      if(!referenceId(ticket?.authorization_id)||(ticket.file_id!==undefined&&ticket.file_id!==value.file_id))throw new Error('文件授权回执无效。');
      const authorized=new URLSearchParams({authorization_id:ticket.authorization_id});
      const response=await request(path+'?'+authorized,'GET',undefined,{},controller.signal);
      const link=document.createElement('a');
      const blob=await response.blob();if(controller.signal.aborted)return;link.href=URL.createObjectURL(blob);link.download=value.name;
      link.click();setTimeout(()=>URL.revokeObjectURL(link.href),30000);
    }catch(error){if(!controller.signal.aborted)setMessage((error as Error).message);}finally{if(submission.current===controller){submission.current=null;setBusy(false);}}
  }
  async function retryArchive(){
    if(!task||suspended||submission.current)return;
    const controller=new AbortController();submission.current=controller;setBusy(true);setMessage('');
    try{
      const id=task.task_id;
      const response=await request(retryPrefix+'/tasks/'+pathId(id)+'/archive/retry','POST',undefined,{},controller.signal);
      const current=verify(await response.json(),id);if(!controller.signal.aborted){setTask(current);setListingRevision(n=>n+1);}
    }catch(error){if(!controller.signal.aborted)setMessage((error as Error).message);}finally{if(submission.current===controller){submission.current=null;setBusy(false);}}
  }
  const launchScope = !busy && launchCheck && portableReady === launchCheck ? queuedScope : null;
  const archivePending=task?.file_archive?.inputs?.state==='PENDING'||task?.file_archive?.output?.state==='PENDING';
  const files=[...(task?.file_archive?.inputs?.files||[]),...(task?.file_archive?.output?.files||[])];
  return <section className={"biore-review pilot-workspace"+(bape||managed?" three-brand-review":"")} aria-label={nespresso?'雀巢报名价格复查':aape?'AAPE 价格核验':bape?'BAPE 价格核验':'活动复查'}>
    {canCreate ? null : <p>你可以查看已有任务和结果。发起新任务需要此品牌的执行权限。</p>}
    {!openTask&&<div className="pilot-navigation">
      <div className="pilot-switch" role="group" aria-label="任务视图" onKeyDown={event=>{
        if(!canCreate||!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
        event.preventDefault();
        const next=event.key==='Home'?'create':event.key==='End'?'history':section==='create'?'history':'create';
        setSection(next);
        event.currentTarget.querySelector<HTMLButtonElement>('[aria-controls="pilot-'+next+'"]')?.focus();
      }}>
        {canCreate&&<button type="button" aria-controls="pilot-create" aria-pressed={section==='create'} onClick={()=>setSection('create')}>新建任务</button>}
        <button type="button" aria-controls="pilot-history" aria-pressed={section==='history'} onClick={()=>setSection('history')}>任务记录</button>
      </div>
    </div>}
    {flow&&!openTask&&task&&!settingsReady&&<button className="dw-button" disabled={busy} onClick={async()=>{if(suspended||submission.current)return;const controller=new AbortController();submission.current=controller;setBusy(true);try{const scope={employee_id:employeeId,brand_id:brandId,application_id:applicationId,shop_id:task.shop_id};if(failedSetting)await renewReviewSetting(scope,task.task_id,failedSetting,controller.signal);const current=await confirmReviewTask(scope,task,controller.signal);if(!controller.signal.aborted){setTask(current);setConfirmedExecution(executionKey(current));setSettingError(undefined);if(!managed)flow.onSubmitted?.();}}catch(e){if(controller.signal.aborted)return;if(e instanceof TaskStepNotApplied)setSettingError({execution:executionKey(task),step:e.step});setMessage((e as Error).message);}finally{if(submission.current===controller){submission.current=null;setBusy(false);}}}}>{failedSetting?'重新保存任务设置':'核对并继续原任务'}</button>}
    {canCreate&&!openTask&&<form id="pilot-create" className="pilot-form" hidden={section!=='create'} onSubmit={submit}>
      <h3>{nespresso?'雀巢 Nespresso · 导入报名价表':aape?'AAPE · 导入目标价表':bape?'导入目标价表':'导入复查原表'}</h3>
      <label>店铺<select disabled={busy} value={shop} onChange={event=>{setShop(event.target.value);invalidatePreview();}} required>
        <option value="">选择已登记店铺</option>{shops.map(item=><option key={item.shop_id} value={item.shop_id}>{item.label||item.shop_id}</option>)}
      </select></label>
      {shopError&&<div className="pilot-feedback" role="status">店铺未能读取。{shopError}
        <button type="button" onClick={()=>refreshShops(n=>n+1)}>重新读取店铺</button></div>}
      <label>{nespresso?'报名价表':aape||bape?'目标价表':'复查原表'}<input type="file" disabled={busy} accept=".xlsx" onChange={event=>{setFile(event.target.files?.[0]||null);invalidatePreview();}} required/></label>
      {nespresso ? (inspection?<NespressoMapping inspection={inspection} busy={busy} refresh={inspect}/>:<button type="button" className="pilot-primary" disabled={busy||!file||!shop} onClick={()=>void inspect()}>预览报名价表</button>) : aape||bape?<>{!preview&&<button className="pilot-primary" type="button" onClick={()=>void inspect()} disabled={busy||!file||!shop}>{busy?'正在读取表头…':'预览表头'}</button>}
        {preview&&<><p>请对照原表，确认商品编码和目标价所在的列。</p><fieldset disabled={busy} style={{border:0,padding:0,margin:0}}><BapeMapping inspection={preview}/></fieldset></>}</>:<>
        <label>活动编号<input name="activity_id" pattern="P[0-9]+" required/></label>
        <label>复查工作表（多表用逗号分隔）<input name="sheets" required/></label>
      </>}
      {canChoose&&<fieldset disabled={busy} className="dw-task-scope"><legend>原环境 · 价格采集</legend>
        {!devices?<p role="status">正在核对本人已连接的电脑…</p>:<>
          {devices.items.length?<label>执行方式<select value={devices.selected} onChange={event=>setDevices({...devices,selected:event.target.value})}>
            <option value="">创建后从任务详情手动打开原程序</option>
            {devices.items.map(item=><option key={item.binding_id} value={item.binding_id}>{item.device_name}（{item.binding_id.slice(-6)}）</option>)}
          </select></label>:<p>{devices.error?'暂时无法核对执行电脑。':'暂无已配置 BAPE 且授权时间足够的在线电脑。'}可先创建，再从任务详情手动打开原程序。</p>}
          {selected&&<p>确认创建后，仅本次核验将在指定电脑{due?'到点':'立即'}自动执行。请保持电脑在线并开启后台接收。</p>}
          <button type="button" onClick={()=>refreshDevices(n=>n+1)}>刷新电脑列表</button>
        </>}
      </fieldset>}
      {(nespresso?inspection:!(bape||aape)||preview)&&!(flow&&intent?.task&&settingsReady)&&<button className="pilot-primary" type="submit" disabled={busy||!shop||!file||Boolean(task?.task_id===intent?.task&&task&&pending.has(task.state))}>
        {intent?'继续本次提交':nespresso?'确认并发起报名价格复查':aape||bape?'发起价格核验':'发起活动复查'}
      </button>}
      {intent&&<button type="button" disabled={busy} onClick={()=>{save(null);setTask(null);setConfirmedExecution(undefined);setSettingError(undefined);setReadTask('');setMessage('已清空当前表单的任务关联。');}}>开始新任务</button>}
    </form>}
    <div id="pilot-history" className="pilot-history" hidden={section!=='history'}>
    <h3>{openTask?'任务详情':'任务记录'}</h3>
    {!openTask&&<><form className="pilot-lookup" onSubmit={event=>{event.preventDefault();if(referenceId(lookup)){setTask(null);setReadTask(lookup);}}}>
      <label>查询已有任务<input value={lookup} onChange={event=>setLookup(event.target.value)} required/></label>
      <button type="submit">查看任务</button>
    </form>
    {listError&&<div role="status" className="pilot-feedback">任务记录未能读取。{listError}
      <button type="button" onClick={()=>setListingRevision(n=>n+1)}>重新读取记录</button></div>}
    {recent.length>0&&<ul aria-label="我的任务">{recent.map(item=><li key={item.task_id}>
      <button type="button" onClick={()=>{setTask(null);setReadTask(item.task_id);}}>{item.task_id} · {stateLabel[item.state]||item.state}</button>
    </li>)}</ul>}</>}
    {task&&<div>
      <p>任务 {task.task_id} · {stateLabel[task.state]||task.state}</p>
      {bape && task.state==='WAITING_FOR_USER' && <p role="status">请在员工机打开的智慧商城窗口登录。确认店铺后将自动继续本次核验。</p>}
      {bape && task.failure_reason==='BAPE_NO_EXPORT' && <p role="status">采集在导出前停止，未生成核价结论。{task.state==='FAILED'?'请核对店铺和登录状态。':'正在核实店铺占用，请勿重复发起。'}</p>}
      {statusKey&&<p role="status">{status?startLabels[status]:'正在核对执行授权…'}</p>}
      {managed && !suspended && (!flow||settingsReady) && (canExecute??canCreate) && task.execution_id &&
        ['QUEUED','SCHEDULED'].includes(task.state) && <ReviewComputerStart key={task.execution_id}
          employee={employeeId} brand={brandId} app={applicationId} task={task.task_id} execution={task.execution_id}
          scheduled={task.state==='SCHEDULED'} onApproved={flow?.onSubmitted}/>}
      {bape&&!suspended&&<ReviewRecovery task={task}/>}
      {launchScope && <OriginalReviewEntry action={bape?'手动采集价格':'手动执行任务'}>
        <a href={pilotLaunchUrl(launchScope)}>{bape?'打开员工端采集价格':'打开员工端执行任务'}</a>
        <p>请在原电脑上操作。若程序未打开，请核对任务状态，勿重复提交。</p>
      </OriginalReviewEntry>}
      {nespresso&&task.result?.counts&&<dl>{Object.entries(task.result.counts).map(([label,n])=><div key={label}><dt>{label}</dt><dd>{n}</dd></div>)}</dl>}
      {(aape||bape)&&task.result&&<dl>
        <dt>价格一致</dt><dd>{task.result.matched_skus??'待核对'}</dd>
        <dt>价格不一致</dt><dd>{task.result.different_skus??'待核对'}</dd>
        <dt>核验异常项</dt><dd>{task.result.issues??'待核对'}</dd>
      </dl>}
      {task.review_outcome&&<p>结果 {{PASS:'通过',FAIL:'有差异',UNKNOWN:'核验不完整'}[task.review_outcome]||task.review_outcome}</p>}
      {task.file_archive?.state&&<p>归档 {task.file_archive.state==='VERIFIED'?'已核验':'待回执'}</p>}
      {(canExecute??canCreate)&&archivePending&&<button type="button" disabled={busy} onClick={()=>void retryArchive()}>补交未确认的文件</button>}
      {files.filter(value=>referenceId(value.file_id)).map(value=><button key={value.file_id} onClick={()=>void download(value)}>下载 {value.name}</button>)}
    </div>}
    </div>
    {(message||(bape||managed)&&busy)&&<p role="status" className="pilot-feedback">{message||`正在读取或提交… 已等待 ${waitingSeconds} 秒`}</p>}
  </section>;
}
