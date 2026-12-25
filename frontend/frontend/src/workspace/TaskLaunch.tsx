import {keepDialogTabFocus} from '../ui/dialogFocus';
import React, {useCallback, useEffect, useId, useRef, useState} from 'react';
import {Link, useLocation, useSearchParams} from 'react-router-dom';
import {ApiError, coreAll, coreRequest} from '../api/core';
import {brandName, type Application, type Brand} from './catalog';
import {defaultWorkbenchRegistrations, resolveLaunchRegistration, type WorkbenchAppRegistration} from './appRegistry';
import {workflowTemplateEndpoint,isPlainTemplate,type WorkflowTemplate} from './workflowTemplate';
import {validExecutionName} from '../api/executionNames';
import type {NotificationPreference} from '../api/taskNotifications';
import {PLATFORM_VALIDATION_APP} from '../api/platformValidation';
import {ValidationNotApplied,getPendingValidation,startValidationSubmission,resumeValidationSubmission} from '../api/platformValidationSubmission';
import {platformTasksChanged} from '../api/platformTasks';
import TaskNotificationFields, {type RecipientChoice, TaskTiming} from './TaskNotificationFields';
import './task-create-modal.css';

export function canExecuteTask(app:Application) {
  return app.active===true && Array.isArray(app.actions) && app.actions.includes('view') && app.actions.includes('execute') &&
    !Object.keys(app).some(field=>field.startsWith('promotion_'));
}

export const workbenches = ([
  {id:'workbench-p1', module:'P1', title:'数据工作台', eyebrow:'P1 · DATA WORKSPACE', description:'日报采集、数据处理和来源追溯。', createLabel:'创建数据任务', icon:'data'},
  {id:'workbench-p2', module:'P2', title:'素材工作台', eyebrow:'P2 · ASSET WORKSPACE', description:'商品素材查询、货号匹配和素材覆盖。', createLabel:'创建素材任务', icon:'image'},
  {id:'workbench-p3', module:'P3', title:'配置工作台', eyebrow:'P3 · CONFIG WORKSPACE', description:'配置检查、版本管理和变更复核。', createLabel:'创建配置任务', icon:'settings'},
  {id:'workbench-p4', module:'P4', title:'复查工作台', eyebrow:'P4 · REVIEW WORKSPACE', description:'检查结果、处理差异并留存证据。', createLabel:'创建复查任务', icon:'check'},
] as const).map(workbench => ({...workbench, label:workbench.module + ' ' + workbench.title}));

export function taskCreationPath(brand: string, module: string, application = '', templateId = '') {
  const query = new URLSearchParams({brand_id:brand, module});
  if (application) query.set('application_id', application);
  if (templateId) query.set('template_id', templateId);
  return '/workspace/create?' + query;
}

export type WorkbenchBrand = {brand:Brand; apps:Application[]};

export function ApplicationWorkbench({brand, module, apps, overview=[]}: {
  brand:string; module:string; apps:Application[]; overview?:WorkbenchBrand[];
}) {
  const applications = apps.filter(app => app.module_id === module);
  return <section className="dw-workbench-applications" aria-label="工作台应用">
    <header className="dw-home-section-heading">
      <h2>可用应用</h2>
    </header>
    {!brand ? overview.length === 0 ? <p>此工作台没有可查看的应用。</p> : overview.map(({brand,apps}) => <section className="dw-workbench-brand" key={brand.brand_id}>
      <h3><Link to={'?'+new URLSearchParams({brand_id:brand.brand_id})}
        aria-label={`查看${brandName(brand)}的应用`}>{brandName(brand)}</Link></h3>
      <ul className="dw-app-list">{apps.map(app=><li className="dw-workbench-application" key={app.application_id}>{app.name}</li>)}</ul>
    </section>) : applications.length === 0
      ? <p>当前品牌在此工作台没有可查看的应用。</p>
      : <ul className="dw-app-list">{applications.map(app =>
        <li key={app.application_id} className="dw-workbench-application">
          <strong>{app.name}</strong>
          {canExecuteTask(app)
            ? <Link className="dw-button" to={taskCreationPath(brand, module, app.application_id)}
              state={{returnSection:'workbench-'+module.toLowerCase(),returnBrandId:brand}} aria-label={`为${app.name}创建任务`}>创建任务</Link>
            : <span>仅可查看</span>}
        </li>)}</ul>}
  </section>;
}

const unavailable = {
  NOT_RELEASED: '该应用暂未开放任务执行。',
  NO_EXECUTE_PERMISSION: '当前账号缺少该应用的任务执行或文件上传权限。',
  DEPENDENCY_UNAVAILABLE: '该应用的执行服务暂不可用。',
};
type TaskEntry = {
  brand_id: string;
  application_id: string;
  module_id: string;
  entry: string;
  reason: keyof typeof unavailable | 'AVAILABLE';
};

function useTaskTemplates(brand:string, module:string, appId:string, key:string, snapshot:object|undefined, enabled:boolean) {
  const [attempt,retry]=useState(0);
  const [result,setResult]=useState<{key:string;snapshot?:object;attempt:number;items:WorkflowTemplate[]|null}>();
  const current=enabled && result?.key===key && result.snapshot===snapshot && result.attempt===attempt ? result : undefined;
  useEffect(() => {
    if (!enabled) {setResult(undefined);return;}
    const controller=new AbortController();
    const query=new URLSearchParams({brand_id:brand,application_id:appId});
    coreAll<WorkflowTemplate>(`${workflowTemplateEndpoint}?${query}`,controller.signal).then(items => {
      if (controller.signal.aborted) return;
      const ids=new Set(items.map(item=>item?.template_id));
      if (ids.size!==items.length || items.some(item=>!item || typeof item.template_id!=='string' || !item.template_id ||
        item.brand_id!==brand || item.module_id!==module || item.application_id!==appId || !isPlainTemplate(item) ||
        typeof item.name!=='string' || !item.name.trim() || typeof item.description!=='string')) throw new ApiError(200,'INVALID_RESPONSE');
      setResult({key,snapshot,attempt,items:items.filter(item=>item.can_use===true)});
    }).catch(()=>{
      if (!controller.signal.aborted) setResult({key,snapshot,attempt,items:null});
    });
    return ()=>controller.abort();
  },[brand,module,appId,key,snapshot,enabled,attempt]);
  return {templates:current?.items,refresh:()=>retry(value=>value+1)};
}

function TaskTemplatePicker({templates,selectedId,select,refresh}:{
  templates:WorkflowTemplate[]|null|undefined; selectedId:string; select:(id:string)=>void; refresh:()=>void;
}) {
  if (templates===null) return <p role="alert">暂时无法读取该应用的模板。 <button className="dw-button" onClick={refresh}>重读模板</button></p>;
  if (!templates) return <p role="status">正在读取可用模板…</p>;
  const selected = templates.find(item => item.template_id === selectedId);
  return <div className="dw-task-scope">
    <label>使用模板（可选）<select value={selected?.template_id ?? ''} onChange={event => select(event.target.value)}>
      <option value="">不使用模板</option>
      {templates.map(item => <option key={item.template_id} value={item.template_id}>
        {item.name} · {item.scope === 'company' ? '公司模板' : '个人模板'}
      </option>)}
    </select></label>
    {selectedId && !selected && <p role="alert">该模板已不可用，请选择其他模板。</p>}
    {!selectedId && !templates.length && <p>当前应用暂无可用模板。</p>}
    {selected?.description && <p>{selected.description}</p>}
  </div>;
}

type TaskDirectory = {accessSnapshot?:object;brands:Brand[]; loading?:boolean; refreshing?:boolean; error?:string; retryDirectory?:()=>void};
type TaskLaunchProps = {
  brand:string; apps:Application[]; directory?:TaskDirectory; employee?:string; isSuperadmin?:boolean; onClose?:()=>void;
  registrations?:readonly WorkbenchAppRegistration[];
};

export default function TaskLaunch({brand, apps, directory, employee, isSuperadmin=false, onClose,
  registrations=defaultWorkbenchRegistrations}: TaskLaunchProps) {
  const [notify,setNotify]=useState(true);
  const [sensitive,setSensitive]=useState(false);
  const [taskName,setTaskName]=useState('');
  const [reminderTime,setReminderTime]=useState<string|null>(null);
  const [recipient,setRecipient]=useState<{choice:RecipientChoice;key:string;snapshot?:object}>();
  const [preparationError,setPreparationError]=useState('');
  const [plannedTime,setPlannedTime]=useState<string|null>(null);
  const [validationBusy,setValidationBusy]=useState(false);
  // Pin the exact request the person saw. A directory refresh must not replace it with another tab's task.
  const [validationPending,setValidationPending]=useState<string|null>(null);
  const [validationConflict,setValidationConflict]=useState('');
  const validationScope=useRef('');
  const validationRequest=useRef<AbortController|null>(null);
  const validationRunning=useRef(false);
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const module = workbenches.find(item => item.module === params.get('module'))?.module || '';
  const availableBrands = directory?.brands.filter(item => item.status === 'ACTIVE');
  const knownBrand = !availableBrands || availableBrands.some(item => item.brand_id === brand);
  const scopeReady = Boolean(brand && knownBrand && !directory?.loading && !directory?.error);
  const applications = scopeReady ? apps.filter(app => app.module_id === module) : [];
  const requestedApp=params.get('application_id')??'';
  const matching = applications.filter(app => app.application_id === requestedApp);
  const application = matching.length===1 ? matching[0] : undefined;
  const appId = application?.application_id || '';
  const templateId = params.get('template_id') ?? '';
  const canExecute = Boolean(application && canExecuteTask(application) && !directory?.refreshing);
  const validationRoute = params.get('brand_id')===brand && [...params.keys()].every(name=>
    ['brand_id','module','application_id','template_id'].includes(name) && params.getAll(name).length===1);
  const canOpenValidation = Boolean(employee && directory && canExecute && module==='P1' &&
    appId===PLATFORM_VALIDATION_APP && validationRoute && application && Number.isSafeInteger(application.revision) && application.revision>0);
  const accessSnapshot = directory?.accessSnapshot;
  const key = JSON.stringify([employee,brand,module,appId,application?.revision,canExecute,isSuperadmin,canOpenValidation]);

  const scope=JSON.stringify([employee,brand,module,requestedApp]);
  useEffect(()=>{
    validationRunning.current=false;setValidationBusy(false);setPreparationError('');
    if(validationScope.current!==scope){
      validationScope.current='';
      setValidationPending(null);setValidationConflict('');
      if(canOpenValidation && employee){
        validationScope.current=scope;
        try{
          const pending=getPendingValidation(employee,brand);
          if(pending){setValidationPending(JSON.stringify(pending));setTaskName(pending.task.body.display_name);}
        }catch{setValidationConflict('无法安全读取原任务的提交记录，请先核对我的操作，勿重复创建。');}
      }
    }
    return()=>validationRequest.current?.abort();
  },[employee,brand,canOpenValidation,key,accessSnapshot,scope]);
  const selectRecipient=useCallback((choice:RecipientChoice|undefined)=>{
    setRecipient(choice?{choice,key,snapshot:accessSnapshot}:undefined);
  },[key,accessSnapshot]);
  const [access, setAccess] = useState<{
    key:string; snapshot?:object; response?:TaskEntry; error?:string;
    registrations:readonly WorkbenchAppRegistration[]; registration?:WorkbenchAppRegistration;
  } | null>(null);
  const [attempt, refresh] = useState(0);
  const current = access?.key === key && access.snapshot === accessSnapshot &&
    access.registrations === registrations && canExecute ? access : null;

  useEffect(() => {
    setAccess(null);
    if (!brand || !module || !appId || !canExecute) return;
    const controller = new AbortController();
    const query = new URLSearchParams({brand_id:brand, application_id:appId});
    coreRequest<TaskEntry>('/me/workbench-task-entry?' + query, {signal:controller.signal}).then(response => {
      if (controller.signal.aborted) return;
      if (!response || response.brand_id !== brand || response.module_id !== module || response.application_id !== appId) {
        throw new ApiError(200, 'INVALID_RESPONSE');
      }
      const {entry,reason}=response;
      if (reason === 'AVAILABLE') {
        if (typeof entry !== 'string' || !entry.trim()) throw new ApiError(200, 'INVALID_RESPONSE');
        if (!(canOpenValidation && entry === 'PLATFORM_VALIDATION')) {
          const registration=resolveLaunchRegistration({brandId:brand,moduleId:module,applicationId:appId,entry},registrations);
          if (!registration) throw new ApiError(200, 'INVALID_RESPONSE');
          setAccess({key,snapshot:accessSnapshot,response,registrations,registration});
          return;
        }
      } else if (entry !== '' || typeof reason !== 'string' || !Object.hasOwn(unavailable,reason)) {
        throw new ApiError(200, 'INVALID_RESPONSE');
      }
      setAccess({key,snapshot:accessSnapshot,response,registrations});
    }).catch(error => {
      if (controller.signal.aborted) return;
      const denied=error instanceof ApiError&&[401,403,404].includes(error.status);
      setAccess({key,snapshot:accessSnapshot,registrations,error:denied?'当前账号无权使用该应用创建任务。':'暂时无法核对应用状态。'});
    });
    return () => controller.abort();
  }, [brand, module, appId, canExecute, canOpenValidation, key, attempt, accessSnapshot, registrations]);

  function choose(nextModule: string, nextApp?: string, templateId?: string, nextBrand = brand) {
    const next = new URLSearchParams();
    if (nextBrand) next.set('brand_id', nextBrand);
    if (nextModule) next.set('module', nextModule);
    if (nextApp) next.set('application_id', nextApp);
    if (templateId) next.set('template_id', templateId);
    setParams(next, {replace:true,state:location.state});
  }

  const canLaunch = canOpenValidation && current?.response?.reason==='AVAILABLE' && current.response.entry==='PLATFORM_VALIDATION';
  const LaunchPanel = current?.registration?.LaunchPanel;
  const canPrepare = canLaunch || Boolean(LaunchPanel);
  const canReadTemplates = current?.response?.reason==='NOT_RELEASED' || canPrepare;
  const {templates,refresh:refreshTemplates} = useTaskTemplates(brand,module,appId,key,accessSnapshot,canReadTemplates);
  const selectedTemplate = templates?.find(item=>item.template_id===templateId);
  const templateReady = !templateId || Boolean(selectedTemplate);
  const validPlannedTime = plannedTime===null || Date.parse(plannedTime)>Date.now();
  const chosenRecipient=recipient?.key===key && recipient.snapshot===accessSnapshot?recipient.choice:undefined;
  const validReminder=!notify || Boolean(chosenRecipient && (plannedTime===null || reminderTime && Date.parse(reminderTime)>Date.now() && Date.parse(reminderTime)<=Date.parse(plannedTime)));
  const recordChanged='任务记录已在其他窗口更改，请关闭此窗口并在我的操作中核对结果，勿重复创建。';
  const validationReadOnly=validationBusy || Boolean(validationPending || validationConflict);
  async function submitValidation(){
    if(!canLaunch||!employee||validationRunning.current||sensitive||validationConflict||validationScope.current!==scope)return;
    const controller=new AbortController();validationRequest.current=controller;validationRunning.current=true;setValidationBusy(true);setPreparationError('');
    const {signal}=controller;
    try{
      if(!navigator.locks?.request)throw new Error('当前浏览器无法安全核对其他窗口的任务，请保留原任务并在 Chrome 中重试。');
      const completed=await navigator.locks.request('ops-platform-validation:'+employee+':'+brand,{mode:'exclusive',ifAvailable:true},async lock=>{
        signal.throwIfAborted();
        if(!lock)throw new Error('其他窗口正在提交或核对任务，请回到原窗口查看结果。');
        let pending=getPendingValidation(employee,brand);
        if((pending?JSON.stringify(pending):null)!==validationPending){
          setValidationConflict(recordChanged);
          return false;
        }
        if(!pending){
          if(!validExecutionName(taskName.trim())||!validPlannedTime||!validReminder||!templateReady)return false;
          const notification:NotificationPreference|undefined=notify&&chosenRecipient?{enabled:true,...chosenRecipient,...(plannedTime&&reminderTime?{remind_at:new Date(reminderTime).toISOString()}:{})}:undefined;
          pending=startValidationSubmission(employee,brand,{display_name:taskName.trim(),require_confirmation:false,...(plannedTime?{run_at:new Date(plannedTime).toISOString()}:{})},notification);
        }
        try{
          const submitted=resumeValidationSubmission(employee,brand,pending,signal);
          setValidationPending(JSON.stringify(pending));
          await submitted;
          return true;
        }catch(error){
          if(signal.aborted && validationRequest.current===controller && validationScope.current===scope){
            setValidationPending(JSON.stringify(pending));
          }
          signal.throwIfAborted();
          const latest=getPendingValidation(employee,brand);
          // The submission helper clears a rejected operation only after confirming NOT_APPLIED.
          if(!latest && error instanceof ValidationNotApplied){
            setValidationPending(null);
          }else if(!latest || JSON.stringify(latest)!==JSON.stringify(pending)){
            setValidationConflict(recordChanged);
            return false;
          }else{
            setValidationPending(JSON.stringify(pending));
          }
          throw error;
        }
      });
      if(!completed||signal.aborted)return;
      setValidationPending(null);window.dispatchEvent(new Event(platformTasksChanged));onClose?.();
    }catch(error){if(!signal.aborted){
      setPreparationError(error instanceof Error&&!(error instanceof DOMException)?error.message:'无法核实原任务结果，请保留原任务，勿重复创建。');
    }}
    finally{if(validationRequest.current===controller){validationRunning.current=false;if(!signal.aborted)setValidationBusy(false);}}
  }
  return <>
  {onClose && <div className="dw-task-scope"><label>任务名称<input value={taskName} disabled={validationReadOnly} onChange={event=>setTaskName(event.target.value)} required maxLength={90} placeholder="例如：完成今日店铺数据采集"/></label></div>}
  <section className={directory ? 'task-create-fields' : 'dw-surface dw-config-preview'} aria-label="选择任务应用" inert={validationReadOnly}>
    {!brand && !directory && <p>请先选择任务所属的品牌。</p>}
    {(brand || directory) && <div className="dw-task-scope task-create-scope">
      {availableBrands && <label>品牌<select value={brand} onChange={event => choose(module, undefined, undefined, event.target.value)}>
        <option value="">请选择品牌</option>
        {brand && !knownBrand && <option value={brand} disabled>当前品牌不可选</option>}
        {availableBrands.map(item => <option key={item.brand_id} value={item.brand_id}>{brandName(item)}</option>)}
      </select></label>}
      <label>业务工作台<select value={module} onChange={event => choose(event.target.value)}>
        <option value="">请选择工作台</option>
        {workbenches.map(item => <option key={item.module} value={item.module}>{item.label}</option>)}
      </select></label>
      <label className="task-create-application">应用<select value={appId} onChange={event => choose(module, event.target.value)} disabled={!module || applications.length === 0}>
        <option value="">请选择应用</option>
        {applications.map(app => <option key={app.application_id} value={app.application_id}>{app.name}</option>)}
      </select></label>
    </div>}
    {(directory?.loading || directory?.refreshing) && <p role="status">正在核对品牌授权…</p>}
    {directory?.error && <p role="alert">{directory.error} {directory.retryDirectory && <button className="dw-button" onClick={directory.retryDirectory}>刷新权限</button>}</p>}
    {!directory?.loading && !directory?.error && brand && !knownBrand && <p role="alert">当前品牌不可用，请选择其他品牌。</p>}
    {module && scopeReady && applications.length === 0 && <p>当前品牌在此工作台没有可查看的应用。</p>}
    {templateId && scopeReady && !application && <p role="alert">该模板对应的应用当前不可用。</p>}
    {appId && !canExecute && !directory?.refreshing && <p>{unavailable.NO_EXECUTE_PERMISSION}</p>}
    {appId && canExecute && !current && <p role="status">正在核对应用执行资格…</p>}
    {current?.error && <p role="alert">{current.error} <button className="dw-button" onClick={() => {setAccess(null); refresh(value => value + 1);}}>重新核对</button></p>}
    {directory && <TaskTiming notify={notify} initialPlan={plannedTime}
      onSchedule={setPlannedTime} onReminder={setReminderTime}/>}
    {directory && !canReadTemplates && <div className="dw-task-scope"><label>使用模板（可选）
      <select disabled><option>不使用模板</option></select></label></div>}
    {canReadTemplates && <TaskTemplatePicker templates={templates} refresh={refreshTemplates}
      selectedId={templateId} select={id => choose(module, appId, id)}/>}
    {directory && <>
      <p className="task-create-note">模板只复用已批准的业务参数，账号和当前授权不会被复制。</p>
      <label className="task-create-check"><input type="checkbox" checked={notify} onChange={event=>{setNotify(event.target.checked);setRecipient(undefined);}}/>
        {isSuperadmin?'通过飞书发送提醒':'通过飞书提醒我'}</label>
      {notify && <TaskNotificationFields key={key} employee={employee??''} isSuperadmin={isSuperadmin}
        brand={brand} app={appId} allowed={canPrepare}
        accessSnapshot={directory.accessSnapshot} onSelection={selectRecipient}/>}
      <label className="task-create-check"><input type="checkbox" checked={sensitive} onChange={event=>setSensitive(event.target.checked)}/>此任务包含敏感操作（如发布、正式配置变更）</label>
      <p className="task-create-note" role={sensitive?'alert':undefined}>{sensitive?'该应用尚未接入敏感操作审批，暂不能创建此类任务。':'敏感操作不会因选择立即执行而自动越过审批。系统会在执行前暂停并要求有权限的员工确认。'}</p>
    </>}
    {LaunchPanel && application && current?.response && <LaunchPanel
      key={JSON.stringify([brand,appId,application.revision,current.response.entry])}
      employee={employee??''} isSuperadmin={isSuperadmin} brandId={brand} brand={availableBrands?.find(item=>item.brand_id===brand)}
      application={application} entry={current.response.entry} taskName={taskName} plannedTime={plannedTime}
      reminderTime={reminderTime} notify={notify} recipient={chosenRecipient} templateId={templateId}
      sensitive={sensitive} accessSnapshot={accessSnapshot} onClose={onClose}/>}
    {current?.response && current.response.reason !== 'AVAILABLE' && <p>{unavailable[current.response.reason]}</p>}
  </section>
  {validationConflict && <p role="alert">{validationConflict}</p>}
  {validationPending&&!validationConflict&&<p role="status">请先核对原任务结果，避免重复创建。</p>}
  {preparationError && <p role="alert">{preparationError}</p>}
  {onClose && <footer className="task-create-actions">
    <button className="dw-button" type="button" onClick={onClose}>取消</button>
    {!LaunchPanel && <button className="dw-button" type="button"
      disabled={!canLaunch||validationBusy||Boolean(validationConflict)||sensitive||(!validationPending&&(!validExecutionName(taskName.trim())||!validPlannedTime||!validReminder||!templateReady))}
      onClick={()=>void submitValidation()}>{validationBusy?'正在核对…':validationPending?'核对原任务':'创建任务'}</button>}
  </footer>}
  </>;
}

export function TaskLaunchModal({open=true, brands, brand, apps, loading, refreshing, error, retryDirectory, accessSnapshot,
  employee, isSuperadmin=false, onClose, registrations=defaultWorkbenchRegistrations}: TaskDirectory & Omit<TaskLaunchProps,'directory'> & {
  open?:boolean; onClose:()=>void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const description = useId();

  useEffect(() => {
    const element = dialog.current;
    if (!open || !element) return;
    const previousFocus = document.activeElement;
    element.showModal();
    return () => {
      element.close();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus({preventScroll:true});
    };
  }, [open]);

  if (!open) return null;
  return <dialog onKeyDown={keepDialogTabFocus} ref={dialog} className="task-create-dialog" aria-labelledby={title} aria-describedby={description}
    onCancel={event=>{event.preventDefault();onClose();}} onClick={event=>{if(event.target===event.currentTarget)onClose();}}>
    <div className="task-create-content">
      <header className="task-create-heading">
        <h2 id={title}>创建任务</h2>
        <button className="task-create-close" type="button" aria-label="关闭创建任务" onClick={onClose}>×</button>
      </header>
      <p id={description}>选择品牌、业务工作台和应用，核对当前是否可以创建任务。</p>
      <TaskLaunch brand={brand} apps={apps} employee={employee} isSuperadmin={isSuperadmin} onClose={onClose}
        registrations={registrations} directory={{brands,loading,refreshing,error,retryDirectory,accessSnapshot}}/>
    </div>
  </dialog>;
}
