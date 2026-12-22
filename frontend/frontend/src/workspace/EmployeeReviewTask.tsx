import React,{useEffect,useState} from 'react';
import {Link} from 'react-router-dom';
import {useAuth} from '../auth/AuthProvider.jsx';
import {canLaunchManually} from './reviewStartStatus';
import {readReviewCollection,type ReviewCollection} from '../api/reviewCollections';
import {openOperations,getOperation,listOperations,receiptOccupiesGate} from '../api/operations';
import {coreRequest,ApiError} from '../api/core';
import {validExecutionName} from '../api/executionNames';
import {confirmsReviewNotice,sameReviewNotice} from './reviewSettings';
import {readTaskNotification} from '../api/taskNotifications';
import {findAnfSubmissionForTask} from '../api/anfReviewSubmission';
import {readAnfTaskMetadata} from '../api/anfReviewMetadata';
import {CollectionDetail} from './AnfReviewCollectionDetail';
import {pilotScope,pilotLaunchUrl} from './pilotHandoff';
import {taskCreationPath} from './TaskLaunch';
import {brandName,type Application,type Brand} from './catalog';
import {allowedActions,readBrandAccess,ScopeMismatch} from './brandAccess';
import {taskTitle,type DispatchRow} from '../api/platformTasks';

async function settingsConfirmed(actor:string,task:ReviewCollection,signal:AbortSignal) {
  const scope={employee_id:actor,brand_id:task.brand_id,application_id:'p4-anf-hco-review' as const,shop_id:task.shop_id??''};
  const pending=findAnfSubmissionForTask(scope,task.task_id,task.execution_id??'');
  if(!pending)return serverSettingsConfirmed(actor,task,signal);
  {
    if(pending.phase!=='COMPLETE'||pending.execution_id!==task.execution_id)return false;
    const metadata=readAnfTaskMetadata(scope,pending.key);
    if(!metadata)return false;
    for(const [item,type] of [[metadata.name,'execution.display-name.update'],[metadata.notification,'task-notification.create']] as const){
      if(!item)continue;
      const receipt=await getOperation(actor,item.operationId,signal);
      if(receipt.state!=='COMMITTED'||receipt.acknowledgement_state!=='ACKNOWLEDGED'||receipt.operation_type!==type||
        (type==='execution.display-name.update'?receipt.result_ref?.id:receipt.result_ref?.execution_id)!==task.execution_id)return false;
      if(type==='task-notification.create'&&metadata.notification){
        const ref=receipt.result_ref;
        if(!task.execution_id||!ref||ref.employee_id!==actor||ref.brand_id!==task.brand_id||ref.module_id!=='P4'||ref.application_id!==task.application_id)return false;
        const notification=await readTaskNotification(task.execution_id,signal);
        if(!sameReviewNotice(notification,metadata.notification.preference)||!confirmsReviewNotice(receipt,notification,task.execution_id))return false;
      }
    }
  }
  return !(await openOperations(actor,signal)).some(receiptOccupiesGate);
}

// A different browser has no submission journal. Verify saved objects against
// Core's original acknowledged receipts; never manufacture or acknowledge one.
async function serverSettingsConfirmed(actor:string,task:ReviewCollection,signal:AbortSignal) {
  if(task.employee_id!==actor||!task.execution_id||task.file_archive?.inputs?.state!=='VERIFIED')return false;
  const path=`/me/executions/${encodeURIComponent(task.execution_id)}`;
  const name=await coreRequest<{execution_id:string;display_name:string;revision:number}>(path+'/display-name',{signal});
  if(name.execution_id!==task.execution_id||!validExecutionName(name.display_name)||!Number.isSafeInteger(name.revision)||name.revision<1)return false;
  let notification;
  try{notification=await readTaskNotification(task.execution_id,signal);}
  catch(error){if(!(error instanceof ApiError)||error.status!==404||error.code!=='RESOURCE_NOT_FOUND')throw error;}
  let nameConfirmed=false,notificationConfirmed=!notification,cursor:string|null=null;
  const seen=new Set<string>();
  for(let i=0;i<100;i++){
    const page=await listOperations(actor,'recent',cursor,signal);
    for(const receipt of page.items){
      if(receipt.state!=='COMMITTED'||receipt.acknowledgement_state!=='ACKNOWLEDGED')continue;
      const ref=receipt.result_ref;
      if(!ref||ref.employee_id!==actor||ref.brand_id!==task.brand_id||ref.module_id!=='P4'||ref.application_id!==task.application_id)continue;
      if(receipt.operation_type==='execution.display-name.update'&&ref.type==='execution-display-name'&&ref.id===task.execution_id&&ref.revision===name.revision)nameConfirmed=true;
      if(notification&&confirmsReviewNotice(receipt,notification,task.execution_id))notificationConfirmed=true;
    }
    cursor=page.next_cursor;
    if(cursor===null)break;
    if(seen.has(cursor)||i===99)return false;
    seen.add(cursor);
  }
  if(!nameConfirmed||!notificationConfirmed)return false;
  return !(await openOperations(actor,signal)).some(receiptOccupiesGate);
}

export default function EmployeeReviewTask({row,brands,apps}:{row:DispatchRow;brands:Brand[];apps:Application[]}) {
  const {user}=useAuth(),actor=user?.employee_id??'';
  const brand=brands.find(item=>item.brand_id===row.brand_id);
  // “全部品牌”未加载单个品牌的应用目录，按任务所属品牌核对当前授权。
  const admin=user?.is_superadmin;
  const lookup=actor && typeof admin==='boolean' && !apps.length && brand?.status==='ACTIVE'
    ?JSON.stringify([actor,user?.revision,admin,row.brand_id,row.application_id,row.task_id,row.execution_id,brand.access_epoch,brand.revision]):undefined;
  const [access,setAccess]=useState<{lookup:string;brand:Brand;app?:Application;failed?:boolean}>();
  const checked=lookup && access?.lookup===lookup && access.brand===brand?access:undefined;
  useEffect(()=>{
    if(!lookup||!brand||typeof admin!=='boolean'){setAccess(undefined);return;}
    const controller=new AbortController();
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(15000)]);
    readBrandAccess(actor,brand.brand_id,admin,signal).then(grants=>{
      signal.throwIfAborted();
      const item=grants.membershipEffective && grants.apps.find(value=>value.application_id===row.application_id && value.module_id==='P4' && value.active===true);
      setAccess({lookup,brand,app:item?{...item,actions:allowedActions(item,grants.permission)}:undefined});
    }).catch(error=>{
      if(controller.signal.aborted)return;
      const denied=error instanceof ScopeMismatch || (error instanceof ApiError && [401,403,404].includes(error.status));
      setAccess({lookup,brand,failed:!denied});
    });
    return ()=>controller.abort();
  },[lookup,brand,actor,admin,row.application_id]);
  const app=lookup?checked?.app:apps.find(item=>item.application_id===row.application_id&&item.module_id==='P4');
  const canRead=Boolean(app?.active&&app.actions.includes('view'));
  const canExecute=Boolean(canRead&&app?.actions.includes('execute'));
  const key=JSON.stringify([actor,user?.revision,lookup,row.brand_id,row.application_id,row.task_id,row.execution_id,row.execution_device,app?.revision,app?.actions]);
  const [attempt,setAttempt]=useState(0);
  const [state,setState]=useState<{key:string;task?:ReviewCollection;error?:string;launchReady?:boolean}>();
  const current=state?.key===key?state:undefined;
  useEffect(()=>{
    let stopped=false,timer:ReturnType<typeof setTimeout>|undefined,request:AbortController|undefined;
    setState(undefined);
    if(!actor||!canRead)return;
    async function load(){
      if(stopped||document.hidden)return;
      request?.abort();request=new AbortController();const {signal}=request;
      try{
        const task=await readReviewCollection({actorId:actor,brandId:row.brand_id,view:'employee'},row.task_id,signal);
        if(task.execution_id!==row.execution_id ||
           (row.execution_device && row.execution_device!==(task.execution_device??'employee')))throw Error('Execution binding mismatch');
        let launchReady=false;
        if(canExecute && canLaunchManually(task)){
          try{launchReady=await settingsConfirmed(actor,task,signal);}catch{/* Keep the task readable; uncertain settings never enable execution. */}
        }
        if(signal.aborted)return;
        setState({key,task,launchReady});
        const active=['SCHEDULED','QUEUED','CLAIMED','RUNNING','WAITING_FOR_USER','AUTH_EXPIRED','UPLOAD_PENDING','VALIDATING','ARCHIVE_PENDING','UNKNOWN'].includes(task.state);
        timer=setTimeout(load,active?5000:60000);
      }catch{if(!signal.aborted)setState({key,error:'此任务暂时无法核实，请重新读取。'});}
    }
    function visible(){request?.abort();clearTimeout(timer);setState(undefined);if(!document.hidden)void load();}
    void load();document.addEventListener('visibilitychange',visible);
    return()=>{stopped=true;request?.abort();clearTimeout(timer);document.removeEventListener('visibilitychange',visible);};
  },[key,attempt,actor,canRead,canExecute,row.task_id,row.execution_id,row.execution_device,row.brand_id]);
  if(lookup&&!checked)return <p role="status">正在核对任务所属品牌的查看权限…</p>;
  if(checked?.failed)return <p role="alert">暂时无法核对品牌权限，请稍后重新打开任务详情。</p>;
  if(!actor||!canRead)return <p role="alert">当前账号无权查看此品牌的复查任务。</p>;
  const manual=canExecute && current?.task && canLaunchManually(current.task);
  const scope=manual&&current?.launchReady?pilotScope(row.brand_id,row.application_id,row.task_id):null;
  return <section aria-label="员工复查任务">
    <dl className="dw-dispatch-detail"><dt>任务名称</dt><dd>{taskTitle(row)}</dd><dt>品牌</dt><dd>{brand?brandName(brand):row.brand_id}</dd>
      <dt>应用</dt><dd>{app?.name}</dd><dt>执行编号</dt><dd>{row.execution_id}</dd></dl>
    {current?.error?<p role="alert">{current.error}</p>:!current?.task&&<p role="status">正在读取复查任务与结果…</p>}
    <div className="anf-review-task-actions"><button type="button" className="dw-button" onClick={()=>setAttempt(value=>value+1)}>重新读取复查任务</button>
      {scope&&<a className="dw-button" href={pilotLaunchUrl(scope)}>打开员工机执行复查</a>}</div>
    {manual&&!current?.launchReady&&<p role="status">任务设置或操作回执尚未核实，请核对原任务。
      <Link to={taskCreationPath(row.brand_id,'P4',row.application_id)}>核对任务设置</Link></p>}
    {current?.task&&<CollectionDetail task={current.task} actorId={actor}/>}
  </section>;
}
