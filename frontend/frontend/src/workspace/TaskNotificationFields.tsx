import React, {useEffect, useState} from 'react';
import {coreRequest} from '../api/core';

export type RecipientChoice = {kind:'person'|'group'; recipient_id:string};
type Recipient = {recipient_id:string; display_name:string};
interface Directory {state:'NOT_CONNECTED'|'UNAVAILABLE'|'AVAILABLE'; items:Recipient[]; has_more:boolean}

export default function TaskNotificationFields({employee,brand,app,allowed,isSuperadmin=false,accessSnapshot,onSelection}:{
  employee:string;brand:string;app:string;allowed:boolean;isSuperadmin?:boolean;accessSnapshot?:object;onSelection?:(choice:RecipientChoice|undefined)=>void;
}) {
  const [query,setQuery]=useState('');
  const [selected,setSelected]=useState<{key:string;id:string;accessSnapshot?:object}>();
  const [result,setResult]=useState<{key:string;accessSnapshot?:object;value:Directory}>();
  const term=isSuperadmin?query.trim():'';
  const key=JSON.stringify([employee,brand,app,isSuperadmin,term]);
  const enabled=allowed && Boolean(employee && brand && app);
  const searchable=enabled && (!isSuperadmin || [...term].length>=2 && [...term].length<=40);
  useEffect(()=>{setSelected(undefined);},[employee,brand,app,isSuperadmin,enabled,accessSnapshot]);
  useEffect(()=>{
    setResult(undefined);
    if(!searchable)return;
    const controller=new AbortController();
    const params=new URLSearchParams({brand_id:brand,application_id:app});
    if(isSuperadmin)params.set('q',term);
    coreRequest<Directory>((isSuperadmin?'/me/task-notification-employees?':'/me/task-notification-self?')+params,{signal:controller.signal}).then(value=>{
      if(controller.signal.aborted)return;
      if(!['AVAILABLE','NOT_CONNECTED','UNAVAILABLE'].includes(value.state) || !Array.isArray(value.items) ||
        typeof value.has_more!=='boolean' || value.items.length>(isSuperadmin?20:1) ||
        value.items.some(r=>!r || typeof r.recipient_id!=='string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(r.recipient_id) || typeof r.display_name!=='string' || !r.display_name.trim()) ||
        new Set(value.items.map(r=>r.recipient_id)).size!==value.items.length ||
        (value.state!=='AVAILABLE' && (value.items.length!==0 || value.has_more)) ||
        (!isSuperadmin && (value.has_more || value.state==='AVAILABLE' && value.items.length!==1)))throw Error('Invalid recipient response');
      setResult({key,accessSnapshot,value});
    }).catch(()=>{if(!controller.signal.aborted)setResult({key,accessSnapshot,value:{state:'UNAVAILABLE',items:[],has_more:false}});});
    return ()=>controller.abort();
  },[brand,app,key,searchable,isSuperadmin,term,accessSnapshot]);
  const value=searchable && result?.key===key && result.accessSnapshot===accessSnapshot ? result.value : undefined;
  const choice=value?.state==='AVAILABLE'?(isSuperadmin?value.items.find(r=>selected?.key===key && selected.accessSnapshot===accessSnapshot && selected.id===r.recipient_id):value.items[0]):undefined;
  useEffect(()=>{onSelection?.(choice?{kind:'person',recipient_id:choice.recipient_id}:undefined);},[choice,onSelection]);
  return <div className="dw-task-scope task-create-scope">
    {choice && <input type="hidden" name="recipient_id" value={choice.recipient_id}/>}
    {isSuperadmin && <label>选择接收员工<input type="search" placeholder="搜索员工" maxLength={40} disabled={!enabled}
      value={choice?.display_name??query} onChange={event=>{setQuery(event.target.value);setSelected(undefined);}}/></label>}
    {isSuperadmin && !choice && value?.items.map(r=><button key={r.recipient_id} type="button" className="dw-button"
      onClick={()=>setSelected({key,id:r.recipient_id,accessSnapshot})}>{r.display_name}{value.items.some(o=>o.recipient_id!==r.recipient_id && o.display_name===r.display_name)&&' · '+r.recipient_id}</button>)}
    {!isSuperadmin && enabled && !choice && <small role="status">{!value?'正在核对你的飞书账号…':value.state==='NOT_CONNECTED'?'你的飞书账号尚未绑定。':'暂时无法读取你的飞书账号。'}</small>}
    {isSuperadmin && value && !choice && <small role="status">{value.state==='NOT_CONNECTED'?'员工飞书账号尚未绑定。':value.state==='UNAVAILABLE'?'暂时无法读取员工飞书账号。':!value.items.length?'没有匹配的员工。':value.has_more?'请继续输入以缩小范围。':''}</small>}
  </div>;
}

function localMinute(offset:number){
  const date=new Date(Date.now()+offset*60000);
  return new Date(date.getTime()-date.getTimezoneOffset()*60000).toISOString().slice(0,16);
}

export function TaskTiming({notify,initialPlan,onSchedule,onReminder}:{
  notify:boolean; initialPlan?:string|null; onSchedule?:(planned:string|null)=>void;onReminder?:(reminder:string|null)=>void;
}){
  const [scheduled,setScheduled]=useState(initialPlan!==null && initialPlan!==undefined);
  const [planned,setPlanned]=useState(()=>initialPlan ?? localMinute(60));
  const [reminder,setReminder]=useState(()=>localMinute(50));
  const planTime=new Date(planned).getTime(), reminderTime=new Date(reminder).getTime();
  const now=Date.now();
  const invalidPlan=!Number.isFinite(planTime) || planTime<=now;
  const invalidReminder=!Number.isFinite(reminderTime) || reminderTime<=now || reminderTime>planTime;
  useEffect(()=>{onReminder?.(scheduled?reminder:null);},[scheduled,reminder,onReminder]);
  function chooseMode(schedule:boolean) {
    setScheduled(schedule);
    onSchedule?.(schedule ? planned : null);
  }
  return <>
    <fieldset className="task-create-modes"><legend>执行方式</legend>
      <label><input type="radio" name="runMode" checked={!scheduled} onChange={()=>chooseMode(false)}/>立即执行</label>
      <label><input type="radio" name="runMode" checked={scheduled} onChange={()=>chooseMode(true)}/>定时执行</label>
    </fieldset>
    {scheduled && <div className="dw-task-scope task-create-scope">
      <label>计划执行时间<input type="datetime-local" value={planned} aria-invalid={invalidPlan}
        onChange={event=>{
          setPlanned(event.target.value);
          onSchedule?.(event.target.value);
        }}/></label>
      <label>提醒时间（自定义）<input type="datetime-local" value={reminder} disabled={!notify}
        aria-invalid={notify && invalidReminder} onChange={event=>setReminder(event.target.value)}/></label>
      {invalidPlan?<small role="status">请选择未来的计划执行时间。</small>:notify && invalidReminder &&
        <small role="status">提醒时间须晚于当前时间，且不能晚于计划执行时间。</small>}
    </div>}
  </>;
}
