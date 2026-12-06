import { useEffect, useState } from 'react';
import BapeMapping, { type BapeInspection } from './BapeMapping';
import type { FormEvent } from 'react';
import { coreRequest } from '../api/core';
import { csrfValue } from '../api/http.js';
import { referenceId } from '../api/p4';
import { pilotLaunchUrl, pilotScope } from './pilotHandoff';

const p4Prefix = '/api/p4/v1';
type Scope = {brandId:string; applicationId:string; employeeId:string; canCreate:boolean; openTask?:string|null};
type Shop = {shop_id:string; label?:string};
type PilotFile = {file_id:string; name:string};
type PilotTask = {
  task_id:string; brand_id:string; application_id:string; shop_id:string;
  state:string; review_outcome?:string; result?:{matched_skus?:number;different_skus?:number;issues?:number;verification_result?:string};
  file_archive?:{state?:string; inputs?:{state?:string;files?:PilotFile[]}; output?:{state?:string;files?:PilotFile[]}};
};
type Preview = BapeInspection;
type Intent = {key:string; task?:string};
const pending = new Set(['QUEUED','CLAIMED','RUNNING','WAITING_FOR_USER','AUTH_EXPIRED','UPLOAD_PENDING','VALIDATING','ARCHIVE_PENDING','UNKNOWN']);
const stateLabel: Record<string,string> = {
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
    throw new Error(`请求未完成（${detail}）。`);
  }
  return response;
}
function pathId(value:string) {
  if(!referenceId(value)) throw new Error('任务或文件编号无效。');
  return encodeURIComponent(value);
}

export default function PilotReview({brandId,applicationId,employeeId,canCreate,openTask}:Scope) {
  const bape=applicationId==='p4-bape-price-verification';
  const archivePrefix=bape?'/api/core/v1/bape':p4Prefix;
  const taskPath=p4Prefix+(bape?'/bape/price-verifications':'/tasks');
  const scope={brand_id:brandId,application_id:applicationId};
  const query='?'+new URLSearchParams(scope);
  const storageKey='review-pilot:'+JSON.stringify([employeeId,brandId,applicationId]);
  const [shops,setShops]=useState<Shop[]>([]);
  const [shop,setShop]=useState('');
  const [file,setFile]=useState<File|null>(null);
  const [preview,setPreview]=useState<Preview|null>(null);
  const [task,setTask]=useState<PilotTask|null>(null);
  const [message,setMessage]=useState('');
  const [section,setSection]=useState<'create'|'history'>(canCreate&&!openTask?'create':'history');
  const [shopError,setShopError]=useState('');
  const [listError,setListError]=useState('');
  const [shopRevision,refreshShops]=useState(0);
  const [busy,setBusy]=useState(false);
  const [lookup,setLookup]=useState('');
  const [readTask,setReadTask]=useState(referenceId(openTask) ? openTask : '');
  const [recent,setRecent]=useState<PilotTask[]>([]);
  const [listingRevision,setListingRevision]=useState(0);
  const [intent,setIntent]=useState<Intent|null>(()=>JSON.parse(sessionStorage.getItem(storageKey)||'null'));
  const [portableReady,setPortableReady]=useState<string|null>(null);
  const queuedScope = canCreate && task?.state === 'QUEUED'
    && task.brand_id === brandId && task.application_id === applicationId
    ? pilotScope(brandId, applicationId, task.task_id)
    : null;
  const launchCheck = queuedScope ? JSON.stringify([storageKey, queuedScope.task_id]) : null;
  const save=(next:Intent|null)=>{
    setIntent(next);
    if(next) sessionStorage.setItem(storageKey,JSON.stringify(next));
    else sessionStorage.removeItem(storageKey);
  };
  function verify(data:PilotTask,id?:string){
    if(!referenceId(data?.task_id)||data.brand_id!==brandId||data.application_id!==applicationId||(id&&id!==data.task_id)) {
      throw new Error('返回任务与当前品牌或应用不符。');
    }
    return data;
  }
  useEffect(()=>{
    const controller=new AbortController();
    if (!canCreate) return;
    setShopError('');
    request(p4Prefix+'/pilot-shops'+query,'GET',undefined,{},controller.signal).then(r=>r.json()).then(data=>{
      if(controller.signal.aborted)return;
      if(!Array.isArray(data.items)) throw new Error('店铺响应无效。');
      setShops(data.items.filter((item:Shop)=>referenceId(item.shop_id)));
      if(data.items.length===1) setShop(data.items[0].shop_id);
    }).catch(error=>{if(!controller.signal.aborted)setShopError(error.message);});
    return ()=>controller.abort();
  },[query,canCreate,shopRevision]);
  useEffect(()=>{
    const controller=new AbortController();
    setListError('');
    request(p4Prefix+'/tasks'+query,'GET',undefined,{},controller.signal).then(r=>r.json()).then(data=>{
      if(controller.signal.aborted)return;
      if(!Array.isArray(data.items))throw new Error('任务列表无效。');
      setRecent(data.items.map((item:PilotTask)=>verify(item)));
    }).catch(error=>{if(!controller.signal.aborted)setListError(error.message);});
    return ()=>controller.abort();
  },[query,listingRevision]);
  useEffect(()=>{
    const id=readTask||intent?.task;
    if(!id) return;
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    async function load(){
      try {
        const current=verify(await (await request(taskPath+'/'+pathId(id!), 'GET',undefined,{},controller.signal)).json(),id);
        if(controller.signal.aborted)return;
        setTask(current);
        if(pending.has(current.state))timer=setTimeout(load,4000);
      }catch(error){if(!controller.signal.aborted)setMessage((error as Error).message);}
    }
    void load();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[readTask,intent?.task,taskPath,query]);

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
  async function inspect(){
    setBusy(true);setMessage('');
    try{
      const {data}=input();
      const value:Preview=await (await request(taskPath+'/inspection','POST',data)).json();
      if(!value.sheets?.length)throw new Error('没有可用工作表。');
      setPreview(value);
    }catch(error){setMessage((error as Error).message);}finally{setBusy(false);}
  }
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();setBusy(true);setMessage('');setReadTask('');
    try{
      const {file,data}=input();
      const fields=new FormData(event.currentTarget);
      const key=intent?.key||crypto.randomUUID();
      save({key,task:intent?.task});
      let created:PilotTask;
      if(bape){
        if(!preview)throw new Error('请先预览并确认表头映射。');
        data.set('mapping',JSON.stringify({sheet:fields.get('sheet'),header_row:Number(fields.get('header')),
          code_column:Number(fields.get('code')),price_column:Number(fields.get('price')),grain:fields.get('grain'),
          ...(fields.get('product') ? {product_column:Number(fields.get('product'))} : {})}));
        created=verify(await (await request(taskPath,'POST',data,{'Idempotency-Key':key})).json());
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
    }catch(error){setMessage((error as Error).message+' 请先到任务记录核对。需要重试时，保留原表和映射，点击「继续本次提交」。');}finally{setBusy(false);}
  }
  async function download(value:PilotFile){
    if(!task)return;
    try{
      const path=archivePrefix+'/tasks/'+pathId(task.task_id)+'/files/'+pathId(value.file_id);
      const ticket=await (await request(path+'/access-authorizations','POST')).json();
      if(!referenceId(ticket.authorization_id))throw new Error('文件授权回执无效。');
      const authorized=new URLSearchParams({authorization_id:ticket.authorization_id});
      const response=await request(path+'?'+authorized);
      const link=document.createElement('a');
      link.href=URL.createObjectURL(await response.blob());link.download=value.name;
      link.click();setTimeout(()=>URL.revokeObjectURL(link.href),30000);
    }catch(error){setMessage((error as Error).message);}
  }
  async function retryArchive(){
    if(!task)return;
    setBusy(true);setMessage('');
    try{
      const id=task.task_id;
      const response=await request(archivePrefix+'/tasks/'+pathId(id)+'/archive/retry','POST');
      setTask(verify(await response.json(),id));setListingRevision(n=>n+1);
    }catch(error){setMessage((error as Error).message);}finally{setBusy(false);}
  }
  const launchScope = portableReady === launchCheck ? queuedScope : null;
  const archivePending=task?.file_archive?.inputs?.state==='PENDING'||task?.file_archive?.output?.state==='PENDING';
  const files=[...(task?.file_archive?.inputs?.files||[]),...(task?.file_archive?.output?.files||[])];
  return <section className="biore-review pilot-workspace" aria-label={bape?'BAPE 价格核验':'活动复查'}>
    {canCreate ? null : <p>你可以查看已有任务和结果。发起新任务需要此品牌的执行权限。</p>}
    <div className="pilot-navigation">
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
      <a href={'/downloads?brand_id='+encodeURIComponent(brandId)+(bape ? '&application_id=p4-bape-price-verification' : '')}>{bape?'打开 BAPE 品牌工具集':'打开本品牌工具集'} <span aria-hidden="true">↗</span></a>
    </div>
    {canCreate&&<form id="pilot-create" className="pilot-form" hidden={section!=='create'} onSubmit={submit}>
      <h3>{bape?'导入目标价表':'导入复查原表'}</h3>
      <label>店铺<select value={shop} onChange={event=>{setShop(event.target.value);setPreview(null);}} required>
        <option value="">选择已登记店铺</option>{shops.map(item=><option key={item.shop_id} value={item.shop_id}>{item.label||item.shop_id}</option>)}
      </select></label>
      {shopError&&<div className="pilot-feedback" role="status">店铺未能读取。{shopError}
        <button type="button" onClick={()=>refreshShops(n=>n+1)}>重新读取店铺</button></div>}
      <label>{bape?'目标价表':'复查原表'}<input type="file" accept=".xlsx" onChange={event=>{setFile(event.target.files?.[0]||null);setPreview(null);}} required/></label>
      {bape?<>{!preview&&<button className="pilot-primary" type="button" onClick={inspect} disabled={busy||!file||!shop}>{busy?'正在读取表头…':'预览表头'}</button>}
        {preview&&<><p>请对照原表，确认商品编码和目标价所在的列。</p><BapeMapping inspection={preview}/></>}</>:<>
        <label>活动编号<input name="activity_id" pattern="P[0-9]+" required/></label>
        <label>复查工作表（多表用逗号分隔）<input name="sheets" required/></label>
      </>}
      {(!bape||preview)&&<button className="pilot-primary" type="submit" disabled={busy||!shop||!file||Boolean(task?.task_id===intent?.task&&task&&pending.has(task.state))}>
        {intent?'继续本次提交':bape?'发起价格核验':'发起活动复查'}
      </button>}
      {intent&&<button type="button" disabled={busy} onClick={()=>{save(null);setTask(null);setReadTask('');setMessage('已清空当前表单的任务关联。');}}>开始新任务</button>}
    </form>}
    <div id="pilot-history" className="pilot-history" hidden={section!=='history'}>
    <h3>任务记录</h3>
    <form className="pilot-lookup" onSubmit={event=>{event.preventDefault();if(referenceId(lookup)){setTask(null);setReadTask(lookup);}}}>
      <label>查询已有任务<input value={lookup} onChange={event=>setLookup(event.target.value)} required/></label>
      <button type="submit">查看任务</button>
    </form>
    {listError&&<div role="status" className="pilot-feedback">任务记录未能读取。{listError}
      <button type="button" onClick={()=>setListingRevision(n=>n+1)}>重新读取记录</button></div>}
    {recent.length>0&&<ul aria-label="我的任务">{recent.map(item=><li key={item.task_id}>
      <button type="button" onClick={()=>{setTask(null);setReadTask(item.task_id);}}>{item.task_id} · {stateLabel[item.state]||item.state}</button>
    </li>)}</ul>}
    {task&&<div>
      <p>任务 {task.task_id} · {stateLabel[task.state]||task.state}</p>
      {launchScope && <p>
        <a href={pilotLaunchUrl(launchScope)}>{bape?'打开员工端采集价格':'打开员工端执行任务'}</a>
        {' · '}如果工具未打开，请从本品牌工具集安装执行程序。
      </p>}
      {bape&&task.result&&<dl>
        <dt>价格一致</dt><dd>{task.result.matched_skus??'待核对'}</dd>
        <dt>价格不一致</dt><dd>{task.result.different_skus??'待核对'}</dd>
        <dt>核验异常项</dt><dd>{task.result.issues??'待核对'}</dd>
      </dl>}
      {task.review_outcome&&<p>结果 {{PASS:'通过',FAIL:'有差异',UNKNOWN:'核验不完整'}[task.review_outcome]||task.review_outcome}</p>}
      {task.file_archive?.state&&<p>归档 {task.file_archive.state==='VERIFIED'?'已核验':'待回执'}</p>}
      {canCreate&&archivePending&&<button type="button" disabled={busy} onClick={()=>void retryArchive()}>补交未确认的文件</button>}
      {files.filter(value=>referenceId(value.file_id)).map(value=><button key={value.file_id} onClick={()=>void download(value)}>下载 {value.name}</button>)}
    </div>}
    </div>
    {message&&<p role="status" className="pilot-feedback">{message}</p>}
  </section>;
}
