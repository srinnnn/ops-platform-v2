import React, {useEffect, useState} from 'react';
import {registeredReviewTool} from './reviewEnrollment';
import {coreRequest} from '../api/core';

export type RecipientChoice = {kind:'person'|'group'; recipient_id:string;include_result?:true;additional_recipient_ids?:string[]};
type Recipient = {recipient_id:string; display_name:string; employee_number?:string; reason?:string};
interface Directory {state:'NOT_CONNECTED'|'UNAVAILABLE'|'AVAILABLE'; items:Recipient[]; has_more:boolean;reason?:string}
type DirectorySource='self'|'employees'|'last';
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
  scheduledReview?:boolean;
  draftRef?:React.RefObject<RecipientDraft|null>;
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
  const {employee,brand,app,isSuperadmin=false}=props;
  const review=app==='p4-anf-hco-review' && ['e4df136a99874a164cf5910e8f8921c9','ac21743329a6a4f80f7be4438c19c5ef'].includes(brand);
  if(registeredReviewTool(brand,app))return <ReviewRecipients key={JSON.stringify([employee,brand,app,isSuperadmin])} {...props} keepOwner/>;
  return review?<ReviewRecipients key={JSON.stringify([employee,brand,app,isSuperadmin])} {...props}/>:<SingleRecipient {...props}/>;
}

function SingleRecipient(props:FieldProps) {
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
export type RecipientDraft={id:string;owner:boolean;term:string}[];
type DraftRow=RecipientDraft[number] & {item?:Recipient};
type ReviewDraft={self?:Directory;snapshot?:object;rows:DraftRow[]};
function draftRow(item:Recipient,owner:Recipient|undefined,query=''):DraftRow{
  const term=[item.employee_number, item.display_name, query].map(value=>value?.trim())
    .find(value=>value && [...value].length>=2 && [...value].length<=40)??'';
  return {id:item.recipient_id,owner:item.recipient_id===owner?.recipient_id,term,item};
}
async function checkRows(rows:DraftRow[],owner:Recipient|undefined,brand:string,app:string,signal:AbortSignal){
  const searches=new Map<string,Promise<Directory|undefined>>();
  return Promise.all(rows.map(async ({id,term,owner:isOwner})=>{
    let item:Recipient|undefined;
    if(isOwner){
      if(owner?.recipient_id===id)item=owner;
    }else if(term && id!==owner?.recipient_id){
      if(!searches.has(term))searches.set(term,loadDirectory(brand,app,'employees',signal,term).catch(()=>undefined));
      const found=await searches.get(term);
      item=found?.items.find(candidate=>candidate.recipient_id===id);
    }
    return {id,term,owner:isOwner,item};
  }));
}

function ReviewRecipients(props:FieldProps & {keepOwner?:boolean}) {
  const {keepOwner}=props;
  const {brand,app,accessSnapshot,onSelection}=props;
  const [search,setSearch]=useState({query:'',accessSnapshot});
  const query=search.accessSnapshot===accessSnapshot?search.query:'';
  const {value:self,enabled}=useDirectory(props,false,'');
  const owner=self?.items[0];
  const {draftRef}=props;
  const [draft,setDraft]=useState<ReviewDraft|undefined>(()=>draftRef?.current?{rows:draftRef.current}:undefined);
  useEffect(()=>{
    if(draftRef && draft)draftRef.current=draft.rows.map(({id,owner,term})=>({id,owner,term}));
  },[draftRef,draft]);
  const [checking,setChecking]=useState(false);
  const [notice,setNotice]=useState('');
  const pending=React.useRef<AbortController|null>(null);
  const ready=Boolean(self && self.state!=='UNAVAILABLE' && (!keepOwner || owner));
  const fresh=ready && draft?.self===self && draft?.snapshot===accessSnapshot;
  const rows=fresh?draft?.rows:undefined;
  const canSearch=ready && (fresh || !draft && !owner);
  const {value:matches}=useDirectory(props,true,canSearch?query:'');
  useEffect(()=>{
    setNotice('');
    setChecking(false);
    setSearch({query:'',accessSnapshot});
    return ()=>{pending.current?.abort();pending.current=null;};
  },[accessSnapshot,enabled]);
  useEffect(()=>{
    if(!ready || !self || fresh)return;
    if(!draft){
      if(owner)setDraft({self,snapshot:accessSnapshot,rows:[draftRow(owner,owner)]});
      return;
    }
    const controller=new AbortController();
    void checkRows(draft.rows,owner,brand,app,controller.signal).then(verified=>{
      if(!controller.signal.aborted)setDraft({self,snapshot:accessSnapshot,rows:verified});
    });
    return ()=>controller.abort();
  },[ready,self,owner,draft,fresh,accessSnapshot,brand,app]);
  async function reuseLast(){
    if(!canSearch || !self || pending.current)return;
    const controller=new AbortController();
    pending.current=controller;
    setChecking(true);
    setNotice('');
    try{
      const last=await loadDirectory(brand,app,'last',controller.signal);
      if(controller.signal.aborted)return;
      if(last.state==='UNAVAILABLE')throw Error('Unavailable');
      if(!last.items.length){
        setNotice('上次没有可复用的接收人，当前选择已保留。');
        return;
      }
      const recipients=keepOwner&&owner?[owner,...last.items.filter(item=>item.recipient_id!==owner.recipient_id)]:last.items;
      if(recipients.length>20){setNotice('加上本人后超过 20 人，当前选择已保留。请手动选择接收人。');return;}
      setSearch({query:'',accessSnapshot});
      setDraft({self,snapshot:accessSnapshot,rows:recipients.map(item=>draftRow(item,owner))});
      setNotice('已按当前权限选中 '+recipients.length+' 人，请核对名单。');
    }catch{
      if(!controller.signal.aborted)setNotice('暂时无法核对上次的名单，当前选择已保留，请稍后重试。');
    }finally{
      if(!controller.signal.aborted){pending.current=null;setChecking(false);}
    }
  }
  const missing=rows?.some(row=>!row.item);
  const changedOwner=keepOwner && rows && rows[0]?.id!==owner?.recipient_id;
  useEffect(()=>{
    if(!rows?.length || checking || missing || changedOwner){onSelection?.(undefined);return;}
    const [first,...others]=rows;
    onSelection?.({kind:'person',recipient_id:first.id,include_result:true,
      ...(others.length?{additional_recipient_ids:others.map(row=>row.id)}:{})});
  },[rows,onSelection,checking,missing,changedOwner]);
  const selected=new Set(rows?.map(row=>row.id));
  const items=rows?.flatMap(row=>row.item?[row.item]:[])??[];
  const candidates=matches?.items.filter(item=>!selected.has(item.recipient_id) && item.recipient_id!==owner?.recipient_id)??[];
  const choices=[...(owner && fresh && !rows?.some(row=>row.id===owner.recipient_id && !row.item)?[owner]:[]),...items.filter(item=>item.recipient_id!==owner?.recipient_id),...candidates];
  function update(next:DraftRow[]){
    if(!canSearch || !self || checking)return;
    setNotice('');
    setDraft({self,snapshot:accessSnapshot,rows:next});
  }
  return <div className="dw-task-scope task-create-scope task-create-recipients" role="group" aria-label="飞书接收人">
    <small>{keepOwner?'本人必选，还可选择最多 19 名同事接收复查结论。':props.scheduledReview?'所选员工只接收复查结论。':'所选员工会收到任务提醒和复查结论。'}登录授权提醒和结果文件入口仅发送给任务本人。</small>
    {enabled && !owner && <small role="status">{!self?'正在核对你的飞书账号…':
      self.state==='UNAVAILABLE'?'暂时无法核对你的飞书账号，已暂停创建。稍后会自动重试。':
      keepOwner?'本人飞书账号尚未绑定或不可用，请核对账号后重试。':'本人无法接收提醒，'+unavailableReason(self.reason ?? 'UNBOUND')+'。可选择其他员工或取消勾选飞书通知。'}</small>}
    <label>添加接收人<input type="search" placeholder="输入姓名或工号，至少两个字符" maxLength={40}
      disabled={!canSearch || checking} value={query} onChange={event=>setSearch({query:event.target.value,accessSnapshot})}/></label>
    <button className="dw-button" type="button" disabled={!canSearch || checking}
      onClick={()=>void reuseLast()}>{checking?'正在核对权限…':'使用上次接收人'}</button>
    {notice && <small role="status">{notice}</small>}
    {ready && draft && !fresh && <small role="status">正在核对已选接收人…</small>}
    {changedOwner?<small role="alert">本人的飞书关联已变化，请重新打开创建窗口并核对名单。</small>:
      missing && <small role="alert">部分接收人暂时无法确认，已暂停创建。请等待自动重试，或取消勾选未确认的接收人后重新选择。</small>}
    {rows?.map((row,index)=>!row.item && <label key={row.id}><input type="checkbox" checked
      disabled={checking || Boolean(keepOwner && row.owner)}
      onChange={()=>update(rows.filter(r=>r!==row))}/>第 {index+1} 位接收人未确认</label>)}
    {choices.map((item,index)=>{
      const checked=selected.has(item.recipient_id);
      const ambiguous=item!==owner && !item.employee_number && choices.some(i=>i!==item && i.display_name===item.display_name);
      return <label key={item.recipient_id || 'unbound-'+index}><input type="checkbox" checked={checked}
        disabled={!canSearch || Boolean(keepOwner && item===owner) || checking || !item.recipient_id || !checked && (selected.size>=20 || ambiguous)}
        onChange={()=>update(checked?(rows??[]).filter(row=>row.id!==item.recipient_id):[...(rows??[]),draftRow(item,owner,query)])}/>
        {item===owner?'本人 · ':''}{employeeLabel(item)}
        {!item.recipient_id?' · '+unavailableReason(item.reason):ambiguous?' · 同名，请核对工号':''}</label>;
    })}
    <small role="status">{selected.size===20?'已选满 20 人。':matches && matches.state!=='AVAILABLE'?unavailableReason(matches.reason)+'。':
      matches && !matches.items.length?'没有匹配的员工。':matches?.has_more?'请继续输入以缩小范围。':
      query.trim() && !matches?([...query.trim()].length<2?'请至少输入两个字符。':'正在查找员工…'):canSearch && !selected.size?'请至少选择一名接收人。':''}</small>
  </div>;
}

function localMinute(offset:number){
  const date=new Date(Date.now()+offset*60000);
  return new Date(date.getTime()-date.getTimezoneOffset()*60000).toISOString().slice(0,16);
}

export function TaskTiming({notify,review=false,initialPlan,onSchedule,onReminder}:{
  notify:boolean; review?:boolean; initialPlan?:string|null; onSchedule?:(planned:string|null)=>void;onReminder?:(reminder:string|null)=>void;
}){
  const [scheduled,setScheduled]=useState(initialPlan!==null && initialPlan!==undefined);
  const [planned,setPlanned]=useState(()=>initialPlan ?? localMinute(60));
  const [reminder,setReminder]=useState(()=>localMinute(50));
  const planTime=new Date(planned).getTime(), reminderTime=new Date(reminder).getTime();
  const now=Date.now();
  const invalidPlan=!Number.isFinite(planTime) || planTime<=now;
  const invalidReminder=!Number.isFinite(reminderTime) || reminderTime<=now || reminderTime>planTime;
  useEffect(()=>{onReminder?.(scheduled&&!review?reminder:null);},[scheduled,review,reminder,onReminder]);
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
      {review ? <small>已绑定飞书的任务本人将在执行前 5 分钟收到提醒。不足 5 分钟时，创建后即安排发送。</small> : <label>提醒时间（自定义）<input type="datetime-local" value={reminder} disabled={!notify}
        aria-invalid={notify && invalidReminder} onChange={event=>setReminder(event.target.value)}/></label>}
      {invalidPlan?<small role="status">请选择未来的计划执行时间。</small>:!review && notify && invalidReminder &&
        <small role="status">提醒时间须晚于当前时间，且不能晚于计划执行时间。</small>}
    </div>}
  </>;
}
