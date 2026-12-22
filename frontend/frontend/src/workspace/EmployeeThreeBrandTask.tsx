import ReviewContinue from './ReviewContinue';
import React,{useCallback,useEffect,useLayoutEffect,useState,useRef} from 'react';
import {useAuth} from '../auth/AuthProvider.jsx';
import type {DispatchRow} from '../api/platformTasks';
import type {Application,Brand} from './catalog';
import {registeredReviewTool,reviewRequest} from './reviewEnrollment';
import {assertReviewTask,confirmReviewTask,readReviewSubmission,reviewSettingsConfirmed,ReviewNoticeCorrection,type ReviewTask} from './reviewTaskSubmission';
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
  const [step,setStep]=useState<'name'|'notification'>(),[busy,setBusy]=useState(false);
  const current=value?.key===key?value:undefined;
  useLayoutEffect(()=>{
    setBusy(false);setError('');setStep(undefined);
    return ()=>{const old=work.current;work.current=null;old?.abort();};
  },[key]);
  const denied=useCallback((e:unknown)=>setError(e instanceof Error?e.message:'无法核实当前任务。'),[]);
  useEffect(()=>{
    const c=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;setValue(previous=>previous?.key===key?previous:undefined);
    if(!actor||!canRead||!tool)return;
    reviewRequest('tasks/'+encodeURIComponent(row.task_id),c.signal).then(async task=>{
      const scope={employee_id:actor,brand_id:row.brand_id,application_id:row.application_id,shop_id:task.shop_id};
      assertReviewTask(scope,task,row.task_id);if(task.execution_id!==row.execution_id)throw Error('任务与原执行编号不符。');
      let ready=false;try{ready=await reviewSettingsConfirmed(scope,task,c.signal);}catch{/* Unknown settings never enable the employee client. */}
      if(!c.signal.aborted){setValue({key,task,ready});if(!['COMPLETED','FAILED','CANCELLED','INCOMPLETE'].includes(task.state))timer=setTimeout(()=>refresh(n=>n+1),5000);}
    }).catch(e=>{if(!c.signal.aborted){setValue(undefined);denied(e);}});
    return()=>{c.abort();clearTimeout(timer);};
  },[key,canRead,tool,actor,row.task_id,row.execution_id,row.brand_id,row.application_id,version,denied]);
  if(!actor||!canRead||!tool)return <p role="alert">当前账号无权查看此任务。</p>;
  function recheck(){setError('');setValue(undefined);refresh(n=>n+1);}
  const reload=<button type="button" className="dw-button" disabled={busy} onClick={recheck}>重新核实原任务</button>;
  if(!current)return error?<><p role="alert">{error}</p>{reload}</>:<p role="status">正在读取任务详情…</p>;
  const scope={employee_id:actor,brand_id:row.brand_id,application_id:row.application_id,shop_id:current.task.shop_id};
  let pending=false;try{pending=readReviewSubmission(scope)?.task_id===row.task_id;}catch{/* Preserve the invalid journal; do not invent another task. */}
  const canWrite=['view','execute','file.upload'].every(a=>app!.actions.includes(a));
  async function resume(prepare:(signal:AbortSignal)=>Promise<void>,manualKey?:string){
    if(work.current)return;
    const c=new AbortController();work.current=c;setBusy(true);setError('');
    const live=()=>work.current===c&&!c.signal.aborted;
    try{
      await prepare(c.signal);
      if(!live())return;
      setStep(undefined);
      await confirmReviewTask(scope,current!.task,c.signal,undefined,manualKey);
      if(live())refresh(n=>n+1);
    }catch(e){
      if(!live())return;
      if(e instanceof TaskStepNotApplied)setStep(e.step);
      else if(e instanceof ReviewNoticeCorrection)setStep('notification');
      denied(e);
    }finally{
      if(live()){work.current=null;setBusy(false);}
    }
  }
  const queued=current.task.state==='QUEUED'||(tool==='bape'&&current.task.shop_id==='22'&&current.task.export_confirmed===true&&
    current.task.state==='SCHEDULED'&&Date.parse(current.task.scheduled_for??'')>Date.now());
  const uncertain=['OUTCOME_UNKNOWN','UNKNOWN'].includes(current.task.state);
  const ready=current.ready&&!pending&&!uncertain;
  const actions=ready?app!.actions:app!.actions.filter(a=>a!=='execute');
  return <section aria-label="员工复查任务"><p>{row.display_name??row.task_id}</p>
    {error&&<p role="alert">{error}</p>}
    {queued&&!canWrite&&<p role="status">当前账号只能查看此任务。如需采集，请联系管理员核对执行和上传权限。</p>}
    {queued&&canWrite&&!pending&&!ready&&<p role="status">任务设置或操作结果尚未确认。系统会自动核实，请勿重新提交。</p>}
    {(queued&&canWrite&&!pending||uncertain)&&reload}
    {!uncertain&&pending&&canWrite&&<ReviewContinue key={'resume:'+key} scope={scope} taskId={row.task_id} busy={busy} step={step} resume={resume}/>}
    {tool==='bape'?<PilotReview key={key} brandId={row.brand_id} applicationId={row.application_id} employeeId={actor} canCreate={false} canExecute={queued&&canWrite&&ready} canRetryArchive={canWrite&&ready} openTask={row.task_id} expectedExecution={row.execution_id}/>:
      <EnrolledReview key={key+current.task.state} shops={[{...scope,label:scope.shop_id,tool}]} employee={actor} actions={actions} openTask={row.task_id} expectedExecution={row.execution_id} onDenied={denied}/>}
  </section>;
}
