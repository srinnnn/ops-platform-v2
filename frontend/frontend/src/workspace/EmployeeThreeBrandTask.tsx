import React,{useCallback,useEffect,useState,useRef} from 'react';
import {useAuth} from '../auth/AuthProvider.jsx';
import type {DispatchRow} from '../api/platformTasks';
import type {Application,Brand} from './catalog';
import {registeredReviewTool,reviewRequest} from './reviewEnrollment';
import {assertReviewTask,confirmReviewTask,readReviewSubmission,reviewSettingsConfirmed,renewReviewSetting,type ReviewTask} from './reviewTaskSubmission';
import {TaskStepNotApplied} from '../api/taskStepFailure';
import PilotReview from './PilotReview';
import EnrolledReview from './EnrolledReview';
import TaskNotificationHistory from './TaskNotificationHistory';

export default function EmployeeThreeBrandTask({row,apps}:{row:DispatchRow;apps:Application[];brands:Brand[]}){
  const {user}=useAuth(),actor=user?.employee_id??'';
  const app=apps.find(a=>a.active&&a.module_id==='P4'&&a.application_id===row.application_id);
  const tool=registeredReviewTool(row.brand_id,row.application_id),canRead=!!app?.actions.includes('view');
  const key=JSON.stringify([actor,user?.revision,row.brand_id,row.application_id,row.task_id,row.execution_id,row.state,app?.revision,app?.actions]);
  const [value,setValue]=useState<{key:string;task:ReviewTask;ready:boolean}>(),[error,setError]=useState(''),[version,refresh]=useState(0);
  const work=useRef<AbortController|null>(null);
  useEffect(()=>()=>work.current?.abort(),[key]);
  const [step,setStep]=useState<'name'|'notification'>(),[busy,setBusy]=useState(false);
  const current=value?.key===key?value:undefined;
  useEffect(()=>{setError('');setStep(undefined);},[key]);
  const denied=useCallback((e:unknown)=>setError(e instanceof Error?e.message:'无法核实当前任务。'),[]);
  useEffect(()=>{
    const c=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;setValue(previous=>previous?.key===key?previous:undefined);
    if(!actor||!canRead||!tool)return;
    reviewRequest('tasks/'+encodeURIComponent(row.task_id),c.signal).then(async task=>{
      const scope={employee_id:actor,brand_id:row.brand_id,application_id:row.application_id,shop_id:task.shop_id};
      assertReviewTask(scope,task,row.task_id);if(task.execution_id!==row.execution_id)throw Error('任务与原执行编号不符。');
      let ready=false;try{ready=await reviewSettingsConfirmed(scope,task,c.signal);}catch{/* Unknown settings never enable the employee client. */}
      if(!c.signal.aborted){setValue({key,task,ready});if(!['COMPLETED','FAILED','CANCELLED','INCOMPLETE'].includes(task.state))timer=setTimeout(()=>refresh(n=>n+1),5000);}
    }).catch(e=>{if(!c.signal.aborted)denied(e);});
    return()=>{c.abort();clearTimeout(timer);};
  },[key,canRead,tool,actor,row.task_id,row.execution_id,row.brand_id,row.application_id,version,denied]);
  if(!actor||!canRead||!tool)return <p role="alert">当前账号无权查看此任务。</p>;
  const canWrite=['view','execute','file.upload'].every(a=>app!.actions.includes(a));
  if(!current)return <p role={error?'alert':'status'}>{error||'正在读取任务详情…'}</p>;
  const scope={employee_id:actor,brand_id:row.brand_id,application_id:row.application_id,shop_id:current.task.shop_id};
  let pending=false;try{pending=!!readReviewSubmission(scope,row.task_id);}catch{/* Preserve the invalid journal; do not invent another task. */}
  async function resume(){setBusy(true);setError('');const c=new AbortController();work.current=c;try{
    if(step)await renewReviewSetting(scope,row.task_id,step,c.signal);
    await confirmReviewTask(scope,current!.task,c.signal);setStep(undefined);refresh(n=>n+1);
  }catch(e){if(e instanceof TaskStepNotApplied)setStep(e.step);denied(e);}finally{if(work.current===c)work.current=null;if(!c.signal.aborted)setBusy(false);}}
  const actions=current.ready?app!.actions:app!.actions.filter(a=>a!=='execute');
  return <section aria-label="员工复查任务"><p>{row.display_name??row.task_id}</p>
    {error&&<p role="alert">{error}</p>}
    {!current.ready&&pending&&canWrite&&<button className="dw-button" disabled={busy} onClick={()=>void resume()}>{step?'重新保存任务设置':'核对原任务设置'}</button>}
    {tool==='bape'||tool==='nespresso'||tool==='aape'?<PilotReview key={key} brandId={row.brand_id} applicationId={row.application_id} employeeId={actor} canCreate={false} canExecute={canWrite&&current.ready} openTask={row.task_id} expectedExecution={row.execution_id}/>:
      <EnrolledReview key={key} shops={[{...scope,label:scope.shop_id,tool}]} employee={actor} actions={actions} openTask={row.task_id} expectedExecution={row.execution_id} onDenied={denied}/>}
    <TaskNotificationHistory actor={actor} execution={row.execution_id}/>
  </section>;
}
