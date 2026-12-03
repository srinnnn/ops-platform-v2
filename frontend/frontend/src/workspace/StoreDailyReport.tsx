import {TaskTiming,type Timing} from './TaskTiming';
import React, {useEffect,useRef,useState} from 'react';
import {csrfValue} from '../api/http.js';
import type {Application} from './catalog';

const brands:Record<string,string> = {
  e4df136a99874a164cf5910e8f8921c9:'ANF', ac21743329a6a4f80f7be4438c19c5ef:'HCO',
};
export const isReportBrand = (brand:string) => Object.hasOwn(brands,brand);
export function isDailyReport(brand:string,app:Application) {
  return Object.hasOwn(brands,brand) && app.module_id==='P1' && app.application_id==='p1-anf-hco-daily-report' && app.actions.includes('view');
}
type Run={timing?:Timing;task_id:string;brand:string;report_date:string;state:string;archive_status:string;report_text?:string|null};
export function readResult(run:Run,brand:string) {
  if(!run || run.brand!==brands[brand] || typeof run.task_id!=='string' || !/^[\w-]{1,128}$/.test(run.task_id) || !['PENDING','COMPLETED','PARTIAL','FAILED'].includes(run.state) || !['PENDING','ARCHIVED','NOT_APPLICABLE'].includes(run.archive_status) ||
    typeof run.report_date!=='string' || (run.report_text!=null && typeof run.report_text!=='string')) throw Error('返回的日报范围不匹配。');
  return run;
}
function inputSlots(text:string):string[] {
  const data=JSON.parse(text);
  const slots=new Set<string>();
  for(const period of [data.current,data.prior].filter(Boolean)){
    for(const item of [...period.traffic,...(period.prices??[])]) slots.add(item.slot);
    slots.add(period.orders);
    for(const item of period.refunds??[])slots.add(item);
  }
  if(!slots.size || slots.size>20 || [...slots].some(s=>typeof s!=='string'||!/^[a-z][a-z0-9-]{0,31}$/.test(s)))throw Error('请核对文件清单中的文件标识。');
  return [...slots];
}

export default function StoreDailyReport({brand,app,employee,historyFilter,listOnly}: {brand:string;app:Application;employee:string;historyFilter?:string;listOnly?:boolean}) {
  const base='/p1/'+brand+'/'+app.application_id+'/api/daily-reports';
  const [runs,setRuns]=useState<Run[]>([]);
  const [manifest,setManifest]=useState('');
  const [files,setFiles]=useState<Record<string,File>>({});
  const [confirmed,setConfirmed]=useState(false);
  const [message,setMessage]=useState('');
  const [busy,setBusy]=useState(false);
  const [revision,refresh]=useState(0);
  const [keyConflict,setKeyConflict]=useState(false);
  const keyName='daily:create:'+JSON.stringify([employee,brand]);
  const [reading,setReading]=useState(true);
  useEffect(()=>{
    function openTarget(){
      const id=window.location.hash.slice(1);
      if(!id.startsWith('report-'))return;
      const detail=document.getElementById(id);
      if(detail instanceof HTMLDetailsElement){detail.open=true;detail.scrollIntoView?.();}
    }
    openTarget();window.addEventListener('hashchange',openTarget);
    return ()=>window.removeEventListener('hashchange',openTarget);
  },[runs,reading]);
  const active=useRef<AbortController|null>(null);
  useEffect(()=>()=>active.current?.abort(),[]);
  const headers=()=>({'X-CSRF-Token':csrfValue()});
  function check(res:Response) {
    if(res.status===403 || res.status===401)setRuns([]);
    if(res.status===401)window.dispatchEvent(new Event('portal-auth-expired'));
    if(!res.ok)throw Error(res.status===403?'当前账号无权执行该操作。':res.status===422?'店铺、日期或输入文件与清单不符。':'日报服务暂时无法完成请求，请核对原任务。');
  }
  useEffect(()=>{
    const c=new AbortController();
    setRuns([]);setReading(true);
    fetch(base,{signal:c.signal,credentials:'same-origin',cache:'no-store',redirect:'error'}).then(async res=>{
      if(c.signal.aborted)return;check(res);const data=await res.json();
      if(!Array.isArray(data.items))throw Error('日报列表响应无效。');
      const items=data.items.map((row:Run)=>readResult(row,brand));
      if(!c.signal.aborted)setRuns(items);
    }).catch(e=>{if(!c.signal.aborted)setMessage(e.message);}).finally(()=>{if(!c.signal.aborted)setReading(false);});
    return ()=>c.abort();
  },[base,brand,revision]);
  let slots:string[]=[];try{slots=inputSlots(manifest);}catch{/* Incomplete input is checked before submitting. */}
  async function perform(action:(signal:AbortSignal)=>Promise<void>) {
    if(busy)return;
    const c=new AbortController();active.current=c;setBusy(true);setMessage('');
    try{await action(c.signal);}catch(e){if(!c.signal.aborted)setMessage(e instanceof Error?e.message:'操作失败。');}
    finally{if(!c.signal.aborted)setBusy(false);}
  }
  async function sample(signal:AbortSignal) {
    const get=async(path:string)=>{const r=await fetch('/__fixture/anf/'+path,{signal,credentials:'same-origin',redirect:'error'});check(r);return r;};
    const text=await (await get('manifest.json')).text(), batch:Record<string,File>={};
    for(const slot of inputSlots(text))batch[slot]=new File([await (await get(slot+'.xlsx')).blob()],'ANF-'+slot+'.xlsx');
    setManifest(text);setFiles(batch);setConfirmed(false);
  }
  async function submit(signal:AbortSignal) {
    const body=new FormData();body.set('manifest',manifest);
    for(const slot of inputSlots(manifest))body.set(slot,files[slot]);
    const key=sessionStorage.getItem(keyName)||crypto.randomUUID();sessionStorage.setItem(keyName,key);
    const response=await fetch(base,{signal,credentials:'same-origin',cache:'no-store',redirect:'error',method:'POST',headers:{...headers(),'Idempotency-Key':key},body});
    if(response.status===409){
      const detail=(await response.json()).detail;
      if(detail==='TASK_WORKSPACE_IDEMPOTENCY_CONFLICT'){
        setKeyConflict(true);throw Error('原提交编号已用于其他输入。请先核对我的报数记录。');
      }
      throw Error(detail==='DAILY_STORE_CONFIGURATION_CHANGED'?'店铺配置已变更，请核对原任务的退款店铺配置。':'任务状态发生变化，请刷新原记录。');
    }
    if(response.status===422)sessionStorage.removeItem(keyName);
    check(response);const row=readResult(await response.json(),brand);
    sessionStorage.removeItem(keyName);setConfirmed(false);setMessage('已读回日报任务 '+row.task_id);refresh(v=>v+1);
  }
  async function resume(signal:AbortSignal,taskId:string) {
    const response=await fetch(base+'/'+encodeURIComponent(taskId)+'/resume',{method:'POST',signal,credentials:'same-origin',cache:'no-store',redirect:'error',headers:headers()});
    if(response.status===409)throw Error('请核对原任务的店铺配置及最新状态，再继续处理。');
    check(response);
    const row=readResult(await response.json(),brand);
    if(row.task_id!==taskId)throw Error('服务返回的任务编号不匹配，请刷新记录。');
    refresh(v=>v+1);setMessage('已读取原任务的最新处理结果。');
  }
  const canCreate=app.actions.includes('execute')&&app.actions.includes('file.upload');
  const visible=runs.filter(row=>!historyFilter || (historyFilter==='全部' ? ['FAILED','COMPLETED','PARTIAL','UNKNOWN'].includes(row.state) :
    (historyFilter==='结果待核实'?['PARTIAL','UNKNOWN'].includes(row.state):row.state===({'已完成':'COMPLETED','失败':'FAILED'} as Record<string,string>)[historyFilter])));
  return <section className="dw-surface dw-config-preview"><h2>{brands[brand]} 每日报数</h2>
    {!historyFilter && !listOnly && canCreate && <fieldset disabled={busy}>
      <label>报数文件清单（JSON）<textarea rows={5} value={manifest} onChange={e=>{setManifest(e.target.value);setFiles({});setConfirmed(false);}}/></label>
      {import.meta.env.VITE_WORKSTATION_SAMPLES==='true' && brands[brand]==='ANF' && <button className="dw-button" onClick={()=>perform(sample)}>载入合成报数样表</button>}
      {manifest && !slots.length && <p role="status">请核对清单格式和文件标识。</p>}
      {slots.map(slot=><label key={slot}>{slot} {files[slot]?.name}<input type="file" accept=".xlsx" onChange={e=>{const file=e.target.files?.[0];setFiles(previous=>{const next={...previous};if(file)next[slot]=file;else delete next[slot];return next;});setConfirmed(false);}}/></label>)}
      <label><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>我已核对店铺、报数日期和订单退款文件范围</label>
      <button className="dw-button" disabled={keyConflict || !confirmed || !slots.length || slots.some(slot=>!files[slot])} onClick={()=>perform(submit)}>生成报数</button>
      {keyConflict && <button className="dw-button" onClick={()=>{sessionStorage.removeItem(keyName);setKeyConflict(false);setConfirmed(false);}}>核对后使用新提交编号</button>}
    </fieldset>}
    {message && <p role="status">{message}</p>}
    <h3>我的报数记录</h3>
    {reading ? <p>正在读取…</p> : visible.length ? visible.map(run=><details key={run.task_id} id={'report-'+run.task_id}>
      <summary>{run.report_date} · {run.state==='COMPLETED'?'已完成':run.state==='FAILED'?'失败':run.state==='PARTIAL'?'部分完成':run.state==='PENDING'?'等待处理':run.state} · {run.task_id}</summary>
      <TaskTiming timing={run.timing}/><p>{run.archive_status==='ARCHIVED'?'已归档':'归档状态：'+run.archive_status}</p>
      {canCreate && run.archive_status==='PENDING' && ['PENDING','COMPLETED','PARTIAL'].includes(run.state) && <button className="dw-button" disabled={busy} onClick={()=>perform(signal=>resume(signal,run.task_id))}>继续处理原任务</button>}
      {run.report_text && <pre style={{whiteSpace:'pre-wrap'}}>{run.report_text}</pre>}
    </details>) : !message && <p>当前范围没有符合条件的报数记录。</p>}
    <button className="dw-button" disabled={reading || busy} onClick={()=>{setMessage('');refresh(v=>v+1);}}>刷新报数记录</button>
  </section>;
}
