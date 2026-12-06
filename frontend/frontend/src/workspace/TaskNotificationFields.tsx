import React, {useEffect, useId, useState} from 'react';
import {coreRequest} from '../api/core';

export type RecipientChoice = {kind:'person'|'group'; recipient_id:string};
type Recipient = {recipient_id:string; display_name:string};
interface Directory {state:'NOT_CONNECTED'|'UNAVAILABLE'|'AVAILABLE'; items:Recipient[]; has_more:boolean}

export default function TaskNotificationFields({brand,app,allowed,accessSnapshot,onSelection}:{
  brand:string;app:string;allowed:boolean;accessSnapshot?:object;onSelection?:(choice:RecipientChoice|undefined)=>void;
}) {
  const [kind,setKind]=useState<'person'|'group'>('person');
  const [query,setQuery]=useState('');
  const [selected,setSelected]=useState<Recipient>();
  const [result,setResult]=useState<{key:string;accessSnapshot?:object;value:Directory}>();
  const listId=useId();
  const term=query.trim();
  const key=JSON.stringify([brand,app,kind,term]);
  const searchable=allowed && [...term].length>=2 && [...term].length<=40;
  useEffect(()=>{
    setResult(undefined);
    setSelected(undefined);
    if(!searchable)return;
    const controller=new AbortController();
    const timer=setTimeout(()=>{
      const params=new URLSearchParams({brand_id:brand,application_id:app,kind,q:term});
      coreRequest<Directory>('/me/task-notification-recipients?'+params,{signal:controller.signal}).then(value=>{
        if(controller.signal.aborted)return;
        if(!['AVAILABLE','NOT_CONNECTED','UNAVAILABLE'].includes(value.state) || !Array.isArray(value.items) ||
          typeof value.has_more!=='boolean' || value.items.length>20 ||
          value.items.some(r=>!r || typeof r.recipient_id!=='string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(r.recipient_id) || typeof r.display_name!=='string' || !r.display_name.trim()) ||
          new Set(value.items.map(r=>r.recipient_id)).size!==value.items.length ||
          (value.state!=='AVAILABLE' && (value.items.length || value.has_more)))throw Error('Invalid recipient directory');
        setResult({key,accessSnapshot,value});
      }).catch(()=>{if(!controller.signal.aborted)setResult({key,accessSnapshot,value:{state:'UNAVAILABLE',items:[],has_more:false}});});
    },200);
    return ()=>{clearTimeout(timer);controller.abort();};
  },[brand,app,kind,term,key,searchable,accessSnapshot]);
  const value=searchable && result?.key===key && result.accessSnapshot===accessSnapshot ? result.value : undefined;
  const choice=value?.items.find(r=>r.recipient_id===selected?.recipient_id);
  useEffect(()=>{onSelection?.(choice?{kind,recipient_id:choice.recipient_id}:undefined);},[choice,kind,onSelection]);
  return <div className="dw-task-scope task-create-scope">
    <label>飞书接收对象<select value={kind} onChange={event=>{
      setKind(event.target.value==='group'?'group':'person');setQuery('');setSelected(undefined);
    }}><option value="person">个人</option><option value="group">群聊</option></select></label>
    <div>{choice && <input type="hidden" name="recipient_id" value={choice.recipient_id}/>}
      <label>选择接收对象<input type="search" maxLength={40} value={choice?.display_name ?? query}
      disabled={!allowed} placeholder={kind==='person'?'搜索并选择联系人':'搜索并选择群聊'}
      aria-controls={listId} onChange={event=>{setSelected(undefined);setQuery(event.target.value);}}/></label>
      <div id={listId}>{!choice && value?.items.map(r=><button key={r.recipient_id} type="button" className="dw-button"
        onClick={()=>setSelected(r)}>{r.display_name}{value.items.some(other=>other.recipient_id!==r.recipient_id && other.display_name===r.display_name) && ' · '+r.recipient_id}</button>)}</div>
      {value && !choice && <small role="status">{value.state==='NOT_CONNECTED'?'飞书接收对象目录尚未接入。'
        :value.state==='UNAVAILABLE'?'暂时无法读取接收对象。':!value.items.length?'没有匹配的接收对象。'
        :value.has_more?'请继续输入以缩小范围。':''}</small>}
    </div>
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
