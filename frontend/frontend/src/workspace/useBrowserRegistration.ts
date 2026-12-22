import {useEffect,useRef,useState} from 'react';
import {browserRegistration} from '../api/anfBrowserJobs';
import type {ReviewCollection} from '../api/reviewCollections';

export type Registration='checking'|'registered'|'missing'|'unknown';

// The dispatch exists before plugin registration. Only the owner's exact job
// can establish whether the second step happened.
export function useBrowserRegistration(task:ReviewCollection|undefined,actorId?:string,known?:'checking'|'registered'){
  const [result,setResult]=useState<{key:string;status:Registration}>();
  const inFlight=useRef<AbortController|null>(null);
  const pending=task?.execution_device==='browser' && (task.state==='QUEUED'||task.state==='SCHEDULED');
  const key=pending && actorId && actorId===task.employee_id && task.execution_id
    ?JSON.stringify([actorId,task.brand_id,task.task_id,task.execution_id]):undefined;
  // 同一原单的轮询会返回新对象，不能因此中断尚未返回的登记查询。
  useEffect(()=>{
    setResult(undefined);
    return ()=>{inFlight.current?.abort();inFlight.current=null;};
  },[key,known]);
  useEffect(()=>{
    if(!key||!task?.execution_id||known||inFlight.current)return;
    const controller=new AbortController();
    inFlight.current=controller;
    const finish=(status:Registration)=>{
      if(inFlight.current!==controller)return;
      inFlight.current=null;
      setResult({key,status});
    };
    browserRegistration({brand_id:task.brand_id,task_id:task.task_id,execution_id:task.execution_id},controller.signal)
      .then(finish,()=>finish('unknown'));
  },[key,task,known]);
  if(!pending)return;
  if(!key)return 'unknown';
  return known??(result?.key===key?result.status:'checking');
}
