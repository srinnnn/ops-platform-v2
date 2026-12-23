import {approveBapeBrowser,BapeBrowserBlocked,checkBapeBrowser,isBapeStore,originalBrowser,useBapeBrowser} from './BapeBrowser';
import ReviewContinue from './ReviewContinue';
import ReviewRecovery from './ReviewRecovery';
import BapeRecovery,{type ArchiveCheck} from './BapeRecovery';
import './three-brand-review.css';
import {useReviewComputer} from './ReviewComputerChoice';
import {TaskStepNotApplied} from '../api/taskStepFailure';
import {prepareReviewTask,confirmReviewTask,archiveLegacyBape,BapeOriginalSubmission,BapeComputerUnavailable,BapeMappingRejected,BapeMappingNotCreated,readReviewSubmission,reviewSettingsConfirmed,ReviewNoticeCorrection,type InterruptedDispatch,type ReviewFlow,type ReviewTask} from './reviewTaskSubmission';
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
type PilotFile = {file_id:string; name:string;sha256?:string};
type ExportSnapshot={
  export_id:string;exported_at:string;observed_at:string;on_sale_delta:number;sku_delta:number;
  changed_items_verified:boolean;catalog_products:number;catalog_skus:number;
};
type PilotTask = ReviewTask & {
  task_id:string; brand_id:string; application_id:string; shop_id:string;
  tool?:string;operation?:string;capture_sha256?:string;execution_state?:string;
  result_receipt?:{result_id:string;task_id:string;execution_id:string;result_sha256:string};
  review_result?:{producer:string;outcome:string;complete:boolean;result_sha256:string;capture_sha256:string;standard_sha256:string};
  state:string; failure_reason?:string; bape_rejection_reason?:string; review_outcome?:string; result?:{counts?:Record<string,number>;matched_skus?:number;different_skus?:number;issues?:number;verification_result?:string;output_sha256?:string;export_snapshot?:ExportSnapshot};
  file_archive?:{state?:string; inputs?:{state?:string;files?:PilotFile[]}; output?:{state?:string;files?:PilotFile[]}};
};
type Preview = BapeInspection;
type Intent = {key:string; task?:string;browser?:string};
const startLabels={
  MANUAL:'尚未登记自动执行。',AUTO:'已登记自动执行，请保持指定电脑在线。',AUTHORIZED:'已授权本机执行，等待员工机领取。',
  STORE_BUSY:'同店有任务占用，正在排队，请保持员工机运行。',EXPIRED:'本次授权已过期，请联系管理员核对原任务。',
  UNAVAILABLE:'暂时无法核实执行授权，请核对原电脑和登录状态。'
};
type StartStatus=keyof typeof startLabels;
const pending = new Set(['WAITING_LOGIN','QUEUED','CLAIMED','RUNNING','WAITING_FOR_USER','AUTH_EXPIRED','UPLOAD_PENDING','VALIDATING','ARCHIVE_PENDING','UNKNOWN','CLEANUP_PENDING','CANCEL_REQUESTED','OUTCOME_UNKNOWN']);
const stateLabel: Record<string,string> = {
  CLEANUP_PENDING:'等待清理',CANCEL_REQUESTED:'正在取消',QUARANTINED:'已暂停接单',
  PREPARED:'等待确认执行设置',SCHEDULED:'已排期',EXPIRED:'已过期',OUTCOME_UNKNOWN:'执行结果待确认',
  QUEUED:'等待员工端',CLAIMED:'员工端已领取',RUNNING:'正在执行',WAITING_FOR_USER:'等待员工操作',
  AUTH_EXPIRED:'等待重新登录',UPLOAD_PENDING:'正在交付文件',VALIDATING:'正在校验结果',ARCHIVE_PENDING:'结果已收到，待归档',
  COMPLETED:'已完成',INCOMPLETE:'核验不完整',SUCCEEDED:'已完成',FAILED:'失败',UNKNOWN:'待核对执行结果',CANCELLED:'已取消',
};
const browserStart:Record<StartStatus,string>={
  MANUAL:'本单尚未交给浏览器，请在原浏览器核对授权。',AUTO:'已登记本次核验，等待插件接单。请保持中台和智慧商城页面打开。',
  AUTHORIZED:'已授权本单采集，正在等待插件接单。',STORE_BUSY:'同店有任务正在执行，本单正在排队，无需重复提交。',
  EXPIRED:'本单授权已过期，请核对任务记录。',UNAVAILABLE:'暂时无法核实授权，正在核对原任务，请勿重复提交。'
};
const browserState:Record<string,string>={...stateLabel,WAITING_LOGIN:'等待登录',QUEUED:'等待插件接单',CLAIMED:'插件已接单',WAITING_FOR_USER:'等待本人核对',
  RUNNING:'正在采集并核验价格',COMPLETED:'已执行',EXPIRED:'已过期'};
function taskLabel(task:PilotTask) {
  return (task.export_confirmed===true?browserState:stateLabel)[task.state]??'状态待核实';
}
function validSnapshot(snapshot?:ExportSnapshot) {
  const dated=(value:string)=>typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value);
  return !!snapshot&&typeof snapshot.export_id==='string'&&/^[1-9]\d*$/.test(snapshot.export_id)&&
    dated(snapshot.exported_at)&&dated(snapshot.observed_at)&&Date.parse(snapshot.observed_at)>Date.parse(snapshot.exported_at)&&
    snapshot.changed_items_verified===false&&Number.isSafeInteger(snapshot.on_sale_delta)&&Number.isSafeInteger(snapshot.sku_delta)&&
    Number.isSafeInteger(snapshot.catalog_products)&&snapshot.catalog_products>0&&Number.isSafeInteger(snapshot.catalog_skus)&&snapshot.catalog_skus>0;
}
function SnapshotSummary({snapshot:s}:{snapshot:ExportSnapshot}){
  const clock=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',dateStyle:'short',timeStyle:'medium',hourCycle:'h23'});
  const delta=(n:number,unit:string)=>n===0?'总数不变':(n>0?'净增 ':'净减 ')+Math.abs(n)+unit;
  return <>
    <p>本次核价以北京时间 {clock.format(Date.parse(s.exported_at))} 的原始导出文件（编号 {s.export_id}）为准，共 {s.catalog_products} 件商品、{s.catalog_skus} 个规格。</p>
    <p>北京时间 {clock.format(Date.parse(s.observed_at))} 复核时，较导出时在售商品{delta(s.on_sale_delta,' 件')}，规格{delta(s.sku_delta,' 个')}。具体变动未核实，当前全店价格尚未确认。</p>
  </>;
}
function browserReportReady(task:PilotTask,requiresSnapshot=false) {
  const archive=task.file_archive,input=archive?.inputs,output=archive?.output,result=task.result;
  const receipt=task.result_receipt,fact=task.review_result;
  const hash=(s?:string)=>!!s&&/^[a-f0-9]{64}$/.test(s);
  if(!['COMPLETED','INCOMPLETE'].includes(task.state)||!result||!hash(task.capture_sha256)||
    (requiresSnapshot||Object.hasOwn(result,'export_snapshot'))&&(!validSnapshot(result.export_snapshot)||task.execution_state!=='EXECUTION_COMPLETED')||
    !referenceId(task.execution_id)||receipt?.task_id!==task.task_id||receipt.execution_id!==task.execution_id||receipt.result_id!==task.task_id||
    fact?.producer!=='FUNCTIONS'||fact.outcome!==task.review_outcome||fact.complete!==(task.state==='COMPLETED')||
    fact.capture_sha256!==task.capture_sha256||fact.standard_sha256!==task.standard_sha256||
    !hash(fact.result_sha256)||receipt.result_sha256!==fact.result_sha256||
    archive?.state!=='VERIFIED'||input?.state!=='VERIFIED'||output?.state!=='VERIFIED'||
    input.files?.length!==1||output.files?.length!==1||!referenceId(input.files[0].file_id)||!referenceId(output.files[0].file_id)||
    !hash(task.standard_sha256)||input.files[0].sha256!==task.standard_sha256||!hash(result.output_sha256)||output.files[0].sha256!==result.output_sha256)return false;
  if(result.verification_result==='INCOMPLETE')return task.state==='INCOMPLETE'&&task.review_outcome==='UNKNOWN';
  return task.state==='COMPLETED'&&result.issues===0&&(
    result.verification_result==='PASS'&&task.review_outcome==='PASS'&&result.different_skus===0&&Number(result.matched_skus)>0||
    result.verification_result==='DIFFERENCES'&&task.review_outcome==='FAIL'&&Number(result.different_skus)>0);
}
class TemporaryBapeReadError extends Error {}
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
    if(method==='GET'&&url.startsWith(bapeTaskPath+'/')&&[502,503,504].includes(response.status))
      throw new TemporaryBapeReadError('暂时无法读取原任务。');
    if(response.status===503||detail==='CORE_REQUEST_REJECTED') throw new Error('暂时无法连接中台服务。');
    if(url===bapeTaskPath&&method==='POST'&&response.status===422&&detail==='BAPE_MAPPING_REJECTED_BEFORE_CREATE')
      throw new BapeMappingNotCreated('表头或选列未通过核验，本次未创建任务。已保留文件，请核对表头行和列名，确保至少一行同时有编码和目标价，再重新提交。');
    if(url===bapeTaskPath&&method==='POST'&&response.status===422&&detail==='BAPE_INVALID_FIELD_MAPPING')
      throw new BapeMappingRejected('表头或选列未通过核验。请核对表头行，确保编码、目标价和辅助列都有列名且互不重复。已保留文件和选择，请先在任务记录核对是否已创建，勿重复提交。');
    if(url.startsWith(p4Prefix+'/bape/price-verifications')){
      if(detail==='BAPE_EXPORT_CONFIRMATION_REQUIRED')throw Error('中台未能核实本次全量导出确认，请核对原任务。');
      if(response.status===422)throw Error('请使用可正常打开的 Excel 目标价表，核对工作表和表头。');
      if(response.status===413)throw Error('目标价表超过上传限制，请核对文件大小。');
      throw Error('暂时无法核实本次核价请求，请查看原任务。');
    }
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
  const [archiveCheck,setArchiveCheck]=useState<ArchiveCheck>();
  const snapshotExecution=useRef<string|undefined>(undefined);
  useLayoutEffect(()=>{
    if(archiveCheck?.snapshot)snapshotExecution.current=archiveCheck.execution_id;
  },[archiveCheck]);
  const settingsReady=Boolean(task&&task.task_id===confirmedTask);
  const [feedback,setMessage]=useState<string|{taskId:string;approvalHint:string}>('');
  const [section,setSection]=useState<'create'|'history'>(canCreate&&!openTask?'create':'history');
  const [shopError,setShopError]=useState('');
  const [listError,setListError]=useState('');
  const [shopRevision,refreshShops]=useState(0);
  const [busy,setBusy]=useState(false);
  const [intent,setIntent]=useState<Intent|null>(()=>openTask?null:JSON.parse(sessionStorage.getItem(storageKey)||'null'));
  const [interruptedDispatch,setInterruptedDispatch]=useState<InterruptedDispatch>();
  const browserForm=Boolean(flow&&!openTask&&isBapeStore(brandId,applicationId,shop));
  const browserTask=bape&&task?.export_confirmed===true;
  const due=flow?.plannedTime?Date.parse(flow.plannedTime):0;
  const canUseBrowser=browserForm&&canCreate&&canExecute!==false&&!suspended&&!!preview&&!intent?.task&&shops.some(item=>item.shop_id===shop);
  const browser=useBapeBrowser(employeeId,due,{enabled:canUseBrowser,busy,suspended,pinned:intent?.browser});
  const device=useReviewComputer({employee_id:employeeId,...scope,shop_id:shop},'price_review',
    Boolean(!browserForm&&flow&&bape&&canCreate&&canExecute!==false&&!confirmedTask&&!openTask&&!suspended&&preview&&shops.some(item=>item.shop_id===shop)),flow?.plannedTime,busy);
  const [waitingSeconds,setWaitingSeconds]=useState(0);
  useEffect(()=>{if(!bape||!busy)return;const start=Date.now();setWaitingSeconds(0);const timer=setInterval(()=>setWaitingSeconds(Math.floor((Date.now()-start)/1000)),1000);return()=>clearInterval(timer);},[bape,busy]);
  const [lookup,setLookup]=useState('');
  const [readTask,setReadTask]=useState(referenceId(openTask) ? openTask : '');
  const [recent,setRecent]=useState<PilotTask[]>([]);
  const [listingRevision,setListingRevision]=useState(0);
  const [portableReady,setPortableReady]=useState<string|null>(null);
  const [portableIssue,setPortableIssue]=useState<{key:string;message:string}>();
  const [portableRevision,refreshPortable]=useState(0);
  const [registration,setRegistration]=useState<{key:string;status:StartStatus;browserReady:boolean}>();
  const queuedScope = !suspended && (!flow||settingsReady) && (canExecute??canCreate) && task?.state === 'QUEUED'
    && task.brand_id === brandId && task.application_id === applicationId
    ? pilotScope(brandId, applicationId, task.task_id)
    : null;
  const statusKey=bape && !suspended && (canExecute??canCreate) && task?.execution_id && (task.state==='QUEUED'||task.state==='SCHEDULED')
    ?JSON.stringify([storageKey,task.task_id,task.execution_id]):null;
  const status=registration?.key===statusKey?registration.status:undefined;
  const needsStatus=bape && Boolean(task?.execution_id);
  const launchCheck=queuedScope && !browserTask && (!needsStatus || status==='MANUAL')
    ? JSON.stringify([storageKey, queuedScope.task_id,task?.execution_id,portableRevision]):null;
  useEffect(()=>{
    if(!statusKey||!task?.execution_id||busy){setRegistration(undefined);return;}
    const {execution_id,task_id}=task;
    const key=statusKey;
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    async function checkStart(){
      const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(10000)]);
      let browserReady=false;
      let status:StartStatus='UNAVAILABLE';
      try{
        const value=await coreRequest<{task_id:string;execution_id:string;start_status:StartStatus;chrome_bape_price?:boolean}>(
          '/automation/my-review-starts/'+pathId(execution_id),{signal});
        if(value?.task_id===task_id&&value.execution_id===execution_id&&
          typeof value.start_status==='string'&&Object.hasOwn(startLabels,value.start_status)){
          status=value.start_status;
          browserReady=status==='MANUAL'&&value.chrome_bape_price===true;
        }
      }catch{/* An unknown approval cannot enable manual launch. */}
      if(controller.signal.aborted)return;
      setRegistration({key,status,browserReady});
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
    if(bape&&data.result&&Object.hasOwn(data.result,'export_snapshot')&&data.export_confirmed!==true)
      throw Error('原文件与本单的导出确认不符，暂时不能确认核价结果。');
    if(data.export_confirmed===true&&(!isBapeStore(brandId,applicationId,data.shop_id)||data.employee_id!==employeeId||
      data.tool!=='bape'||data.operation!=='price_review'))throw Error('本次导出与本人、店铺或核价任务不符。');
    return data;
  }
  useEffect(()=>{
    const controller=new AbortController();
    if (!canCreate||openTask) return;
    setShopError('');
    request(p4Prefix+'/pilot-shops'+query,'GET',undefined,{},controller.signal).then(r=>r.json()).then(data=>{
      if(controller.signal.aborted)return;
      if(!Array.isArray(data.items)||bape&&data.items.some((s:Shop&{brand_id?:string;application_id?:string;tool?:string})=>
        !s||!referenceId(s.shop_id)||(s.brand_id!==undefined&&s.brand_id!==brandId)||
        (s.application_id!==undefined&&s.application_id!==applicationId)||(s.tool!==undefined&&s.tool!=='bape')))throw new Error('店铺响应无效。');
      if(bape&&!data.items.length)throw Error('该品牌还没有登记可用店铺。');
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
  const pauseBrowserRead=Boolean((busy||suspended)&&intent?.browser&&!readTask);
  const rechecking=interruptedDispatch&&browserForm&&canCreate&&canExecute!==false&&!suspended&&!readTask&&
    intent?.key===interruptedDispatch.journal.key&&intent.task===interruptedDispatch.journal.task_id&&
    intent.browser===interruptedDispatch.journal.bapeBrowser?interruptedDispatch:undefined;
  useEffect(()=>{
    if(pauseBrowserRead)return;
    const id=openTask||readTask||intent?.task;
    let interrupted=false;
    setTask(null);setRegistration(undefined);if(!intent?.browser)setMessage('');if(openTask||intent?.browser&&intent.task)setSection('history');
    if(!id) return;
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    let remaining=5;
    async function load(){
      try {
        const current=verify(await (await request(taskPath+'/'+pathId(id!), 'GET',undefined,{},controller.signal)).json(),id);
        if(controller.signal.aborted)return;
        if(intent?.browser&&intent.task===id&&current.export_confirmed!==true)throw Error('尚未核实本单的全量导出确认。');
        if(current.export_confirmed){
          if(interrupted||!['SCHEDULED','QUEUED','PREPARED'].includes(current.state))setMessage('');
          setRecent(rows=>rows.map(row=>row.task_id===current.task_id?current:row));
        }
        if(browserForm&&current.employee_id===employeeId&&current.shop_id==='22'){
          await archiveLegacyBape(current,controller.signal);
          controller.signal.throwIfAborted();
        }
        interrupted=false;
        setTask(current);
        if(rechecking){
          // Core may still be reserving the execution when the first owner read returns.
          if(!current.execution_id&&!current.schedule_id&&!current.scheduled_for&&remaining>0&&
            (current.state==='UNKNOWN'&&!current.execution_rejection||current.state==='PREPARED'&&
              (!current.execution_rejection||current.execution_rejection.code==='NOT_SUBMITTED'))){
            remaining--;
            timer=setTimeout(load,4000);
            return;
          }
          setInterruptedDispatch(undefined);
          if(current.state==='QUEUED'&&referenceId(current.execution_id)&&current.standard_sha256===rechecking.sha256&&
            current.shop_id==='22'&&current.export_confirmed===true&&!current.schedule_id&&!current.scheduled_for&&
            !current.capture_sha256&&!current.result&&!submission.current)void continueQueued(current,rechecking);
          return;
        }
        const missingReport=current.export_confirmed&&openTask&&expectedExecution&&
          ['COMPLETED','INCOMPLETE'].includes(current.state)&&!browserReportReady(current,snapshotExecution.current===expectedExecution);
        if(pending.has(current.state)||bape&&current.state==='SCHEDULED'||missingReport)timer=setTimeout(load,4000);
      }catch(error){
        if(controller.signal.aborted)return;
        if((intent?.browser||bape&&openTask&&expectedExecution)&&(error instanceof TemporaryBapeReadError||error instanceof TypeError||error instanceof DOMException&&error.name==='TimeoutError')){
          interrupted=true;
          setMessage('连接暂时中断，正在重新读取原任务，请勿重复提交。');
          timer=setTimeout(load,4000);
        }else{
          if(rechecking)setInterruptedDispatch(undefined);
          setMessage((error as Error).message);
        }
      }
    }
    void load();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[readTask,intent?.task,intent?.browser,taskPath,query,openTask,expectedExecution,employeeId,pauseBrowserRead,rechecking]);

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
      const {data,file}=input();
      const value:Preview&{sha256?:string}=await (await request(taskPath+'/inspection','POST',data,{},controller.signal)).json();
      if(browserForm&&value.sha256!==await bapeFileDigest(file))throw Error('预览与所选文件不符，请重新选择目标价表并预览。');
      if(!value.sheets?.length)throw new Error('没有可用工作表。');
      if(!controller.signal.aborted)setPreview(value);
    }catch(error){if(!controller.signal.aborted)setMessage((error as Error).message);}finally{if(submission.current===controller){submission.current=null;setBusy(false);}}
  }
  const automatic=useRef<typeof digests.current|null>(null);
  useEffect(()=>{
    if(!browserForm||!file||preview||busy||suspended||automatic.current===digests.current)return;
    automatic.current=digests.current;
    void inspect();
  },[browserForm,file,preview,busy,suspended,digestScope]);

  async function handoff(current:PilotTask,signal:AbortSignal,recover=false) {
    if(current.export_confirmed===true){
      setSection('history');
      try{
        await approveBapeBrowser(current,employeeId,signal,recover);
      }catch(error){
        signal.throwIfAborted();
        setMessage({taskId:current.task_id,approvalHint:error instanceof BapeBrowserBlocked
          ? '任务已创建。'+error.message+'恢复后点击「核对并继续原任务」，请勿另建任务。'
          : '任务已创建。正在核对原浏览器授权，请勿另建任务。'});
        return;
      }
      signal.throwIfAborted();
      if(flow?.onSubmitted)sessionStorage.removeItem(storageKey);
    }
    if(!signal.aborted)flow?.onSubmitted?.();
  }
  async function resumeBrowser(current:PilotTask) {
    if(suspended||submission.current)return;
    const controller=new AbortController();
    submission.current=controller;setBusy(true);setMessage('');
    try{
      if(flow&&!settingsReady){
        const ready=await reviewSettingsConfirmed({employee_id:employeeId,...scope,shop_id:current.shop_id},current,controller.signal);
        controller.signal.throwIfAborted();
        if(!ready){setMessage('原任务设置尚未确认，请先核对任务记录，勿重复创建。');return;}
        setConfirmedTask(current.task_id);
      }
      await handoff(current,controller.signal,true);
    }catch{if(!controller.signal.aborted)setMessage('暂时无法核对原任务设置，请稍后继续原任务。');}
    finally{if(submission.current===controller){submission.current=null;setBusy(false);}}
  }
  async function continueQueued(current:PilotTask,attempt:InterruptedDispatch){
    const controller=new AbortController();
    submission.current=controller;setBusy(true);setMessage('');
    try{
      await checkBapeBrowser(employeeId,0,attempt.journal.bapeBrowser!,AbortSignal.any([controller.signal,AbortSignal.timeout(10000)]));
      const verified=await confirmReviewTask(attempt.journal.scope,current,controller.signal,undefined,undefined,attempt);
      controller.signal.throwIfAborted();
      setConfirmedTask(verified.task_id);setTask(verified);setListingRevision(n=>n+1);
      await handoff(verified,controller.signal,true);
    }catch(error){
      if(controller.signal.aborted)return;
      if(error instanceof TaskStepNotApplied)setFailedSetting(error.step);
      setMessage((error as Error).message);
    }finally{if(submission.current===controller){submission.current=null;setBusy(false);}}
  }
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();if(suspended||submission.current)return;
    if(flow&&intent?.task&&intent.task===confirmedTask){setSection('history');return;}
    if(bape&&rejectedMapping){setSection('history');setListingRevision(n=>n+1);return;}
    const controller=new AbortController();submission.current=controller;setBusy(true);setMessage('');setReadTask('');
    let dispatch:InterruptedDispatch|undefined;
    try{
      const {file,data}=input();
      const fields=new FormData(event.currentTarget);
      let key=intent?.key||crypto.randomUUID();
      let created:PilotTask;
      if(bape){
        if(!preview){setMessage('请先预览表头，确认商品编码和目标价。');return;}
        const {error,mapping}=readBapeMapping(preview,fields);
        if(!mapping){setMessage(error);return;}
        if(browserForm){
          if(!canUseBrowser||!browser.selected)throw Error('请先确认已登录 BAPE 店铺的浏览器。');
          try{
            await checkBapeBrowser(employeeId,due,browser.selected,AbortSignal.any([controller.signal,AbortSignal.timeout(10000)]));
          }catch{
            if(!controller.signal.aborted)browser.refresh();
            setMessage(intent?'无法核实原浏览器，请恢复连接后继续原单。':'无法核实原浏览器或授权已变化，尚未创建任务。请检查插件连接和预约时间。');
            return;
          }
          data.set('export_confirmed','true');
        }
        data.set('mapping',JSON.stringify(mapping));
        const create=async(originalKey:string)=>{
          key=originalKey;
          save({key,task:intent?.task,...(browserForm?{browser:browser.selected}:{})});
          const row=verify(await (await request(taskPath,'POST',data,{'Idempotency-Key':key},controller.signal)).json());
          if(browserForm&&(row.export_confirmed!==true||row.shop_id!==shop||row.standard_sha256!==await bapeFileDigest(file)))
            throw Error('尚未核实本单的原表及导出确认。');
          return row;
        };
        const hash=flow?await bapeFileDigest(file):undefined;
        created=flow?await prepareReviewTask({employee_id:employeeId,...scope,shop_id:shop},{sha256:hash,mapping:data.get('mapping')},
          browserForm?{...flow,bapeBrowser:browser.selected}:flow,create,controller.signal,
          browserForm?undefined:{intent:device.select(),confirmed:device.confirmed},
          browserForm?async id=>{
            await request(p4Prefix+'/tasks/'+pathId(id)+'/original','PUT',file,
              {'Content-Type':'application/octet-stream','X-P4-Filename':encodeURIComponent(file.name)},controller.signal);
          }:undefined):await create(key);
        if(browserForm){
          if(created.export_confirmed!==true||created.standard_sha256!==hash||created.shop_id!==shop)throw Error('任务与原表或店铺不符。');
          const recovered=readReviewSubmission({employee_id:employeeId,...scope,shop_id:shop},created.task_id);
          save({key:recovered?.key??key,task:created.task_id,browser:browser.selected});
          if(recovered&&recovered.bapeBrowser===browser.selected&&!recovered.attempted&&!recovered.execution_id&&
            !recovered.notification&&recovered.due===null&&created.state==='PREPARED'&&!created.execution_id)
            dispatch={journal:recovered,mapping,sha256:created.standard_sha256};
        }
        setTask(created);
        if(flow){
          created=await confirmReviewTask({employee_id:employeeId,...scope,shop_id:shop},created,controller.signal,browserForm?undefined:device.confirmed.current);
          dispatch=undefined;
          controller.signal.throwIfAborted();
          setConfirmedTask(created.task_id);
          if(browserForm){
            setTask(created);setListingRevision(n=>n+1);
            await handoff(created,controller.signal);
            return;
          }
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
      if(controller.signal.aborted){
        if(dispatch){
          try{
            const original=readReviewSubmission(dispatch.journal.scope);
            if(JSON.stringify(original)===JSON.stringify({...dispatch.journal,attempted:true}))setInterruptedDispatch(dispatch);
          }catch{/* A missing or changed original cannot be resumed automatically. */}
        }
        return;
      }
      if(error instanceof BapeOriginalSubmission){
        setSection('history');setReadTask(error.taskId);setListingRevision(n=>n+1);return;
      }
      if(error instanceof BapeComputerUnavailable){setMessage(error.message);return;}
      if(error instanceof BapeMappingNotCreated&&browserForm){save(null);setMessage(error.message);return;}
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
      const path=(browserTask?p4Prefix:archivePrefix)+'/tasks/'+pathId(task.task_id)+'/files/'+pathId(value.file_id);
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
      const response=await request((browserTask?p4Prefix:archivePrefix)+'/tasks/'+pathId(id)+(browserTask?'/bape-archive/retry':'/archive/retry'),'POST',undefined,{},controller.signal);
      const current=verify(await response.json(),id);if(!controller.signal.aborted){setTask(current);setListingRevision(n=>n+1);}
    }catch(error){if(!controller.signal.aborted)setMessage((error as Error).message);}finally{if(submission.current===controller){submission.current=null;setBusy(false);}}
  }
  const launchScope = !busy && launchCheck && portableReady === launchCheck ? queuedScope : null;
  const archive=browserTask&&archiveCheck?.execution_id===task?.execution_id?archiveCheck:undefined;
  const noExport=browserTask&&task?.state==='FAILED'&&task.failure_reason==='BAPE_NO_EXPORT';
  const archivePending=task?.file_archive?.inputs?.state==='PENDING'||task?.file_archive?.output?.state==='PENDING';
  const allowArchiveRetry=archivePending&&!noExport&&!archive&&(!bape?(canExecute??canCreate):
    (canRetryArchive??canExecute??canCreate)&&task&&Object.hasOwn(stateLabel,task.state)&&
    task.state!=='UNKNOWN'&&task.state!=='OUTCOME_UNKNOWN'&&!suspended);
  const snapshot=browserTask?task?.result?.export_snapshot:undefined;
  const reportReady=!!task&&browserTask&&browserReportReady(task,archive?.snapshot);
  // On reopening, the P4 report may arrive before the original device and Core receipts.
  const showResult=!browserTask||reportReady&&(archive?archive.verified:!snapshot);
  const uncertainBrowser=browserTask&&task&&['UNKNOWN','OUTCOME_UNKNOWN'].includes(task.state);
  const recoveryHint=bape&&task?.failure_reason==='BAPE_NO_EXPORT'?
    <p role="status">采集在导出前停止，未生成核价结论。{task.state==='FAILED'?'请核对店铺和登录状态。':'正在核实店铺占用，请勿重复发起。'}</p>:
    snapshot&&reportReady?<p role="status">{openTask&&expectedExecution?'正在核对原单签收回执和核价报告，请保留当前页面。':'请在工作台的原任务详情核对签收回执和核价报告。'}</p>:
    uncertainBrowser&&<p role="status">正在核实本单回执，请保留商家页面，勿再次导出。</p>;
  const originalPending=task&&(uncertainBrowser||task.state==='FAILED')&&(!task.failure_reason||task.failure_reason==='BAPE_NO_EXPORT')&&
    !task.capture_sha256&&!task.result&&!task.result_receipt&&!task.review_result;
  // Keep the original check mounted when P4 sees the file before Core has signed off.
  const recoveryExecution=browserTask&&task&&!suspended&&openTask===task.task_id&&
    referenceId(expectedExecution)&&task.execution_id===expectedExecution&&task.employee_id===employeeId&&
    task.brand_id===brandId&&task.application_id===applicationId&&isBapeStore(brandId,applicationId,task.shop_id)&&
    (originalPending||archive||uncertainBrowser&&task.execution_state==='OUTCOME_UNKNOWN'&&!!task.capture_sha256||
      reportReady&&task.execution_state==='EXECUTION_COMPLETED')?expectedExecution:undefined;
  const inputFiles=task?.file_archive?.inputs;
  const files=[...(!browserTask||inputFiles?.state==='VERIFIED'?inputFiles?.files||[]:[]),...(showResult?task?.file_archive?.output?.files||[]:[])];
  // A scheduled execution can enter the queue without ever receiving a browser grant.
  // Its original deadline still applies after that state change.
  const missedApproval=browserTask&&status==='MANUAL'&&!!task?.scheduled_for&&Date.parse(task.scheduled_for)<=Date.now();
  const message=typeof feedback==='string'?feedback:
    !missedApproval&&feedback.taskId===task?.task_id?feedback.approvalHint:'';
  const continueSettings=!missedApproval&&flow&&!openTask&&task&&!settingsReady&&(!browserTask||task.task_id===intent?.task);
  let continueBrowser=false;
  if(task&&browserTask&&status==='MANUAL'&&registration?.browserReady&&
    (task.scheduled_for?task.state==='SCHEDULED'&&Date.parse(task.scheduled_for)>Date.now():task.state==='QUEUED'&&!task.schedule_id)){
    try{
      const pending=readReviewSubmission({employee_id:employeeId,...scope,shop_id:task.shop_id});
      continueBrowser=pending?.task_id!==task.task_id&&!!originalBrowser(task,employeeId);
    }catch{/* A missing or damaged local record cannot authorize another browser. */}
  }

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
      {!browserForm&&!browserTask&&<a href={'/downloads?brand_id='+encodeURIComponent(brandId)+(bape ? '&application_id=p4-bape-price-verification' : '')}>下载员工客户端 <span aria-hidden="true">↗</span></a>}
    </div>
    {rechecking&&<p role="status">正在核对 BAPE 店铺 22 的原任务，请勿重复提交。</p>}
    {!busy&&!rechecking&&task&&browserTask&&(continueBrowser||continueSettings)&&<p>
      BAPE 店铺 22 · {inputFiles?.files?.[0]?.name||'原核价任务'} · {taskLabel(task)}
    </p>}
    {!rechecking&&task&&continueBrowser&&<button className="dw-button" disabled={busy||suspended} onClick={()=>void resumeBrowser(task)}>核对并继续原任务</button>}
    {!rechecking&&continueSettings&&!continueBrowser&&task&&canCreate&&<ReviewContinue key={task.task_id} scope={{employee_id:employeeId,brand_id:brandId,application_id:applicationId,shop_id:task.shop_id}}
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
            if(current.export_confirmed)await handoff(current,controller.signal,true);
            else if(!device.confirmed.current||device.confirmed.current.registered)flow?.onSubmitted?.();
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
      <label>{bape?'目标价表':'复查原表'}<input type="file" accept=".xlsx" disabled={bape&&busy} onChange={event=>{setFile(event.target.files?.[0]||null);setPreview(null);setSelectedMapping('');setRejectedMapping('');setMessage('');digests.current={scope:digestScope,files:new WeakMap()};}} required/></label>
      {bape?<>{!preview&&<button className="pilot-primary" type="button" onClick={inspect} disabled={busy||!file||!shop}>{busy?'正在读取表头…':'预览表头'}</button>}
        {preview&&<BapeMapping inspection={preview} onMappingChange={setSelectedMapping} busy={busy}/>}</>:<>
        <label>活动编号<input name="activity_id" pattern="P[0-9]+" required/></label>
        <label>复查工作表（多表用逗号分隔）<input name="sheets" required/></label>
      </>}
      {browserForm?browser.fields:device.field}
      {bape&&rejectedMapping&&<button type="button" onClick={()=>{setSection('history');setListingRevision(n=>n+1);}}>核对任务记录</button>}
      {(!bape||preview)&&!(flow&&intent?.task&&intent.task===confirmedTask)&&<button className="pilot-primary" type="submit" disabled={(browserForm?(!canUseBrowser||!browser.selected):device.blocked)||busy||!shop||!file||bape&&(!selectedMapping||!!rejectedMapping)||Boolean(task?.task_id===intent?.task&&task&&pending.has(task.state))}>
        {bape&&rejectedMapping?'结果待确认':intent?'继续本次提交':browserForm?'确认导出全部商品并开始核验':bape?'发起价格核验':'发起活动复查'}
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
      <button type="button" onClick={()=>{setTask(null);setReadTask(item.task_id);}}>{item.task_id} · {taskLabel(item)}</button>
    </li>)}</ul>}</>}
    {task&&<div>
      <p>任务 {task.task_id} · {archive&&!showResult?'正在核对原单回执':taskLabel(task)}</p>
      {browserTask&&['AUTH_EXPIRED','WAITING_FOR_USER','WAITING_LOGIN'].includes(task.state)&&
        <p role="status">若登录失效，请在原浏览器登录智慧商城 BAPE 店铺（22），核对后会自动继续。若导出或文件待核实，请保留原单，切勿重复导出。</p>}
      {recoveryExecution?<BapeRecovery key={JSON.stringify([employeeId,task.task_id,recoveryExecution])}
        task={{...task,execution_id:recoveryExecution}} readOnly={!originalPending} reportReady={reportReady}
        onArchive={setArchiveCheck}>{recoveryHint}</BapeRecovery>:recoveryHint}
      {browserTask&&!reportReady&&['COMPLETED','INCOMPLETE'].includes(task.state)&&<p role="status">报告与归档回执尚未核实，暂时不能确认核验结论。</p>}
      {bape&&!browserTask&&task.state==='WAITING_FOR_USER'&&<p role="status">请在员工机打开的智慧商城窗口登录。确认店铺后将自动继续本次核验。</p>}
      {browserTask&&task.state==='FAILED'&&task.failure_reason==='BAPE_EXPORT_REJECTED'&&
        <p role="status">{task.bape_rejection_reason==='INVENTORY_CHANGED'?'导出期间商品、规格或价格发生变化，请在商品信息稳定后重新核验。':
          task.bape_rejection_reason==='CAPTURE_REJECTED'?'导出文件未通过校验，请核对商城导出记录和文件完整性。':'导出后核验已停止，请核对商城导出记录。'}本次没有核价结论，未修改价格。</p>}
      {statusKey&&<p role="status">{missedApproval?'预约时间已过，原任务未获浏览器授权，不能补授权。请核对原任务记录。':
        status?(browserTask?browserStart:startLabels)[status]:'正在核对执行授权…'}</p>}
      {bape&&!browserTask&&!suspended&&<ReviewRecovery task={task}/>}
      {bape&&!browserTask&&task.state==='QUEUED'&&!launchScope&&(!needsStatus||status==='MANUAL')&&(!expectedExecution||canExecute)&&<div className="pilot-feedback" role="status">
        {suspended?'正在核对访问权限。':!(canExecute??canCreate)?'当前账号只能查看任务，请由有执行权限的员工处理。':
          flow&&!settingsReady?'请先核对原任务的执行设置。':portableIssue?.key===launchCheck?<>{portableIssue.message}
            <button type="button" onClick={()=>refreshPortable(n=>n+1)}>重新检查员工端</button>
          </>:'正在检查员工端是否可用…'}
      </div>}
      {launchScope && <p>
        <a href={pilotLaunchUrl(launchScope)}>{bape?'打开员工端采集价格':'打开员工端执行任务'}</a>
        {' · '}如果未打开，请先下载并安装员工客户端。
      </p>}
      {showResult&&snapshot&&<SnapshotSummary snapshot={snapshot}/>}
      {bape&&showResult&&task.result&&<dl>
        <dt>价格一致</dt><dd>{task.result.matched_skus??'待核对'}</dd>
        <dt>价格不一致</dt><dd>{task.result.different_skus??'待核对'}</dd>
        <dt>核验异常项</dt><dd>{task.result.issues??'待核对'}</dd>
      </dl>}
      {showResult&&task.review_outcome&&<p>{snapshot?'原件核价结果':'结果'} {{PASS:snapshot?'已核对的价格一致':'通过',FAIL:'有差异',UNKNOWN:'核验不完整'}[task.review_outcome]||'待核实'}</p>}
      {browserTask&&showResult&&task.review_outcome!=='PASS'&&<p>请下载核价报告，对照目标价和实际价，优先核对差异或未匹配的商品。</p>}
      {task.file_archive?.state&&!noExport&&!archive&&<p>归档 {task.file_archive.state==='VERIFIED'&&showResult?'已核验':'待回执'}</p>}
      {allowArchiveRetry&&<button type="button" disabled={busy} onClick={()=>void retryArchive()}>{browserTask?'重新核对文件回执':'补交未确认的文件'}</button>}
      {files.filter(value=>referenceId(value.file_id)).map(value=><button key={value.file_id} onClick={()=>void download(value)}>
        下载 {browserTask?(value===task.file_archive?.output?.files?.[0]?'核价报告及原始导出':'目标价表'):value.name}
      </button>)}
    </div>}
    </div>
    {(message||bape&&busy)&&<p role="status" className="pilot-feedback">{message||`正在读取或提交… 已等待 ${waitingSeconds} 秒`}</p>}
  </section>;
}
