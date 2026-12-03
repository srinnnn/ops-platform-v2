import React,{useEffect,useRef,useState} from 'react';
import {TaskTiming,type Timing} from './TaskTiming';
import {Link} from 'react-router-dom';
import {csrfValue} from '../api/http.js';

export type Plan={timing?:Timing;id:string;sku:string;dueAt:string;status:string;message?:string;result?:{count?:number;files?:string[];message?:string};batchId?:string};
type Template={id:string;name:string;skus:string[];shared:boolean};
type Data={plans:Plan[];templates:Template[];reminders?:{id:string;planId:string;message:string;deliveredAt:string}[]};
const endpoint='/api/workstation/automation';
export const planLabels:Record<string,string>={SCHEDULED:'待执行',AWAITING_APPROVAL:'等待确认',PENDING:'待执行',RUNNING:'执行中',COMPLETED:'已完成',SUCCEEDED:'已完成',FAILED:'失败',CANCELLED:'已取消',UNKNOWN:'结果待核实',DENIED:'授权已失效',BLOCKED:'需要处理'};
export default function AutomationDesk({section,filter='全部',admin=false,onPlans}:{section:string;filter?:string;admin?:boolean;onPlans?:(plans:Plan[]|null,error:string)=>void}) {
  const [data,setData]=useState<Data|null>(null),[error,setError]=useState(''),[message,setMessage]=useState('');
  const [text,setText]=useState(''),[name,setName]=useState(''),[when,setWhen]=useState(''),[timed,setTimed]=useState(true);
  const [busy,setBusy]=useState(false),[rev,reload]=useState(0);
  const [confirm,setConfirm]=useState(false),[reminder,setReminder]=useState('');
  const requestTime=useRef('');
  const request=useRef(''),active=useRef(true);
  useEffect(()=>{active.current=true;return ()=>{active.current=false;};},[]);
  useEffect(()=>{let mounted=true;const ctrl=new AbortController();
    async function read(){try{
      const r=await fetch(endpoint,{credentials:'same-origin',cache:'no-store',redirect:'error',signal:ctrl.signal});
      if(!r.ok)throw Error(r.status===403?'当前品牌授权不足。':'执行计划服务暂时无法读取。');
      const d=await r.json();if(!Array.isArray(d.plans)||!Array.isArray(d.templates))throw Error('执行计划服务响应无效。');
      if(mounted){setData(d);setError('');onPlans?.(d.plans,'');}
    }catch(e){if(mounted){setData(null);const reason=e instanceof Error?e.message:'读取失败';setError(reason);onPlans?.(null,reason);}}}
    let timer:ReturnType<typeof setTimeout>;async function poll(){await read();if(mounted)timer=setTimeout(poll,5000);}void poll();
    return ()=>{mounted=false;clearTimeout(timer);ctrl.abort();};},[rev,onPlans]);
  const skus=text.split(/[\s,，]+/).filter(Boolean);
  async function mutate(body:Record<string,unknown>){if(busy)return;setBusy(true);setMessage('');
    try{const r=await fetch(endpoint,{method:'POST',cache:'no-store',credentials:'same-origin',redirect:'error',headers:{'Content-Type':'application/json','X-CSRF-Token':csrfValue()},body:JSON.stringify(body)});
      if(!r.ok){const detail=await r.json().catch(()=>({}));if(r.status===401||r.status===403)setData(null);
        throw Error(typeof detail.detail==='string'?detail.detail:'操作未确认，请先刷新记录。');}
      if(active.current){request.current='';setMessage('已保存');reload(n=>n+1);}
    }catch(e){if(active.current)setMessage(e instanceof Error?e.message:'操作失败');}
    finally{if(active.current)setBusy(false);}}
  const useTemplate=(t:Template)=>{setText(t.skus.join('\n'));request.current='';setMessage('已载入模板，可核对货号并安排执行。');};
  const showForm=['templates','plans','p2'].includes(section);
  const latest=data?.plans[0];
  return <section className="dw-surface dw-config-preview" aria-label="自动执行">
    <h2>{section==='templates'?'可用工作流':section==='history'?'自动执行记录':'素材查询执行计划'}</h2>
    {error && <p role="alert">{error}</p>}
    {data && <>
      {section==='home' && <><Link className="dw-text-link" to="/workspace/templates">从工作流安排任务 →</Link>{latest && <p><Link to={'/workspace/plans#plan-'+latest.id}>继续查看最近任务 · {latest.sku}</Link></p>}</>}
      {section==='templates' && data.templates.filter(t=>filter==='全部'||(filter==='我的模板'?!t.shared:t.shared)).map(t=><div key={t.id}><strong>{t.name}</strong> · {t.shared?'公共模板':'我的模板'} <button className="dw-button" onClick={()=>useTemplate(t)}>使用模板</button> {!t.shared && <button className="dw-button" disabled={busy} onClick={()=>mutate({operation:'deleteTemplate',id:t.id})}>删除模板</button>}</div>)}
      {showForm && <fieldset disabled={busy}><legend>安排安踏素材查询</legend>
        <label>货号（每行一个）<textarea value={text} onChange={e=>{setText(e.target.value);request.current='';}}/></label>
        {section==='templates' && <label>个人模板名称<input value={name} onChange={e=>setName(e.target.value)}/><button className="dw-button" disabled={!name.trim()||!skus.length} onClick={()=>mutate({operation:'saveTemplate',name,skus})}>保存个人模板</button></label>}
        {section==='templates' && admin && <button className="dw-button" disabled={!name.trim()||!skus.length} onClick={()=>mutate({operation:'publishTemplate',name,skus})}>发布公共模板</button>}
        <label>执行方式<select value={timed?'scheduled':'now'} onChange={e=>{setTimed(e.target.value==='scheduled');request.current='';}}><option value="scheduled">定时执行</option><option value="now">立即执行</option></select></label>
        {timed && <label>执行时间（本机时区）<input type="datetime-local" value={when} onChange={e=>{setWhen(e.target.value);request.current='';}}/></label>}
        <label><input type="checkbox" checked={confirm} onChange={e=>{setConfirm(e.target.checked);request.current='';}}/>执行前由我确认</label>
        {timed && <label>站内提醒时间（可选）<input type="datetime-local" value={reminder} max={when} onChange={e=>{setReminder(e.target.value);request.current='';}}/></label>}
        <button className="dw-button" disabled={!skus.length||(timed && !!reminder && Date.parse(reminder)>Date.parse(when))||(timed&&!(Date.parse(when)>Date.now()))} onClick={()=>{if(!request.current){request.current=crypto.randomUUID();requestTime.current=new Date().toISOString();}void mutate({operation:'schedule',requestId:request.current,runMode:timed?'scheduled':'now',skus,requiresApproval:confirm,...(timed&&reminder?{remindAt:new Date(reminder).toISOString()}:{}),dueAt:timed?new Date(when).toISOString():requestTime.current});}}>确认安排</button>
      </fieldset>}
      {section!=='templates' && data.plans.filter(p=>section!=='history'||(filter==='全部'? !['SCHEDULED','PENDING','RUNNING','AWAITING_APPROVAL'].includes(p.status):planLabels[p.status]===filter)).map(p=><details id={'plan-'+p.id} key={p.id} open={window.location.hash==='#plan-'+p.id || (window.location.hash==='#latest' && p.id===latest?.id) || undefined}><summary>{p.sku} · {planLabels[p.status]||p.status} · {new Date(p.dueAt).toLocaleString('zh-CN')}</summary>
        <p>任务编号 {p.id}</p><TaskTiming timing={p.timing}/>{p.batchId && <p>所属批次 {p.batchId}</p>}{p.message && <p>{p.message}</p>}{p.result && <div>{p.result.message && <p>{p.result.message}</p>}{typeof p.result.count==='number' && <p>匹配素材 {p.result.count} 份</p>}{p.result.files?.map(file=><p key={file}>{file}</p>)}</div>}
        {p.status==='AWAITING_APPROVAL' && <button className="dw-button" disabled={busy} onClick={()=>mutate({operation:'approve',id:p.id})}>确认执行</button>}
        {['AWAITING_APPROVAL','PENDING','SCHEDULED'].includes(p.status) && <button className="dw-button" disabled={busy} onClick={()=>mutate({operation:'cancel',id:p.id})}>取消计划</button>}</details>)}
      {!!data.reminders?.length && section!=='templates' && <section><h3>我的站内提醒</h3>{data.reminders.map(n=><p key={n.id}>{new Date(n.deliveredAt).toLocaleString('zh-CN')} · {n.message} <a href={'#plan-'+n.planId}>查看计划</a></p>)}</section>}
      {!data.plans.length&&section!=='templates' && <p>当前没有素材查询计划。</p>}
    </>}{message && <p role="status">{message}</p>}
  </section>;
}
