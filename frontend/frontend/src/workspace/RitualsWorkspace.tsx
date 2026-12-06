import { useEffect, useRef, useState } from 'react';
import { ApiError } from '../api/core';
import RitualsStandard from './rituals/RitualsStandard';
import { csrfValue } from '../api/http.js';

export const ritualsApp = 'rituals-price-audit';
const states:Record<string,string> = {PASS:'一致',FAIL:'价格不一致',INCOMPLETE:'待核对',NOT_LIVE:'未上架'};
const idPattern = /^[a-f0-9]{32}$/;
type Packet = {task_id:string;standard_sha256:string;codes:string[]};
type FieldPlan = {format:'rituals-source-fields-v1';task_id:string;standard_sha256:string;fields:Record<string,unknown>};
type Shop = {shop_id:string;label:string};
type Channel = {status:string;matches:{sku_id:string;price_minor:number|null;difference_minor:number|null}[]};
type Row = {code:string;name:string;status:string;channels:Record<string,Channel>};
type Task = {task_id:string;brand_id:string;employee_id:string;application_id:string;shop_id:string;standard_sha256:string;
  file_archive?:{inputs?:{state?:string}};
  parameters?:{pdf_confirmation?:{manifest?:{selected_pages?:Record<string,number[]>}}};
  result?:{status:string;rows:Row[]}};
function packetOf(value:Packet) {
  if (!value || !idPattern.test(value.task_id) || !/^[a-f0-9]{64}$/.test(value.standard_sha256) ||
    !Array.isArray(value.codes) || !value.codes.length || !value.codes.every(code=>typeof code==='string' && /^\d{6,12}$/.test(code)))
    throw new Error('采集任务单无效，请从最近任务重新读取。');
  return {task_id:value.task_id,standard_sha256:value.standard_sha256,codes:value.codes};
}
async function request(path:string,signal:AbortSignal,body?:BodyInit,key?:string,method=body?'POST':'GET',media='application/json') {
  const headers = new Headers();
  if (method==='POST') {
    const csrf=csrfValue();
    if (!csrf) throw new ApiError(403,'CSRF_FAILED');
    headers.set('X-CSRF-Token',csrf);if(media)headers.set('Content-Type',media);
    if(key) headers.set('Idempotency-Key',key);
  }
  const response=await fetch('/api/p4/v1/'+path,{method,body,headers,signal,cache:'no-store',redirect:'error',credentials:'same-origin'});
  if(response.status===401) {if(!signal.aborted) window.dispatchEvent(new CustomEvent('portal-auth-expired'));throw new ApiError(401,'UNAUTHENTICATED');}
  if(response.status===403) throw new ApiError(403,'PERMISSION_DENIED');
  if(!response.ok) {
    const failure=await response.json().catch(()=>null);
    const message:Record<string,string>={
      RITUALS_PDF_PROCESSOR_BUSY:'PDF 正在排队，请稍后重试。',
      INVALID_PAGE_RANGE:'页码格式无效，请输入如 1-3,5 的页码。',
      PAGE_OUT_OF_RANGE:'所选页码超出了原文页数。',
      RITUALS_PDF_PAGE_NOT_CONFIRMED:'该页未纳入这次核价确认。',
      SOURCE_REGION_NOT_IN_DOCUMENT:'原文与确认行不符，请重新查看原文。',
      IMAGE_PAGE_REVIEW_NOTE_REQUIRED:'图片页需要填写人工核对结论。',
      CANDIDATE_COVERAGE_NOT_CONFIRMED:'请纳入或说明排除全部所选页款号。',
      RITUALS_CAPTURE_EXPIRED:'采集资料已过期，请使用同一任务单再次采集。',
      RITUALS_TASK_BINDING_MISMATCH:'这份采集资料属于其他任务，请重新选择。',
      RITUALS_CHANNEL_CAPTURE_REQUIRED:'需要小程序和微信小店两份采集资料。',
    };
    throw new Error(message[failure?.detail] || (response.status===422?'资料未通过校验，请核对文件和两个渠道。':'服务未确认操作结果，请核对最近任务。'));
  }
  return response.json();
}
export default function RitualsWorkspace({brandId,employee,actions,onDenied}:{brandId:string;employee:string;actions:string[];onDenied:(e:unknown)=>void}) {
  const query='?'+new URLSearchParams({brand_id:brandId,application_id:ritualsApp});
  const read=actions.includes('view'), write=read && actions.includes('execute') && actions.includes('file.upload');
  const [shops,setShops]=useState<Shop[]>([]), [shop,setShop]=useState('');
  const [history,setHistory]=useState<Task[]|null>(null), [revision,refresh]=useState(0);
  const [facts,setFacts]=useState<File|null>(null);
  const [fieldPlan,setFieldPlan]=useState<FieldPlan|null>(null);
  const factsInput=useRef<HTMLInputElement>(null);
  const [packet,setPacket]=useState<Packet|null>(null), [task,setTask]=useState<Task|null>(null);
  const [sourcePage,setSourcePage]=useState<{page:number;image:string}|null>(null);
  const [error,setError]=useState(''),[readError,setReadError]=useState(''),[busy,setBusy]=useState(false);
  const packetHeading=useRef<HTMLHeadingElement>(null);
  useEffect(()=>{if(packet)packetHeading.current?.focus();},[packet]);
  const pending=useRef<AbortController|null>(null);
  const scoped=(row:Task)=>row && idPattern.test(row.task_id) && row.employee_id===employee && row.brand_id===brandId && row.application_id===ritualsApp;
  useEffect(()=>()=>pending.current?.abort(),[]);
  useEffect(()=>{
    if(!read) return;
    const c=new AbortController();setReadError('');
    Promise.all([request('pilot-shops'+query,c.signal),request('tasks'+query,c.signal)]).then(([directory,rows])=>{
      if(!Array.isArray(directory.items)|| !directory.items.every((s:Shop)=>s && typeof s.shop_id==='string' && typeof s.label==='string') ||
        !Array.isArray(rows.items)|| !rows.items.every(scoped)) throw new Error('店铺或任务记录与当前账号不符。');
      if(!c.signal.aborted){setShops(directory.items);setShop(previous=>directory.items.some((s:Shop)=>s.shop_id===previous)?previous:directory.items.length===1?directory.items[0].shop_id:'');setHistory(rows.items);}
    }).catch(e=>{if(!c.signal.aborted){onDenied(e);setReadError(e.message);setHistory(null);}});
    return ()=>c.abort();
  },[query,employee,read,revision,onDenied]);
  async function run(action:(signal:AbortSignal)=>Promise<void>){
    if(pending.current)return;
    const c=new AbortController();pending.current=c;setBusy(true);setError('');
    try{await action(c.signal);}catch(e){if(!c.signal.aborted){onDenied(e);setError(e instanceof Error && !(e instanceof TypeError)?e.message:'连接中断，请先核对最近任务。');refresh(n=>n+1);}}
    finally{if(!c.signal.aborted){pending.current=null;setBusy(false);}}
  }
  function present(row:Task,id:string){
    if(!scoped(row)||row.task_id!==id)throw new Error('返回的核价记录与所选任务不符。');
    if(row.result && (!Array.isArray(row.result.rows) || !Object.hasOwn(states,row.result.status) ||
      !row.result.rows.every(item=>item && typeof item.code==='string' && typeof item.name==='string' &&
        Object.hasOwn(states,item.status) && item.channels && Object.entries(item.channels).every(([name,ch])=>
          ['mini_program','wechat_shop'].includes(name) && ch && Object.hasOwn(states,ch.status) && Array.isArray(ch.matches) &&
          ch.matches.every(m=>m && typeof m.sku_id==='string' && [m.price_minor,m.difference_minor].every(v=>v===null || Number.isSafeInteger(v)))))))
      throw new Error('核价明细格式有误，请重新读取该任务。');
    setTask(row);setPacket(null);setFacts(null);setFieldPlan(null);setSourcePage(null);
  }
  function savePacket(value:Packet|FieldPlan){
    const url=URL.createObjectURL(new Blob([JSON.stringify(value)],{type:'application/json'}));
    const link=document.createElement('a');link.href=url;link.download=('format' in value?'rituals-fields-':'rituals-')+value.task_id+'.json';link.click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  const confirmedPages=task?.file_archive?.inputs?.state==='VERIFIED'
    ? Object.entries(task.parameters?.pdf_confirmation?.manifest?.selected_pages??{})
      .filter(([digest,pages])=>/^[a-f0-9]{64}$/.test(digest) && Array.isArray(pages) &&
        pages.length>0 && pages.every(page=>Number.isSafeInteger(page)&&page>0))
    : [];
  function openSource(taskId:string,digest:string,page:number){
    setSourcePage(null);
    void run(async signal=>{
      const value=await request('rituals/tasks/'+taskId+'/pdf-sources/'+digest+'/pages/'+page,signal);
      if(value?.document_sha256!==digest || value.page!==page || typeof value.base64!=='string' ||
        !value.base64.startsWith('iVBORw0KGgo'))
        throw new Error('返回的原页与所选文件不符，请重新读取。');
      if(!signal.aborted)setSourcePage({page,image:'data:image/png;base64,'+value.base64});
    });
  }
  return <section className="rituals-workspace" aria-label="双渠道价格核验"><div className="daily-workspace">
    <h3>双渠道价格核验</h3>
    {write && shops.length>0 && <div className="daily-inputs"><label>店铺<select required value={shop} disabled={busy} onChange={e=>{
      setShop(e.target.value);setPacket(null);setTask(null);setFacts(null);setFieldPlan(null);}}>
      <option value="">选择店铺</option>{shops.map(s=><option key={s.shop_id} value={s.shop_id}>{s.label}</option>)}</select></label></div>}
    </div>
    {write && shop && <RitualsStandard key={JSON.stringify([brandId,employee,shop])} brand={brandId} shop={shop}
      request={request} onDenied={onDenied} onTask={value=>{
        setPacket(packetOf(value));setTask(null);setFacts(null);setFieldPlan(null);refresh(n=>n+1);
      }}/>}
    <div className="daily-workspace">
    {write && history && !shops.length && <p>此品牌尚未配置双渠道核价店铺。</p>}
    {write && task && !task.result && !packet && <section className="daily-result"><h4>继续原任务</h4>
      <p>取回原任务的采集单，继续采集两个渠道的价格。</p><button disabled={busy} onClick={()=>void run(async signal=>{
        const next=packetOf(await request('rituals/tasks/'+task.task_id+'/resume',signal,undefined,undefined,'POST'));
        if(next.task_id!==task.task_id || next.standard_sha256!==task.standard_sha256)throw new Error('恢复的采集单与原任务不符。');
        if(!signal.aborted){setPacket(next);refresh(n=>n+1);}
      })}>恢复原任务并取回采集单</button></section>}
    {write && packet && <section className="daily-result"><h4 ref={packetHeading} tabIndex={-1}>采集两个渠道的在售价格</h4>
      {fieldPlan ? <><p role="status">中台已选好需要采集的字段。将字段清单载入插件，采集完成后回传文件即可核价。</p>
        <button type="button" onClick={()=>savePacket(fieldPlan)}>下载采集字段清单</button></>
        : <><p>将任务单载入插件，再把插件导出的双渠道文件传回这里。</p>
          <button type="button" onClick={()=>savePacket(packet)}>下载采集任务单</button></>}
      <label>双渠道采集文件（JSON）<input ref={factsInput} key={packet.task_id} type="file" accept=".json" disabled={busy} onChange={e=>setFacts(e.target.files?.[0]||null)}/></label>
      <button type="button" disabled={busy||!facts} onClick={()=>void run(async signal=>{
        if(!facts)return;
        const response=await request('rituals/tasks/'+packet.task_id+'/captures',signal,facts);
        if(signal.aborted)return;
        if(response?.format==='rituals-source-fields-v1'){
          if(response.task_id!==packet.task_id||response.standard_sha256!==packet.standard_sha256||
              !response.fields?.mini_program||!response.fields?.wechat_shop)throw new Error('字段清单与当前采集任务不符，请重新读取任务。');
          setFieldPlan(response);setFacts(null);if(factsInput.current)factsInput.current.value='';
        }else{present(response,packet.task_id);refresh(n=>n+1);}
      })}>{fieldPlan?'提交资料并核价':'上传采集文件'}</button></section>}
    {busy && <p role="status">正在处理…</p>}{error && <p role="alert">{error}</p>}
    {task?.result && <section className="daily-result" aria-label="核价结果"><h4>核价结果 · {states[task.result.status]}</h4>
      {task.result.rows.map(row=><details key={row.code}><summary>{row.code}　{row.name} · {states[row.status]}</summary>
        {Object.entries(row.channels).map(([name,ch])=><div key={name}><b>{name==='mini_program'?'小程序':'微信小店'} · {states[ch.status]}</b>
          {ch.matches.map((m,i)=><p key={i}>{m.sku_id} · 采集价格 {m.price_minor===null?'待确认':m.price_minor+' 分'} · 差额 {m.difference_minor===null?'待确认':m.difference_minor+' 分'}</p>)}</div>)}</details>)}</section>}
    {task && confirmedPages.length>0 && <section className="daily-result" aria-label="核价原文">
      <h4>核价原文</h4>
      {confirmedPages.map(([digest,pages],index)=><div className="rituals-archive-pages" key={digest}>
        <span>原文 {index+1}</span>
        {pages.map(page=><button key={page} type="button" disabled={busy}
          aria-label={'查看原文 '+(index+1)+' 第 '+page+' 页'} onClick={()=>openSource(task.task_id,digest,page)}>第 {page} 页</button>)}
      </div>)}
      {sourcePage && <img className="rituals-archive-page" src={sourcePage.image} alt={'核价原文第 '+sourcePage.page+' 页'}/>}
    </section>}
    {read ? <section className="daily-history"><header><h4>最近任务</h4><button onClick={()=>refresh(n=>n+1)}>重新读取</button></header>
      {readError?<p role="alert">{readError}</p>:history===null?<p role="status">正在读取任务…</p>:!history.length?<p>你在这个品牌还没有核价任务。</p>:
        <ul>{history.map(row=><li key={row.task_id}><button disabled={busy} onClick={()=>void run(async signal=>{
          const record=await request('tasks/'+row.task_id,signal);if(!signal.aborted)present(record,row.task_id);
        })}>查看任务 {row.task_id.slice(-8)}</button></li>)}</ul>}</section>:<p>当前账号尚无核价记录查看权限。</p>}
  </div></section>;
}
