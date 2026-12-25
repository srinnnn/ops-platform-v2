import React, {useEffect, useRef, useState} from 'react';
import {ApiError, coreRequest} from '../api/core';
import {validExecutionName} from '../api/executionNames';
import {dispatchLabel, isDispatchModule, type DispatchRow} from '../api/platformTasks';
import {brandName, type Application, type Brand} from './catalog';
import {useAuth} from '../auth/AuthProvider.jsx';
import {ValidationLookupInterrupted,PLATFORM_VALIDATION_APP,readValidationTask,confirmValidationTask,acknowledgeValidationNotApplied,type ValidationTask,type ValidationConfirmRequest} from '../api/platformValidation';
import {platformTasksChanged} from '../api/platformTasks';
import {useTaskAccess} from './useTaskAccess';
import {defaultWorkbenchRegistrations, resolveDetailRegistration, type WorkbenchAppRegistration} from './appRegistry';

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

type DetailProps={row:DispatchRow;brands:Brand[];apps:Application[];registrations?:readonly WorkbenchAppRegistration[]};
export default function EmployeeTaskDetail(props:DetailProps) {
  return props.row.application_id===PLATFORM_VALIDATION_APP
    ? <ValidationTaskDetail {...props}/>
    : <AuthorizedDetail {...props}/>;
}

function AuthorizedDetail(props:DetailProps) {
  const {app,brand,checking,failed}=useTaskAccess(props);
  if(checking)return <p role="status">正在核对任务所属品牌的查看权限…</p>;
  if(failed)return <p role="alert">暂时无法核对品牌权限，请稍后重新打开任务详情。</p>;
  if(!app?.actions.includes('view'))return <p role="alert">当前账号无权查看此任务。</p>;
  const {row,brands,registrations=defaultWorkbenchRegistrations}=props;
  const key=JSON.stringify([row.brand_id,row.application_id,row.execution_id,app.revision]);
  let registration;
  try {
    registration=resolveDetailRegistration(row,app,registrations);
  } catch {
    return <p role="alert">无法确定任务详情对应的应用，请联系管理员核对应用配置。</p>;
  }
  const TaskDetailPanel=registration?.TaskDetailPanel;
  if(TaskDetailPanel)return <TaskDetailPanel key={key} row={row} brand={brand} application={app} brands={brands}/>;
  return <CoreTaskDetail key={key} row={row} brands={brands} apps={[app]}/>;
}

function CoreTaskDetail({row, brands, apps}: {
  row: DispatchRow; brands: Brand[]; apps: Application[];
}) {
  const [detail,setDetail] = useState<TaskDetail>();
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
  return <dl className="dw-dispatch-detail">
    {detail.display_name && <><dt>任务名称</dt><dd>{detail.display_name}</dd></>}
    <dt>任务编号</dt><dd>{detail.task_id || '未记录'}</dd>
    <dt>执行编号</dt><dd>{detail.execution_id}</dd>
    <dt>状态</dt><dd>{dispatchLabel(detail.state)}</dd>
    <dt>品牌</dt><dd>{brand ? brandName(brand) : detail.brand_id}</dd>
    <dt>应用</dt><dd>{app?.name || detail.application_id}</dd>
    <dt>业务结果</dt><dd>{outcomes[detail.business_state]}</dd>
    {detail.source_state==='UNAVAILABLE' && <><dt>结果来源</dt><dd>暂时无法读取</dd></>}
    {detail.source_state==='NOT_CONNECTED' && <><dt>结果来源</dt><dd>暂无关联记录</dd></>}
    {detail.evidence_ref && <><dt>结果凭据</dt><dd>{detail.evidence_ref}</dd></>}
    {detail.error_code && errors[detail.error_code] && <><dt>异常原因</dt><dd>{errors[detail.error_code]}</dd></>}
    {detail.receipt && <><dt>回执编号</dt><dd>{detail.receipt.operation_id}</dd>
      <dt>回执状态</dt><dd>{receiptStates[detail.receipt.state] || '待核实'}</dd></>}
  </dl>;
}

function ValidationTaskDetail({row,brands,apps}:DetailProps){
  const {user}=useAuth();const actor=user?.employee_id||'';
  const [detail,setDetail]=useState<ValidationTask>();
  const [error,setError]=useState(''),[busy,setBusy]=useState(false);
  type Confirmation={request:ValidationConfirmRequest;attempted:boolean};
  const [pending,setPending]=useState<{value:Confirmation;raw:string}|null>(null);
  const [confirmed,setConfirmed]=useState(false);
  const confirmationRequest=useRef<AbortController|null>(null),running=useRef(false);
  const storageKey='ops-platform-validation:confirmation:'+actor+':'+row.execution_id;
  const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
  // Core has one confirmation event per lease. Renewing a lease changes revision, not the decision.
  const decisionKey=(task:ValidationTask)=>storageKey+':confirmed:'+JSON.stringify([row.brand_id,row.task_id,task.lease_id,task.fencing_token]);
  const terminal=(task:ValidationTask)=>['EXECUTION_COMPLETED','FAILED','CANCELLED','OUTCOME_UNKNOWN','EXPIRED'].includes(task.dispatch_state);
  useEffect(()=>{
    setDetail(undefined);setError('');setPending(null);setBusy(false);setConfirmed(false);
    let controller:AbortController|undefined,stopped=false,observedState=row.state;
    try{const raw=localStorage.getItem(storageKey);if(raw!==null){const value=JSON.parse(raw);
      if(typeof value?.request?.operationId!=='string'||typeof value.request.idempotencyKey!=='string')throw Error();
      if(typeof value.attempted!=='boolean'||!uuid.test(value.request?.operationId)||!uuid.test(value.request?.idempotencyKey)||!Number.isSafeInteger(value.request?.body?.expected_revision)||value.request.body.expected_revision<1||
        Object.keys(value).some(key=>!['request','attempted'].includes(key))||Object.keys(value.request).some(key=>!['operationId','idempotencyKey','body'].includes(key))||Object.keys(value.request.body).length!==1)throw Error();
      setPending({value,raw});
    }}catch{setError('无法读取原确认记录，请先核对我的操作，勿重复确认。');stopped=true;}
    const load=()=>{if(stopped||document.hidden)return;controller?.abort();controller=new AbortController();const {signal}=controller;
      void readValidationTask(actor,row.brand_id,row.execution_id,signal).then(value=>{
        if(signal.aborted)return;if(value.task_id!==row.task_id)throw Error('Task mismatch');setDetail(value);
        const key=decisionKey(value),marker=localStorage.getItem(key);
        setConfirmed(marker!==null && value.dispatch_state==='WAITING_FOR_USER');
        if(marker && uuid.test(marker) && (terminal(value) || value.event_revision>2) && typeof navigator.locks?.request==='function'){
          void navigator.locks.request(storageKey,{mode:'exclusive',ifAvailable:true},lock=>{
            if(lock && !signal.aborted && localStorage.getItem(storageKey)===null && localStorage.getItem(key)===marker)
              localStorage.removeItem(key);
          }).catch(()=>{if(!signal.aborted)setError('任务状态已更新，暂时无法清理本机确认记录。');});
        }
        if(value.dispatch_state!==observedState){observedState=value.dispatch_state;window.dispatchEvent(new Event(platformTasksChanged));}
        if(terminal(value))stopped=true;
      }).catch(failure=>{if(signal.aborted)return;setDetail(undefined);setError(failure instanceof ApiError&&[401,403,404].includes(failure.status)?'当前账号无法查看此任务。':'任务结果暂时无法核实。');stopped=true;});
    };
    load();const timer=window.setInterval(load,2000);document.addEventListener('visibilitychange',load);
    return()=>{controller?.abort();confirmationRequest.current?.abort();clearInterval(timer);document.removeEventListener('visibilitychange',load);};
  },[actor,row,storageKey]);
  async function confirm(){
    if(!detail||running.current||!actor)return;running.current=true;setBusy(true);setError('');
    const controller=new AbortController();confirmationRequest.current=controller;
    const {signal}=controller;
    const changed=()=>Error('原确认记录发生变化，请重新打开任务核对，勿重复确认。');
    function assertActive(expected:string|null){
      signal.throwIfAborted();
      if(localStorage.getItem(storageKey)!==expected)throw changed();
    }
    function retain(key:string,text:string){
      const previous=localStorage.getItem(key);
      if(previous!==null && previous!==text)throw changed();
      if(previous===null)localStorage.setItem(key,text);
      if(localStorage.getItem(key)!==text)throw Error('无法保存原确认结果，请核对原确认。');
    }
    try{
      if(!navigator.locks?.request)throw Error('当前浏览器无法防止重复确认，请在支持此功能的浏览器中核对任务。');
      await navigator.locks.request(storageKey,{mode:'exclusive',ifAvailable:true},async lock=>{
        if(!lock)throw Error('其他窗口正在核对该任务，请勿重复确认。');
        const original=pending?.value,previous=pending?.raw??null;
        const key=decisionKey(detail),marker=localStorage.getItem(key);
        assertActive(previous);
        if(marker!==null && (!original?.attempted || marker!==original.request.operationId))throw changed();
        const allowInitialWrite=!original?.attempted;
        if(allowInitialWrite){
          const latest=await readValidationTask(actor,row.brand_id,row.execution_id,signal);
          assertActive(previous);
          if(latest.task_id!==row.task_id || latest.dispatch_state!=='WAITING_FOR_USER' || decisionKey(latest)!==key ||
            latest.event_revision!==detail.event_revision || latest.revision<(original?.request.body.expected_revision??detail.revision))
            throw Error('任务状态已变化，请重新打开任务核对。');
        }
        const request=original?.request??{operationId:crypto.randomUUID(),idempotencyKey:crypto.randomUUID(),body:{expected_revision:detail.revision}};
        const stored:Confirmation={request,attempted:true};
        const encoded=allowInitialWrite?JSON.stringify(stored):pending!.raw;
        const historyKey=storageKey+':not-applied:'+request.operationId;
        if(localStorage.getItem(key)!==marker || (allowInitialWrite && localStorage.getItem(historyKey)!==null))throw changed();
        assertActive(previous);
        if(allowInitialWrite){
          localStorage.setItem(storageKey,encoded);
          assertActive(encoded);
          setPending({value:stored,raw:encoded});
        }
        function finish(){
          assertActive(encoded);
          localStorage.removeItem(storageKey);
          if(localStorage.getItem(storageKey)!==null)throw changed();
          setPending(null);
        }
        let current:ValidationTask;
        try{
          current=await confirmValidationTask(actor,row.brand_id,row.execution_id,request,allowInitialWrite,signal);
        }catch(failure){
          if(allowInitialWrite && signal.aborted && failure instanceof ValidationLookupInterrupted){
            if(localStorage.getItem(storageKey)===encoded && localStorage.getItem(key)===null && localStorage.getItem(historyKey)===null){
              const notSent=JSON.stringify({request,attempted:false});
              localStorage.setItem(storageKey,notSent);
              if(localStorage.getItem(storageKey)!==notSent)throw changed();
            }
            throw failure;
          }
          assertActive(encoded);
          if(localStorage.getItem(key)!==null)throw changed();
          const receipt=await acknowledgeValidationNotApplied(actor,request.operationId,'platform-validation.task.confirm',signal);
          assertActive(encoded);
          if(!receipt)throw failure;
          if(localStorage.getItem(key)!==null)throw changed();
          retain(historyKey,JSON.stringify({submission:stored,receipt:{operation_id:receipt.operation_id,operation_type:receipt.operation_type,state:receipt.state,
            acknowledgement_state:receipt.acknowledgement_state,acknowledgement_mode:receipt.acknowledgement_mode,acknowledged_at:receipt.acknowledged_at}}));
          finish();setError('确认未生效，请核对任务状态后重新确认。');return;
        }
        assertActive(encoded);
        if(current.task_id!==row.task_id || localStorage.getItem(key)!==marker || localStorage.getItem(historyKey)!==null)throw changed();
        // Core records a decision before the worker leaves its waiting state.
        const waiting=current.dispatch_state==='WAITING_FOR_USER' && decisionKey(current)===key;
        if(waiting)retain(key,request.operationId);
        finish();
        if(marker && (terminal(current) || current.event_revision>2) && localStorage.getItem(key)===marker)
          localStorage.removeItem(key);
        setConfirmed(waiting);setDetail(current);window.dispatchEvent(new Event(platformTasksChanged));
      });
    }catch(failure){
      if(!signal.aborted)setError(failure instanceof Error?failure.message:'确认结果待核实，请勿重复提交。');
    }finally{running.current=false;if(!signal.aborted)setBusy(false);}
  }
  const brand=brands.find(value=>value.brand_id===row.brand_id),app=apps.find(value=>value.application_id===row.application_id);
  return <>{error&&<p role="alert">{error}</p>}{!detail?(!error&&<p role="status">正在读取任务详情…</p>):<dl className="dw-dispatch-detail">
    <dt>任务名称</dt><dd>{row.display_name||row.task_id}</dd><dt>任务编号</dt><dd>{detail.task_id}</dd>
    <dt>执行编号</dt><dd>{detail.execution_id}</dd><dt>状态</dt><dd>{dispatchLabel(detail.dispatch_state)}</dd>
    <dt>品牌</dt><dd>{brand?brandName(brand):row.brand_id}</dd><dt>应用</dt><dd>{app?.name||row.application_id}</dd>
    <dt>合成验收结果</dt><dd>{detail.dispatch_state==='EXECUTION_COMPLETED'?'已完成':detail.dispatch_state==='OUTCOME_UNKNOWN'?'待核实':'尚未完成'}</dd>
    {detail.result&&<><dt>结果凭据</dt><dd>{detail.result.sha256}</dd></>}
  </dl>}
  {detail&&confirmed&&!pending&&<p role="status">本机已有确认记录，正在等待任务继续。</p>}
  {detail&&((detail.dispatch_state==='WAITING_FOR_USER'&&!confirmed)||pending)&&<button className="dw-button" type="button" disabled={busy} onClick={()=>void confirm()}>{busy?'正在核对…':pending?'核对原确认结果':'确认继续'}</button>}
  </>;
}
