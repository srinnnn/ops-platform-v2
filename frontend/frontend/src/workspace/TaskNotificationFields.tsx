import React, {useEffect, useState} from 'react';
import {coreRequest} from '../api/core';

export type RecipientChoice = {kind:'person'|'group'; recipient_id:string;include_result?:true;additional_recipient_ids?:string[]};
type Recipient = {recipient_id:string; display_name:string; employee_number?:string; reason?:string};
interface Directory {state:'NOT_CONNECTED'|'UNAVAILABLE'|'AVAILABLE'; items:Recipient[]; has_more:boolean;reason?:string}
type DirectorySource='self'|'employees';
const reasons:Record<string,string>={
  NO_NUMBER:'缺少工号，请联系管理员补齐',
  NO_PERMISSION:'飞书通讯录权限不足，请联系管理员核对',
  CONFLICT:'飞书身份冲突，需管理员核对',
  UNBOUND:'尚未关联飞书账号',
  DISABLED:'员工账号已停用',
  REVOKED:'飞书关联已撤销',
  UNAVAILABLE:'暂时无法核对飞书账号，请稍后重试',
};
function unavailableReason(reason:string|undefined){
  return reason && Object.hasOwn(reasons,reason)?reasons[reason]:reasons.UNAVAILABLE;
}
function employeeLabel(item:Recipient){
  return item.display_name+(item.employee_number?' · '+item.employee_number:'');
}

type FieldProps = {
  employee:string;brand:string;app:string;allowed:boolean;isSuperadmin?:boolean;accessSnapshot?:object;onSelection?:(choice:RecipientChoice|undefined)=>void;
};
async function loadDirectory(brand:string,app:string,source:DirectorySource,signal:AbortSignal,term=''){
  const params=new URLSearchParams({brand_id:brand,application_id:app});
  if(source==='employees')params.set('q',term);
  const value=await coreRequest<Directory>('/me/task-notification-'+source+'?'+params,{signal});
  const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
  if(!['AVAILABLE','NOT_CONNECTED','UNAVAILABLE'].includes(value.state) || !Array.isArray(value.items) ||
    typeof value.has_more!=='boolean' || value.items.length>(source==='self'?1:20) ||
    (value.reason!==undefined && (typeof value.reason!=='string'||value.state==='AVAILABLE')) ||
    (value.state!=='AVAILABLE' && (value.items.length!==0 || value.has_more)) ||
    (source!=='employees' && value.has_more) ||
    (source==='self' && value.state==='AVAILABLE' && value.items.length!==1))throw Error('Invalid recipient response');
  const seen=new Set<string>();
  for(const item of value.items){
    if(!item || typeof item.display_name!=='string' || !item.display_name.trim() ||
      item.employee_number!==undefined && typeof item.employee_number!=='string')throw Error('Invalid employee');
    if(source==='employees' && item.recipient_id==='' && typeof item.reason==='string' && item.reason)continue;
    if(typeof item.recipient_id!=='string' || !uuid.test(item.recipient_id) || seen.has(item.recipient_id) ||
      item.reason!==undefined)throw Error('Invalid recipient');
    seen.add(item.recipient_id);
  }
  return value;
}
function useDirectory({employee,brand,app,allowed,accessSnapshot}:FieldProps, search:boolean, query:string) {
  const [result,setResult]=useState<{key:string;accessSnapshot?:object;value:Directory}>();
  const term=search?query.trim():'';
  const key=JSON.stringify([employee,brand,app,search,term]);
  const enabled=allowed && Boolean(employee && brand && app);
  const searchable=enabled && (!search || [...term].length>=2 && [...term].length<=40);

  useEffect(()=>{
    setResult(undefined);
    if(!searchable)return;
    const controller=new AbortController();
    loadDirectory(brand,app,search?'employees':'self',controller.signal,term).then(value=>{
      if(!controller.signal.aborted)setResult({key,accessSnapshot,value});
    }).catch(()=>{if(!controller.signal.aborted)setResult({key,accessSnapshot,value:{state:'UNAVAILABLE',items:[],has_more:false}});});
    return ()=>controller.abort();
  },[brand,app,key,searchable,search,term,accessSnapshot]);
  const value=searchable && result?.key===key && result.accessSnapshot===accessSnapshot ? result.value : undefined;
  return {value,key,enabled};
}

export default function TaskNotificationFields(props:FieldProps) {
  const {employee,brand,app,isSuperadmin=false,accessSnapshot,onSelection}=props;
  const [query,setQuery]=useState('');
  const [selected,setSelected]=useState<{key:string;id:string;accessSnapshot?:object}>();
  const {value,key,enabled}=useDirectory(props,isSuperadmin,query);
  useEffect(()=>{setSelected(undefined);},[employee,brand,app,isSuperadmin,enabled,accessSnapshot]);
  const choice=value?.state==='AVAILABLE'?(isSuperadmin?value.items.find(r=>selected?.key===key && selected.accessSnapshot===accessSnapshot && selected.id===r.recipient_id):value.items[0]):undefined;
  useEffect(()=>{onSelection?.(choice?{kind:'person',recipient_id:choice.recipient_id}:undefined);},[choice,onSelection]);
  return <div className="dw-task-scope task-create-scope">
    {choice && <input type="hidden" name="recipient_id" value={choice.recipient_id}/>}
    {isSuperadmin && <label>选择接收员工<input type="search" placeholder="搜索员工" maxLength={40} disabled={!enabled}
      value={choice?.display_name??query} onChange={event=>{setQuery(event.target.value);setSelected(undefined);}}/></label>}
    {isSuperadmin && !choice && value?.items.map((r,index)=><button disabled={!r.recipient_id} key={r.recipient_id || 'unbound-'+index} type="button" className="dw-button"
      onClick={()=>setSelected({key,id:r.recipient_id,accessSnapshot})}>{employeeLabel(r)}{!r.recipient_id?' · '+unavailableReason(r.reason):!r.employee_number && value.items.some(o=>o!==r && o.display_name===r.display_name)&&' · '+r.recipient_id}</button>)}
    {!isSuperadmin && enabled && !choice && <small role="status">{!value?'正在核对你的飞书账号…':value.reason?unavailableReason(value.reason)+'。':value.state==='NOT_CONNECTED'?'你的飞书账号尚未绑定。':'暂时无法读取你的飞书账号。'}</small>}
    {isSuperadmin && value && !choice && <small role="status">{value.state==='NOT_CONNECTED'?'员工飞书账号尚未绑定。':value.state==='UNAVAILABLE'?'暂时无法读取员工飞书账号。':!value.items.length?'没有匹配的员工。':value.has_more?'请继续输入以缩小范围。':''}</small>}
  </div>;
}

// Keep only the draft in this dialog. A row is sendable only after its exact
// binding has been found in the current, authorized directory.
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
