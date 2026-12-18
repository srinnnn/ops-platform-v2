import React, {useEffect, useRef, useState} from 'react';
import {Link} from 'react-router-dom';
import {taskCreationPath} from './TaskLaunch';
import {isRituals} from './rituals/task';
import EmployeeThreeBrandTask from './EmployeeThreeBrandTask';
import TaskNotificationHistory from './TaskNotificationHistory';
import ReviewRecovery from './ReviewRecovery';
import {startNotice} from './reviewStartStatus';
import {bioreApp,bioreBrand} from '../api/p4';
import {localReviewLocation} from './reviewNavigation';
import {useBrowserRegistration} from './useBrowserRegistration';
import {reviewApplication,readReviewCollection,type ReviewCollection} from '../api/reviewCollections';
import {registeredReviewTool} from './reviewEnrollment';
import {ApiError, coreRequest} from '../api/core';
import {validExecutionName} from '../api/executionNames';
import {dispatchBlocked, dispatchLabel, isDispatchModule, type DispatchRow} from '../api/platformTasks';
import {brandName, type Application, type Brand} from './catalog';
import {useAuth} from '../auth/AuthProvider.jsx';
import {PLATFORM_VALIDATION_APP,readValidationTask,confirmValidationTask,acknowledgeValidationNotApplied,type ValidationTask,type ValidationConfirmRequest} from '../api/platformValidation';
import {platformTasksChanged} from '../api/platformTasks';

interface TaskDetail extends DispatchRow {
  module_id: string;
  source_state: 'AVAILABLE' | 'NOT_CONNECTED' | 'UNAVAILABLE';
  business_state: 'COMPLETED' | 'FAILED' | 'UNKNOWN';
  evidence_ref: string | null;
  error_code: string | null;
  receipt: {operation_id: string; state: string} | null;
}
const outcomes = {COMPLETED:'已完成', FAILED:'失败', UNKNOWN:'待核实'};
const receiptStates: Record<string,string> = {
  COMMITTED:'已生效', NOT_APPLIED:'未生效', PENDING:'待确认', UNKNOWN:'待核实',
};
const errors: Record<string,string> = {
  LEASE_EXPIRED:'任务领取已过期', RESOURCE_REVOKED:'资源授权已撤销',
  EXECUTION_EXPIRED:'执行已过期', HEARTBEAT_EXPIRED:'客户端连接已超时',
};

type DetailProps={row:DispatchRow;brands:Brand[];apps:Application[]};
const RitualsWorkspace=React.lazy(()=>import('./RitualsWorkspace'));
function RitualsDetail({row,apps}:DetailProps){
  const {user}=useAuth();
  const app=apps.find(a=>a.active&&a.module_id==='P4'&&a.application_id===row.application_id);
  const [denied,setDenied]=useState(false);
  const handleDenied=React.useCallback((error:unknown)=>{
    if(error instanceof ApiError&&[401,403,404].includes(error.status))setDenied(true);
  },[]);
  if(!user?.employee_id||!app?.actions.includes('view')||denied||!row.execution_id)
    return <p role="alert">当前账号无法查看此核价任务，请核对品牌及访问权限。</p>;
  return <React.Suspense fallback={<p role="status">正在读取核价任务…</p>}>
    <RitualsWorkspace brandId={row.brand_id} employee={user.employee_id} actions={app.actions}
      openTask={row.task_id} expectedExecution={row.execution_id} onDenied={handleDenied}/>
  </React.Suspense>;
}
const blockedPlanMessage='计划未派发，请核对原计划的账号授权、设备和有效期。';
function UnstartedReview({row,apps}:DetailProps){
  const {user}=useAuth();
  const app=apps.find(a=>a.active&&a.module_id==='P4'&&a.application_id===row.application_id);
  if(!user?.employee_id||!app?.actions.includes('view'))return <p role="alert">当前账号无权查看此任务。</p>;
  if(dispatchBlocked(row))return <section aria-label="未派发的复查任务">
    <p>{row.display_name??row.task_id}</p>
    <p>{blockedPlanMessage}</p>
    <dl className="dw-dispatch-detail"><dt>执行编号</dt><dd>{row.execution_id}</dd></dl>
    <ReviewNotifications execution={row.execution_id}/>
  </section>;
  const canWrite=['execute','file.upload'].every(a=>app.actions.includes(a));
  return <section aria-label="已过期的复查任务">
    <p>{row.display_name??row.task_id}</p>
    <p>已过期。执行设备未在截止时间前领取，原任务不会再执行。</p>
    {canWrite&&<><p>新任务仅沿用品牌和应用，请重新选择文件并确认执行时间。</p>
      <Link className="dw-button" to={taskCreationPath(row.brand_id,'P4',row.application_id)}>沿用品牌和应用新建任务</Link></>}
  </section>;
}
export default function EmployeeTaskDetail(props:DetailProps){
  const {brand_id,application_id,state}=props.row;
  if(dispatchBlocked(props.row)&&(registeredReviewTool(brand_id,application_id)||isRituals(brand_id,application_id)))
    return <UnstartedReview {...props}/>;
  if(state==='EXPIRED'&&(registeredReviewTool(brand_id,application_id)||
    (application_id==='p4-anf-hco-review'&&['e4df136a99874a164cf5910e8f8921c9','ac21743329a6a4f80f7be4438c19c5ef'].includes(brand_id))))
    return <UnstartedReview {...props}/>;
  if(isRituals(props.row.brand_id,props.row.application_id))return <RitualsDetail key={props.row.execution_id} {...props}/>;
  if(registeredReviewTool(props.row.brand_id,props.row.application_id))return <EmployeeThreeBrandTask {...props}/>;
  return props.row.application_id===PLATFORM_VALIDATION_APP?<ValidationTaskDetail {...props}/>:<CoreTaskDetail {...props}/>;
}
function CoreTaskDetail({row, brands, apps}: {
  row: DispatchRow; brands: Brand[]; apps: Application[];
}) {
  const [detail,setDetail] = useState<TaskDetail>();
  const [employeeExecution,setEmployeeExecution]=useState('');
  const [failure,setFailure] = useState('');
  const brand = brands.find(item=>item.brand_id===row.brand_id);
  const app = apps.find(item=>item.application_id===row.application_id);
  const module = app?.module_id;
  useEffect(()=>{
    const request = new AbortController();
    setDetail(undefined);
    setFailure('');
    coreRequest<TaskDetail>('/me/platform-tasks/'+encodeURIComponent(row.execution_id),{signal:request.signal})
      .then(result=>{
        if(request.signal.aborted)return;
        if(result.execution_id!==row.execution_id || (result.task_id || '')!==(row.task_id || '') ||
          result.display_name!==undefined && !validExecutionName(result.display_name) ||
          result.application_id!==row.application_id || result.brand_id!==row.brand_id ||
          !isDispatchModule(result.module_id) || (module && module!==result.module_id) ||
          !Object.hasOwn(outcomes,result.business_state) ||
          !['AVAILABLE','NOT_CONNECTED','UNAVAILABLE'].includes(result.source_state) ||
          (result.business_state!=='UNKNOWN' && (result.source_state!=='AVAILABLE' || !result.evidence_ref))) {
          throw Error('Invalid task detail');
        }
        setDetail(result);
      }).catch(error=>{
        if(request.signal.aborted)return;
        setFailure(error instanceof ApiError && [401,403,404].includes(error.status)
          ? '当前账号无法查看此任务。' : '任务详情暂时无法读取。');
      });
    return ()=>request.abort();
  },[row,module]);
  if(failure)return <p role="alert">{failure}</p>;
  if(!detail)return <p role="status">正在读取任务详情…</p>;
  return <><dl className="dw-dispatch-detail">
    {detail.display_name && <><dt>任务名称</dt><dd>{detail.display_name}</dd></>}
    <dt>任务编号</dt><dd>{detail.task_id || '未记录'}</dd>
    <dt>执行编号</dt><dd>{detail.execution_id}</dd>
    <dt>状态</dt><dd>{dispatchBlocked(detail)||(detail.state==='CANCELLED'&&dispatchBlocked(row))
      ? blockedPlanMessage
      : detail.application_id===reviewApplication && detail.module_id==='P4'
      ? <ReviewDeviceState key={detail.execution_id} detail={detail} setEmployeeExecution={setEmployeeExecution}/> : dispatchLabel(detail.state)}</dd>
    <dt>品牌</dt><dd>{brand ? brandName(brand) : detail.brand_id}</dd>
    <dt>应用</dt><dd>{app?.name || (detail.application_id===reviewApplication ? (brand?brandName(brand)+' 活动复查':'AF / HCO 活动复查') : detail.application_id)}</dd>
    <dt>业务结果</dt><dd>{outcomes[detail.business_state]}</dd>
    {detail.source_state==='UNAVAILABLE' && <><dt>结果来源</dt><dd>暂时无法读取</dd></>}
    {detail.source_state==='NOT_CONNECTED' && <><dt>结果来源</dt><dd>暂无关联记录</dd></>}
    {detail.evidence_ref && <><dt>结果凭据</dt><dd>{detail.evidence_ref}</dd></>}
    {detail.error_code && errors[detail.error_code] && <><dt>异常原因</dt><dd>{errors[detail.error_code]}</dd></>}
    {detail.receipt && <><dt>回执编号</dt><dd>{detail.receipt.operation_id}</dd>
      <dt>回执状态</dt><dd>{receiptStates[detail.receipt.state] || '待核实'}</dd></>}
  </dl>
  {detail.module_id==='P4' && detail.brand_id===bioreBrand && detail.application_id===bioreApp && detail.task_id &&
    app?.active && ['view','execute','file.upload'].every(action=>app.actions.includes(action)) &&
    <a href={localReviewLocation({task_id:detail.task_id})}>查看碧柔采集进度和复查明细</a>}
  {detail.application_id===reviewApplication && detail.module_id==='P4' &&
    <>{employeeExecution===detail.execution_id&&<ReviewRecovery task={detail}/>}<ReviewNotifications execution={detail.execution_id}/></>}
  </>;
}

function ReviewDeviceState({detail,setEmployeeExecution}:{detail:TaskDetail;setEmployeeExecution:(execution:string)=>void}){
  const {user}=useAuth();
  const actorId=user?.employee_id??'';
  const queued=['QUEUED','SCHEDULED'].includes(detail.state);
  const [current,setCurrent]=useState<ReviewCollection|null>();
  const task=current?.employee_id===actorId?current:undefined;
  const registration=useBrowserRegistration(task,actorId);
  useEffect(()=>{
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    async function check(){
      try{
        const task=await readReviewCollection({actorId,brandId:detail.brand_id,view:'employee'},detail.task_id,
          AbortSignal.any([controller.signal,AbortSignal.timeout(10000)]));
        if(controller.signal.aborted)return;
        if(task.execution_id!==detail.execution_id)throw Error();
        const browser=task.execution_device==='browser';
        setEmployeeExecution(browser?'':detail.execution_id);
        setCurrent(task);
        if((queued||browser)&&['QUEUED','SCHEDULED','WAITING_FOR_USER','RUNNING'].includes(task.state)&&task.start_status!=='EXPIRED')
          timer=setTimeout(check,5000);
      }catch{if(!controller.signal.aborted){
        setEmployeeExecution('');
        setCurrent(null);
      }}
    }
    void check();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[actorId,detail,queued,setEmployeeExecution]);
  if(!task)return <>{!queued?dispatchLabel(detail.state):current===null?'暂时无法核实执行设备，请核对原任务。':'正在核对执行设备…'}</>;
  const reviewLabels:Record<string,string>={COMPLETED:'执行已结束',UNKNOWN:'执行状态待核实',ARCHIVE_PENDING:'等待归档',BLOCKED:'排期已阻止'};
  return <>{startNotice(task,registration)??(task.execution_device==='browser'?reviewLabels[task.state]??dispatchLabel(task.state):!queued?dispatchLabel(detail.state):
    task.state!==detail.state?'执行状态已变化，请查看最新任务进度。':'尚未核实执行授权。')}</>;
}

function ReviewNotifications({execution}:{execution:string}) {
  const {user}=useAuth();
  return <TaskNotificationHistory actor={user?.employee_id||''} execution={execution}/>;
}

function ValidationTaskDetail({row,brands,apps}:DetailProps){
  const {user}=useAuth();const actor=user?.employee_id||'';
  const [detail,setDetail]=useState<ValidationTask>();
  const [error,setError]=useState(''),[busy,setBusy]=useState(false);
  const [pending,setPending]=useState<{request:ValidationConfirmRequest;attempted:boolean}|null>(null);
  const confirmationRequest=useRef<AbortController|null>(null),running=useRef(false);
  const storageKey='ops-platform-validation:confirmation:'+actor+':'+row.execution_id;
  useEffect(()=>{
    setDetail(undefined);setError('');setPending(null);let controller:AbortController|undefined,stopped=false,observedState=row.state;
    try{const raw=localStorage.getItem(storageKey);if(raw){const value=JSON.parse(raw);
      const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
      if(typeof value.attempted!=='boolean'||!uuid.test(value.request?.operationId)||!uuid.test(value.request?.idempotencyKey)||!Number.isSafeInteger(value.request?.body?.expected_revision)||value.request.body.expected_revision<1||
        Object.keys(value).some(key=>!['request','attempted'].includes(key))||Object.keys(value.request).some(key=>!['operationId','idempotencyKey','body'].includes(key))||Object.keys(value.request.body).length!==1)throw Error();
      setPending(value);
    }}catch{setError('无法读取原确认记录，请先核对我的操作，勿重复确认。');stopped=true;}
    const load=()=>{if(stopped||document.hidden)return;controller?.abort();controller=new AbortController();const {signal}=controller;
      void readValidationTask(actor,row.brand_id,row.execution_id,signal).then(value=>{
        if(signal.aborted)return;if(value.task_id!==row.task_id)throw Error('Task mismatch');setDetail(value);
        if(value.dispatch_state!==observedState){observedState=value.dispatch_state;window.dispatchEvent(new Event(platformTasksChanged));}
        if(['EXECUTION_COMPLETED','FAILED','CANCELLED','OUTCOME_UNKNOWN','EXPIRED'].includes(value.dispatch_state))stopped=true;
      }).catch(failure=>{if(signal.aborted)return;setDetail(undefined);setError(failure instanceof ApiError&&[401,403,404].includes(failure.status)?'当前账号无法查看此任务。':'任务结果暂时无法核实。');stopped=true;});
    };
    load();const timer=window.setInterval(load,2000);document.addEventListener('visibilitychange',load);
    return()=>{controller?.abort();confirmationRequest.current?.abort();clearInterval(timer);document.removeEventListener('visibilitychange',load);};
  },[actor,row,storageKey]);
  async function confirm(){
    if(!detail||running.current||!actor)return;running.current=true;setBusy(true);setError('');
    const controller=new AbortController();confirmationRequest.current=controller;
    let stored:NonNullable<typeof pending>|undefined,encoded:string|undefined;
    try{
      let original=pending;
      if(!original){if(detail.dispatch_state!=='WAITING_FOR_USER')return;original={request:{operationId:crypto.randomUUID(),idempotencyKey:crypto.randomUUID(),body:{expected_revision:detail.revision}},attempted:false};}
      const allowInitialWrite=!original.attempted;stored={...original,attempted:true};encoded=JSON.stringify(stored);
      localStorage.setItem(storageKey,encoded);if(localStorage.getItem(storageKey)!==encoded)throw Error('无法保存原确认记录，确认未提交。');setPending(stored);
      const current=await confirmValidationTask(actor,row.brand_id,row.execution_id,stored.request,allowInitialWrite,controller.signal);
      if(controller.signal.aborted)return;
      if(localStorage.getItem(storageKey)!==encoded)throw Error('原确认记录发生变化，请先核对我的操作。');
      localStorage.removeItem(storageKey);if(localStorage.getItem(storageKey)!==null)throw Error('无法保存确认结果，请核对原确认。');
      setPending(null);setDetail(current);window.dispatchEvent(new Event(platformTasksChanged));
    }catch(failure){
      if(controller.signal.aborted)return;
      try{
        const receipt=stored&&encoded?await acknowledgeValidationNotApplied(actor,stored.request.operationId,'platform-validation.task.confirm',controller.signal):null;
        if(controller.signal.aborted)return;
        if(receipt&&stored&&encoded){
          if(localStorage.getItem(storageKey)!==encoded)throw Error('原确认记录发生变化，请先核对我的操作。');
          const historyKey=storageKey+':not-applied:'+stored.request.operationId;
          const history=JSON.stringify({submission:stored,receipt:{operation_id:receipt.operation_id,operation_type:receipt.operation_type,state:receipt.state,
            acknowledgement_state:receipt.acknowledgement_state,acknowledgement_mode:receipt.acknowledgement_mode,acknowledged_at:receipt.acknowledged_at}});
          localStorage.setItem(historyKey,history);if(localStorage.getItem(historyKey)!==history)throw Error('无法保存原确认结果，请核对原确认。');
          localStorage.removeItem(storageKey);if(localStorage.getItem(storageKey)!==null)throw Error('无法保存原确认结果，请核对原确认。');
          setPending(null);setError('确认未生效，请核对任务状态后重新确认。');return;
        }
        setError(failure instanceof Error?failure.message:'确认结果待核实，请勿重复提交。');
      }catch(recoveryFailure){if(!controller.signal.aborted)setError(recoveryFailure instanceof Error?recoveryFailure.message:'确认结果待核实，请勿重复提交。');}
    }
    finally{running.current=false;if(!controller.signal.aborted)setBusy(false);}
  }
  const brand=brands.find(value=>value.brand_id===row.brand_id),app=apps.find(value=>value.application_id===row.application_id);
  return <>{error&&<p role="alert">{error}</p>}{!detail?(!error&&<p role="status">正在读取任务详情…</p>):<dl className="dw-dispatch-detail">
    <dt>任务名称</dt><dd>{row.display_name||row.task_id}</dd><dt>任务编号</dt><dd>{detail.task_id}</dd>
    <dt>执行编号</dt><dd>{detail.execution_id}</dd><dt>状态</dt><dd>{dispatchLabel(detail.dispatch_state)}</dd>
    <dt>品牌</dt><dd>{brand?brandName(brand):row.brand_id}</dd><dt>应用</dt><dd>{app?.name||row.application_id}</dd>
    <dt>合成验收结果</dt><dd>{detail.dispatch_state==='EXECUTION_COMPLETED'?'已完成':detail.dispatch_state==='OUTCOME_UNKNOWN'?'待核实':'尚未完成'}</dd>
    {detail.result&&<><dt>结果凭据</dt><dd>{detail.result.sha256}</dd></>}
  </dl>}
  {detail&&(detail.dispatch_state==='WAITING_FOR_USER'||pending)&&<button className="dw-button" type="button" disabled={busy} onClick={()=>void confirm()}>{busy?'正在核对…':pending?'核对原确认结果':'确认继续'}</button>}
  </>;
}
