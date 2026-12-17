import {useEffect,useRef,useState} from 'react';
import {ApiError,coreRequest} from '../api/core';
import {platformTasksChanged,type DispatchRow} from '../api/platformTasks';

const path='/automation/my-review-schedules';
type Schedule=Pick<DispatchRow,'execution_id'|'task_id'|'brand_id'|'application_id'> & {
  schedule_id:string; due_at:string; status:string;
};

async function readPlan(row:DispatchRow,signal:AbortSignal) {
  const data=await coreRequest<{items:Schedule[]}>(path,{signal});
  const same=data.items.filter(item=>item.execution_id===row.execution_id);
  const item=same[0];
  if(same.length!==1 || !item || typeof item.schedule_id!=='string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(item.schedule_id) ||
    item.task_id!==row.task_id || item.brand_id!==row.brand_id || item.application_id!==row.application_id ||
    !row.scheduled_for || Date.parse(item.due_at)!==Date.parse(row.scheduled_for))return;
  return item;
}

// Use the existing plan row. The employee-scoped schedule owns cancellation until dispatch.
export default function ReviewScheduleCancellation({row}:{row:DispatchRow}) {
  const [phase,setPhase]=useState<'idle'|'confirm'|'check'|'finished'>('idle');
  const [busy,setBusy]=useState(false),[message,setMessage]=useState('');
  const pending=useRef<AbortController|null>(null);
  const sent=useRef<string|undefined>(undefined);
  useEffect(()=>()=>pending.current?.abort(),[]);
  async function change() {
    if(pending.current)return;
    if(phase==='idle'){setPhase('confirm');return;}
    const controller=new AbortController(),{signal}=controller;
    pending.current=controller;setBusy(true);setMessage('');
    try {
      let plan=await readPlan(row,signal);
      if(!plan || (sent.current&&sent.current!==plan.schedule_id))throw Error();
      if(phase==='check'&&!sent.current&&plan.status==='SCHEDULED'){
        setPhase('confirm');
        return;
      }
      if(phase==='confirm'&&!sent.current&&plan.status==='SCHEDULED') {
        const id=plan.schedule_id;
        signal.throwIfAborted();
        sent.current=id;
        try {
          await coreRequest(path+'/'+encodeURIComponent(id)+'/cancellations',{method:'POST',body:{},signal});
        } catch(error) {
          if(signal.aborted || error instanceof ApiError && [401,403].includes(error.status))throw error;
        }
        plan=await readPlan(row,signal);
        if(plan?.schedule_id!==id)throw Error();
      }
      if(signal.aborted)return;
      if(plan.status==='CANCELLED'||plan.status==='DISPATCHED'||plan.status==='BLOCKED'){
        setMessage(plan.status==='CANCELLED'?'复查计划已取消。':'计划状态已改变，请在原任务中核对进度。');
        setPhase('finished');
        window.dispatchEvent(new Event(platformTasksChanged));
      } else throw Error();
    } catch(error) {
      if(signal.aborted)return;
      setPhase('check');
      setMessage(error instanceof ApiError&&[401,403].includes(error.status)
        ?'当前账号无法核对原计划，请确认登录账号和权限。':sent.current?
          '取消结果待核实，请核对原计划状态。':'暂时无法核对原计划，尚未提交取消。请重新核对。');
    } finally {
      if(!signal.aborted){pending.current=null;setBusy(false);}
    }
  }
  return <>
    {message&&<p role="status">{message}</p>}
    {phase==='confirm'&&<p>取消后，这次复查将不再按计划执行。</p>}
    {phase!=='finished'&&<button type="button" className="dw-button" disabled={busy} onClick={()=>void change()}>
      {busy?'正在核对…':phase==='confirm'?'确认取消':phase==='check'?'核对原计划':'取消复查计划'}
    </button>}
    {phase==='confirm'&&!busy&&<button type="button" className="quiet" onClick={()=>setPhase('idle')}>保留计划</button>}
  </>;
}
