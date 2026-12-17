import {useLayoutEffect,useRef,useState} from 'react';
import {ApiError,coreRequest} from '../api/core';
import {referenceId} from '../api/p4';
import {dispatchLabel,platformTasksChanged} from '../api/platformTasks';

type Task={execution_id?:string;task_id:string;brand_id:string;application_id:string;shop_id?:string;state:string};
const deviceLabels={READY:'可接单',BUSY:'忙碌中',OFFLINE:'已离线',UNKNOWN:'待核实',QUARANTINED:'已暂停接单'};
const modes={AUTO:'系统自动收尾',MANUAL:'人工处理',NONE:'暂无恢复记录'};
const brands:Record<string,string>={e4df136a99874a164cf5910e8f8921c9:'AF',ac21743329a6a4f80f7be4438c19c5ef:'HCO',b3fcfcc319ba669fae2a92780cc62601:'BAPE'};
const actions={UNLOCK:'强制解锁',CANCEL:'取消任务'};
type Action=keyof typeof actions;
type Recovery=Required<Task>&{
  revision:number;store_held:boolean;device_status:keyof typeof deviceLabels;device_suffix:string;
  closure_received:boolean;last_heartbeat_at:string|null;can_unlock:boolean;can_cancel:boolean;recovery_mode:keyof typeof modes;
};
const applicable=new Set(['QUEUED','CLAIMED','RUNNING','WAITING_FOR_USER','AUTH_EXPIRED','UPLOAD_PENDING','VALIDATING','ARCHIVE_PENDING',
  'UNKNOWN','OUTCOME_UNKNOWN','CLEANUP_PENDING','CANCEL_REQUESTED','CANCELLED','INCOMPLETE','FAILED','QUARANTINED']);
function valid(task:Task,row:Recovery){
  return row && row.execution_id===task.execution_id && row.task_id===task.task_id && row.brand_id===task.brand_id &&
    row.application_id===task.application_id && (!task.shop_id||row.shop_id===task.shop_id) &&
    typeof row.shop_id==='string' && typeof row.device_suffix==='string' && row.device_suffix.length<=12 &&
    Number.isSafeInteger(row.revision) && row.revision>0 && typeof row.state==='string' &&
    typeof row.device_status==='string' && Object.hasOwn(deviceLabels,row.device_status) &&
    typeof row.recovery_mode==='string' && Object.hasOwn(modes,row.recovery_mode) &&
    [row.store_held,row.closure_received,row.can_unlock,row.can_cancel].every(value=>typeof value==='boolean') &&
    (row.last_heartbeat_at===null || typeof row.last_heartbeat_at==='string' && Number.isFinite(Date.parse(row.last_heartbeat_at)));
}
function allowed(row:Recovery,action:Action){
  return action==='UNLOCK' ? row.can_unlock && row.store_held && !!row.device_suffix && !!row.shop_id :
    row.can_cancel && row.state==='QUEUED' && !row.store_held;
}

export default function ReviewRecovery({task,storeHeld}:{task:Task & {execution_device?:'browser'|'employee'};storeHeld?:boolean}){
  if(task.execution_device==='browser')return null;
  const completed=['COMPLETED','EXECUTION_COMPLETED'].includes(task.state);
  if(!(applicable.has(task.state)||completed&&storeHeld===true)||!referenceId(task.execution_id)||!referenceId(task.task_id)||!referenceId(task.brand_id))return null;
  const key=JSON.stringify([task.brand_id,task.application_id,task.task_id,task.execution_id,task.shop_id]);
  return <RecoveryPanel key={key} task={task} execution={task.execution_id} readOnly={completed}/>;
}

function RecoveryPanel({task,execution,readOnly}:{task:Task;execution:string;readOnly:boolean}){
  const [open,setOpen]=useState(false);
  const [row,setRow]=useState<Recovery>();
  const [action,setAction]=useState<Action>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const request=useRef<AbortController|null>(null);
  const pending=useRef<{action:Action;revision:number}|undefined>(undefined);
  const path='/automation/review-recovery/'+encodeURIComponent(execution);
  useLayoutEffect(()=>()=>request.current?.abort(),[]);

  async function check(write?:Action){
    if(request.current||write&&(readOnly||!row||pending.current||write!==action||!allowed(row,write)))return;
    const controller=new AbortController();
    request.current=controller;
    setAction(undefined);setBusy(true);setError('');
    const signal=()=>AbortSignal.any([controller.signal,AbortSignal.timeout(15000)]);
    try{
      if(write&&row){
        pending.current={action:write,revision:row.revision};
        try{
          await coreRequest(path,{method:'POST',signal:signal(),body:{brand_id:task.brand_id,task_id:task.task_id,
            expected_revision:row.revision,idempotency_key:crypto.randomUUID(),action:write}});
        }catch(cause){
          if(cause instanceof ApiError && cause.outcome==='NOT_APPLIED'){
            pending.current=undefined;
            setError('本次操作未生效，请核对最新状态和操作权限。');
          }
        }
      }
      if(controller.signal.aborted)return;
      const next=await coreRequest<Recovery>(path+'?'+new URLSearchParams({brand_id:task.brand_id}),{signal:signal()});
      if(controller.signal.aborted)return;
      if(!valid(task,next)||row&&next.revision<row.revision)throw Error();
      setRow(next);
      const sent=pending.current;
      if(sent){
        const confirmed=next.revision>sent.revision && (sent.action==='CANCEL'?next.state==='CANCELLED':
          !next.store_held && next.closure_received && next.recovery_mode==='MANUAL');
        if(confirmed){
          pending.current=undefined;
          window.dispatchEvent(new Event(platformTasksChanged));
        }else setError('操作结果待确认，请重新核实原任务，勿重复提交。');
      }
    }catch{
      if(controller.signal.aborted)return;
      setRow(undefined);
      setError(pending.current?'操作结果待确认，请重新核实原任务，勿重复提交。':'暂时无法核实店铺和电脑状态，请核对任务和访问权限。');
    }finally{
      request.current=null;
      if(!controller.signal.aborted)setBusy(false);
    }
  }

  const device=row?.device_suffix?'尾号 '+row.device_suffix:row?.state==='QUEUED'?'尚未领取':'待核实';
  const label=row&&(row.state==='QUEUED'?'尚未领取':dispatchLabel(row.state));
  return <section aria-label="店铺和电脑状态">
    <button type="button" className="dw-button" aria-expanded={open} disabled={busy} onClick={()=>{
      setOpen(!open);setAction(undefined);if(!open)void check();
    }}>{open?'收起店铺和电脑状态':'核实店铺和电脑状态'}</button>
    {open&&<>
      {busy&&<p role="status">正在核实原任务和占用情况…</p>}
      {error&&<p role="alert">{error}</p>}
      {row&&<>
        <dl className="dw-dispatch-detail">
          <dt>执行状态</dt><dd>{label===row.state?'待核实':label}</dd>
          <dt>店铺</dt><dd>{row.shop_id||'待核实'} · {row.store_held?'本任务占用中':'本任务未占用'}</dd>
          <dt>员工机</dt><dd>{device} · {deviceLabels[row.device_status]}</dd>
          <dt>最近连接</dt><dd>{row.last_heartbeat_at?new Date(row.last_heartbeat_at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'}):'待核实'}</dd>
          <dt>收尾回执</dt><dd>{row.closure_received?'已收到':'尚未收到'}</dd>
          <dt>恢复方式</dt><dd>{modes[row.recovery_mode]}</dd>
        </dl>
        {row.store_held&&!row.closure_received&&!row.can_unlock&&<p>请保持原电脑联网，等待系统核实本次采集已停止。仅凭超时不能解锁。</p>}
        {!readOnly && action?<div role="group" aria-label={'确认'+actions[action]}>
          <p>将{action==='UNLOCK'?'结束旧执行并释放店铺占用':'取消尚未领取的任务'}。品牌 {brands[row.brand_id]||'待核实'}，任务 {row.task_id}，店铺 {row.shop_id||'待核实'}，电脑{device}。</p>
          <p>此操作无法撤回已向商家提交的操作。</p>
          <button type="button" disabled={busy} onClick={()=>void check(action)}>确认{actions[action]}</button>
          <button type="button" disabled={busy} onClick={()=>setAction(undefined)}>暂不处理</button>
        </div>:!readOnly&&!busy&&!pending.current&&(['CANCEL','UNLOCK'] as const).filter(item=>allowed(row,item)).map(item=>
          <button type="button" key={item} onClick={()=>setAction(item)}>{actions[item]}</button>)}
      </>}
      <button type="button" disabled={busy} onClick={()=>void check()}>重新核实</button>
    </>}
  </section>;
}
