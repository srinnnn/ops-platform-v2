import {keepDialogTabFocus} from '../ui/dialogFocus';
import React, {lazy, Suspense, useCallback, useEffect, useId, useRef, useState} from 'react';
import {Link, useLocation, useNavigate, useSearchParams} from 'react-router-dom';
import {ApiError, coreAll, coreRequest} from '../api/core';
import {bioreApp, bioreBrand} from '../api/p4';
import {brandName, type Application, type Brand} from './catalog';
import {workflowTemplateEndpoint,isAnfReviewPreset,type AnfReviewPreset,type WorkflowTemplate} from './workflowTemplate';
import {findLocalPreparation, saveLocalPreparation} from './reviewNavigation';
import {validExecutionName} from '../api/executionNames';
import {isRituals} from './rituals/task';
import {registeredReviewTool,useReviewShops} from './reviewEnrollment';
import type {ReviewFlow} from './reviewTaskSubmission';
import type {NotificationPreference} from '../api/taskNotifications';
import {PLATFORM_VALIDATION_APP} from '../api/platformValidation';
import {getPendingValidation,startValidationSubmission,resumeValidationSubmission,type ValidationSubmission as Submission} from '../api/platformValidationSubmission';
import {platformTasksChanged} from '../api/platformTasks';
import TaskNotificationFields, {type RecipientChoice, type RecipientDraft, TaskTiming} from './TaskNotificationFields';
import './task-create-modal.css';
import {isRapidoPromotion, rapidoBrand, type PromotionBuffer} from './rapidoPromotionApi';
import ClearancePreview, {canPreviewClearance} from './ClearancePreview';

const RapidoPromotion = lazy(() => import('./RapidoPromotion'));
const RapidoPromotionReview = lazy(() => import('./RapidoPromotionReview'));
const RapidoObservation = lazy(() => import('./RapidoObservation'));

function legacyPromotion(app:Application) {
  return app.promotion_live===undefined || app.promotion_live===false;
}

function promotionSimulation(brand:string,app:Application) {
  return brand===rapidoBrand && legacyPromotion(app) && app.promotion_simulation===true && app.promotion_standard===undefined && app.active &&
    app.actions.includes('view') && app.actions.includes('execute') && location.hostname==='127.0.0.1';
}

function promotionStandard(brand:string,app:Application) {
  return location.hostname==='127.0.0.1' && isRapidoPromotion(brand,app) && app.actions.includes('execute') &&
    (app.promotion_simulation===undefined || app.promotion_simulation===false) &&
    (app.promotion_standard==='LOCAL' || app.promotion_standard==='SAMPLE') ? app.promotion_standard : undefined;
}

function promotionObservation(brand:string,app:Application) {
  return location.hostname==='127.0.0.1' && brand===rapidoBrand && app.module_id==='P4' &&
    app.application_id==='p4-rapido-review' && app.active===true && app.actions.includes('view') &&
    app.promotion_observation===true && (app.promotion_simulation===undefined || app.promotion_simulation===false) &&
    (legacyPromotion(app) || app.promotion_live===true) &&
    ((legacyPromotion(app) && app.promotion_standard===undefined) || app.promotion_standard==='LOCAL' || app.promotion_standard==='SAMPLE');
}

function livePromotion(app:Application) {
  return !legacyPromotion(app) && (app.application_id==='p3-rapido-promotion'||app.application_id==='p4-rapido-review');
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

export function ApplicationWorkbench({brand, module, apps, overview=[],promotionBuffer,employee}: {
  employee?:string;
  brand:string; module:string; apps:Application[]; overview?:WorkbenchBrand[]; promotionBuffer?:PromotionBuffer;
}) {
  const applications = apps.filter(app => app.module_id === module);
  const platform=brand===rapidoBrand&&employee;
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
      : <ul className="dw-app-list">{applications.map(app => {
        const access=platform && app.promotion_platform===true && app.active && app.actions.includes('view') && app.promotion_simulation===undefined &&
          app.promotion_standard===undefined && app.promotion_live===undefined && app.promotion_observation===undefined
          ? {employee:platform,execute:app.actions.includes('execute')}:undefined;
        return <li key={app.application_id} className="dw-workbench-application">
        <strong>{app.name}</strong>
        {canPreviewClearance(brand,app)
          ? <Link className="dw-button" to={taskCreationPath(brand,module,app.application_id)}
            state={{returnSection:'workbench-p3',returnBrandId:brand}}>清仓配置预览</Link>
          : isRapidoPromotion(brand,app) && (access || app.promotion_platform===undefined &&
          (legacyPromotion(app) || app.promotion_live===true && promotionStandard(brand,app)))
          ? <Suspense fallback={<p role="status">正在打开常规促销…</p>}>
              <RapidoPromotion key={[app.revision,promotionStandard(brand,app),app.promotion_simulation,app.promotion_live,access?.employee,access?.execute].join('/')}
                revision={app.revision} buffer={promotionBuffer} simulation={promotionSimulation(brand,app)}
                standardMode={access?'PLATFORM':promotionStandard(brand,app)} live={!!access||app.promotion_live===true} access={access}/>
            </Suspense>
          : module==='P4' && app.application_id==='p4-rapido-review' && promotionSimulation(brand,app)
          ? <Suspense fallback={<p role="status">正在读取确认版本…</p>}><RapidoPromotionReview key={app.revision}/></Suspense>
          : app.actions.includes('execute') && !livePromotion(app) && !promotionObservation(brand,app)
          ? <Link className="dw-button" to={taskCreationPath(brand, module, app.application_id)}
            state={{returnSection:'workbench-'+module.toLowerCase(),returnBrandId:brand}} aria-label={`为${app.name}创建任务`}>创建任务</Link>
          : <span>仅可查看</span>}
        {access && module==='P4' && app.application_id==='p4-rapido-review' &&
          <Suspense fallback={<p role="status">正在读取常规促销…</p>}>
            <RapidoObservation key={[app.revision,access.employee,access.execute].join('/')} mode="PLATFORM" live access={access}/>
          </Suspense>}
        {promotionObservation(brand,app) &&
          <Suspense fallback={<p role="status">正在打开复查报告…</p>}>
            <RapidoObservation key={[app.revision,app.promotion_standard,app.promotion_live].join('/')}
              mode={app.promotion_standard} live={app.promotion_live===true}/>
          </Suspense>}
      </li>})}</ul>}
  </section>;
}

const unavailable = {
  NOT_RELEASED: '该应用暂未开放任务执行。',
  NO_EXECUTE_PERMISSION: '当前账号缺少该应用的任务执行或文件上传权限。',
  DEPENDENCY_UNAVAILABLE: '该应用的执行服务暂不可用。',
};
const LocalBioreReview = import.meta.env.MODE === 'local-biore' ? lazy(() => import('./BioreReview')) : undefined;
const RitualsWorkspace=lazy(()=>import('./RitualsWorkspace'));
const EnrolledReview=lazy(()=>import('./EnrolledReview'));
const PilotReview=lazy(()=>import('./PilotReview'));
const AnfReviewPreparation = lazy(() => import('./AnfReviewPreparation'));
const anfApplication = 'p4-anf-hco-review';
const anfBrands = new Set(['e4df136a99874a164cf5910e8f8921c9','ac21743329a6a4f80f7be4438c19c5ef']);

type TaskEntry = {
  brand_id: string;
  application_id: string;
  module_id: string;
  entry: '' | 'BIORE_REVIEW' | 'PLATFORM_VALIDATION' | 'P4_COLLECTOR_REVIEW' | 'RITUALS_REVIEW' | 'ANF_HCO_REVIEW';
  reason: keyof typeof unavailable | 'AVAILABLE';
};

function validPreset(preset: WorkflowTemplate['preset']) {
  return preset === undefined || (preset !== null && typeof preset === 'object' && 'sheet' in preset &&
    Object.keys(preset).length === 1 && typeof preset.sheet === 'string' &&
    preset.sheet.trim().length>0 && [...preset.sheet].length<=31 &&
    !/[\x00-\x1f\\\/?*\[\]:]/u.test(preset.sheet));
}

function useTaskTemplates(brand:string, module:string, appId:string, snapshot:object|undefined, enabled:boolean) {
  const key=JSON.stringify([brand,module,appId]);
  const [attempt,retry]=useState(0);
  const [result,setResult]=useState<{key:string;snapshot?:object;attempt:number;items:WorkflowTemplate[]|null}>();
  const current=enabled && result?.key===key && result.snapshot===snapshot && result.attempt===attempt ? result : undefined;
  useEffect(() => {
    if (!enabled) return;
    const controller=new AbortController();
    const query=new URLSearchParams({brand_id:brand,application_id:appId});
    coreAll<WorkflowTemplate>(`${workflowTemplateEndpoint}?${query}`,controller.signal).then(items => {
      if (controller.signal.aborted) return;
      const ids=new Set(items.map(item=>item?.template_id));
      if (ids.size!==items.length || items.some(item=>!item || typeof item.template_id!=='string' || !item.template_id ||
        item.brand_id!==brand || item.module_id!==module || item.application_id!==appId || item.archived!==false ||
        (item.scope!=='personal' && item.scope!=='company') || typeof item.name!=='string' || !item.name.trim() ||
        typeof item.description!=='string' ||
        (item.preset!==undefined && (module!=='P4'||item.can_use!==true||
          !(brand===bioreBrand&&appId===bioreApp&&validPreset(item.preset)||anfBrands.has(brand)&&appId===anfApplication&&isAnfReviewPreset(item.preset)))))) throw new ApiError(200,'INVALID_RESPONSE');
      setResult({key,snapshot,attempt,items:items.filter(item=>item.can_use===true)});
    }).catch(()=>{
      if (!controller.signal.aborted) setResult({key,snapshot,attempt,items:null});
    });
    return ()=>controller.abort();
  },[brand,module,appId,key,snapshot,enabled,attempt]);
  return {templates:current?.items,refresh:()=>retry(value=>value+1)};
}

function TaskTemplatePicker({templates,selectedId,select,refresh,anf=false}:{
  anf?: boolean;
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
    {!selectedId && !templates.length && <p>{anf ? '暂无已保存的工作流模板。' : '当前应用暂无可用模板。'}</p>}
    {selected?.description && <p>{selected.description}</p>}
  </div>;
}

type TaskDirectory = {accessSnapshot?:object;brands:Brand[]; loading?:boolean; refreshing?:boolean; error?:string; retryDirectory?:()=>void};
type TaskLaunchProps = {brand:string; apps:Application[]; directory?:TaskDirectory; employee?:string; isSuperadmin?:boolean; onClose?:()=>void};

export default function TaskLaunch({brand, apps, directory, employee, isSuperadmin=false, onClose}: TaskLaunchProps) {
  const [notify,setNotify]=useState(true);
  const [sensitive,setSensitive]=useState(false);
  const [taskName,setTaskName]=useState('');
  const [reminderTime,setReminderTime]=useState<string|null>(null);
  const [recipient,setRecipient]=useState<{choice:RecipientChoice;key:string;snapshot?:object}>();
  const [preparationError,setPreparationError]=useState('');
  const [plannedTime,setPlannedTime]=useState<string|null>(null);
  const [validationBusy,setValidationBusy]=useState(false);
  const [device,setDevice]=useState<'browser'|'computer'>('browser');
  const [collectorPreparation,setCollectorPreparation]=useState<{scope:string;flow:ReviewFlow;application:Application}>();
  const [anfPreparation,setAnfPreparation]=useState<{scope:string;device:'browser'|'computer';taskName:string;plannedTime:string|null;notification?:NotificationPreference;preset?:AnfReviewPreset}>();
  const [validationPending,setValidationPending]=useState<Submission|null>(null);
  const validationRequest=useRef<AbortController|null>(null);
  const validationRunning=useRef(false);
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate=useNavigate();
  const module = workbenches.find(item => item.module === params.get('module'))?.module || '';
  const availableBrands = directory?.brands.filter(item => item.status === 'ACTIVE');
  const knownBrand = !availableBrands || availableBrands.some(item => item.brand_id === brand);
  const scopeReady = Boolean(brand && knownBrand && !directory?.loading && !directory?.error);
  const applications = scopeReady ? apps.filter(app => app.module_id === module) : [];
  const requestedApp=params.get('application_id')??'';
  const application = applications.find(app => app.application_id === requestedApp);
  // Keep the review draft mounted during a directory reload. Only the verified
  // application below can grant directory access or allow submission.
  const reviewDraft=module==='P4' && Boolean(registeredReviewTool(brand,requestedApp) ||
    requestedApp===anfApplication && anfBrands.has(brand));
  const appId = application?.application_id || '';
  const canOpenValidation=Boolean(employee&&directory&&module==='P1'&&appId===PLATFORM_VALIDATION_APP);
  const canOpenRituals=Boolean(employee&&directory&&module==='P4'&&isRituals(brand,appId)&&application?.actions.includes('file.upload'));
  const canOpenCollector=Boolean(employee&&directory&&module==='P4'&&registeredReviewTool(brand,appId)&&application?.actions.includes('file.upload'));
  const canOpenAnf=Boolean(employee&&directory&&module==='P4'&&appId===anfApplication&&anfBrands.has(brand));
  const reviewNotifications=canOpenAnf || canOpenCollector;
  useEffect(()=>{
    validationRequest.current?.abort();validationRunning.current=false;setValidationBusy(false);setValidationPending(null);setPreparationError('');
    if(!canOpenValidation||!employee||!brand)return;
    try{const pending=getPendingValidation(employee,brand);setValidationPending(pending);if(pending)setTaskName(pending.task.body.display_name);}
    catch{setPreparationError('无法安全读取原任务的提交记录，请先核对我的操作，勿重复创建。');}
    return()=>validationRequest.current?.abort();
  },[employee,brand,canOpenValidation]);
  const templateId = params.get('template_id') ?? '';
  const canExecute = Boolean(application?.active && application.actions.includes('view') && application.actions.includes('execute'));
  const canOpenLocalBiore = Boolean(LocalBioreReview && employee && directory &&
    brand === bioreBrand && module === 'P4' && appId === bioreApp && application?.actions.includes('file.upload'));
  const clearancePreview = Boolean(application && canPreviewClearance(brand,application));
  const checkEntry = canExecute || clearancePreview;
  const revision = application?.revision;
  const key = JSON.stringify([employee, brand, module, appId, revision, canExecute, isSuperadmin]);
  const accessSnapshot = directory?.accessSnapshot;
  const selectRecipient=useCallback((choice:RecipientChoice|undefined)=>{
    setRecipient(choice?{choice,key,snapshot:accessSnapshot}:undefined);
  },[key,accessSnapshot]);
  const approvalScope = JSON.stringify([employee,brand,module,requestedApp,reviewDraft && isSuperadmin]);
  const draftRef=React.useMemo(()=>React.createRef<RecipientDraft>(),[approvalScope,notify]);
  const refreshingRecipients=reviewDraft && directory?.refreshing;
  const [ritualsAccess,setRitualsAccess]=useState<{scope:string;actions:string[]}>();
  const [clearanceAccess,setClearanceAccess]=useState<{scope:string;application:Application}>();
  const [approvedReviewScope, setApprovedReviewScope] = useState<string>();
  const [access, setAccess] = useState<{key:string; snapshot?:object; response?:TaskEntry; error?:string;denied?:boolean} | null>(null);
  const [attempt, refresh] = useState(0);
  const current = access?.key === key && access.snapshot === accessSnapshot && checkEntry ? access : null;

  useEffect(() => {
    if (!brand || !module || !appId || !checkEntry) return;
    const controller = new AbortController();
    setAccess(null);
    const query = new URLSearchParams({brand_id:brand, application_id:appId});
    coreRequest<TaskEntry>('/me/workbench-task-entry?' + query, {signal:controller.signal}).then(response => {
      if (controller.signal.aborted) return;
      if (!response || response.brand_id !== brand || response.module_id !== module || response.application_id !== appId ||
          (response.reason === 'AVAILABLE' ? !((canOpenRituals&&response.entry==='RITUALS_REVIEW')||(canOpenLocalBiore&&response.entry==='BIORE_REVIEW')||(canOpenValidation&&response.entry==='PLATFORM_VALIDATION')||(canOpenCollector&&response.entry==='P4_COLLECTOR_REVIEW')||(canOpenAnf&&response.entry==='ANF_HCO_REVIEW'))
            : response.entry !== '' || !Object.hasOwn(unavailable, response.reason))) {
        throw new ApiError(200, 'INVALID_RESPONSE');
      }
      setAccess({key, snapshot:accessSnapshot, response});
      if (clearancePreview && application) setClearanceAccess({scope:approvalScope,application});
      setRitualsAccess(response.entry==='RITUALS_REVIEW'&&application?{scope:approvalScope,actions:application.actions}:undefined);
      setApprovedReviewScope(response.reason === 'AVAILABLE' ? approvalScope : undefined);
    }).catch(error => {
      if (controller.signal.aborted) return;
      const denied=error instanceof ApiError&&[401,403,404].includes(error.status);
      if (denied) setClearanceAccess(undefined);
      if(denied||!(canOpenCollector||canOpenAnf||canOpenRituals))setApprovedReviewScope(undefined);
      setAccess({key,snapshot:accessSnapshot,denied,error:denied?'当前账号无权使用该应用创建任务。':'暂时无法核对应用状态。'});
    });
    return () => controller.abort();
  }, [brand, module, appId, checkEntry, clearancePreview, canOpenLocalBiore, canOpenValidation, canOpenCollector, canOpenAnf, canOpenRituals, key, attempt, accessSnapshot, approvalScope]);

  const collectorRechecking=approvedReviewScope===approvalScope&&!directory?.error&&
    Boolean(directory?.loading||(canOpenCollector&&canExecute&&(!current||current.error&&!current.denied)));
  const collectorEnabled=canOpenCollector&&current?.response?.reason==='AVAILABLE'&&current.response.entry==='P4_COLLECTOR_REVIEW';
  const collectorAppId=params.get('application_id')??'';
  const collectorShops=useReviewShops(brand,approvalScope,JSON.stringify((collectorEnabled||collectorRechecking)&&collectorPreparation?.scope===approvalScope?[collectorAppId]:[]));
  const collectorDenial=useRef({key,snapshot:accessSnapshot});collectorDenial.current={key,snapshot:accessSnapshot};
  useEffect(()=>{setCollectorPreparation(previous=>previous&&(previous.scope!==approvalScope||!directory?.loading&&(directory?.error||!canOpenCollector||!canExecute||current&&(current.denied||current.response&&current.response.reason!=='AVAILABLE')))?undefined:previous);},[approvalScope,directory?.loading,directory?.error,canOpenCollector,canExecute,current]);
  const collectorDenied=useCallback((error:unknown)=>{if(error instanceof ApiError&&[401,403,404].includes(error.status)){setApprovedReviewScope(undefined);setAccess({...collectorDenial.current,denied:true,error:'当前账号无权使用该应用创建任务。'});}},[]);
  useEffect(()=>{if(collectorShops.status==='forbidden')collectorDenied(collectorShops.error);},[collectorShops.status,collectorShops.error,collectorDenied]);
  function choose(nextModule: string, nextApp?: string, templateId?: string, nextBrand = brand) {
    if(nextBrand!==brand || nextModule!==module || nextApp!==appId) setDevice('browser');
    const next = new URLSearchParams();
    if (nextBrand) next.set('brand_id', nextBrand);
    if (nextModule) next.set('module', nextModule);
    if (nextApp) next.set('application_id', nextApp);
    if (templateId) next.set('template_id', templateId);
    setParams(next, {replace:true,state:location.state});
  }

  const canLaunch = Boolean(current?.response?.reason==='AVAILABLE'&&((canOpenLocalBiore&&current.response.entry==='BIORE_REVIEW')||(canOpenValidation&&current.response.entry==='PLATFORM_VALIDATION')||(canOpenAnf&&current.response.entry==='ANF_HCO_REVIEW')||(canOpenCollector&&current.response.entry==='P4_COLLECTOR_REVIEW')));
  const canReadTemplates = current?.response?.reason==='NOT_RELEASED' || canLaunch;
  const {templates,refresh:refreshTemplates} = useTaskTemplates(brand,module,appId,accessSnapshot,canReadTemplates);
  const selectedTemplate = templates?.find(item=>item.template_id===templateId);
  const templateReady = !templateId || Boolean(selectedTemplate);
  const validPlannedTime = plannedTime===null || Date.parse(plannedTime)>Date.now();
  const chosenRecipient=recipient?.key===key && recipient.snapshot===accessSnapshot?recipient.choice:undefined;
  const validReminder=!notify || Boolean(!refreshingRecipients && chosenRecipient && (reviewNotifications || plannedTime===null || reminderTime && Date.parse(reminderTime)>Date.now() && Date.parse(reminderTime)<=Date.parse(plannedTime)));
  async function submitValidation(){
    if(!canLaunch||!canOpenValidation||!employee||validationRunning.current||sensitive)return;
    const controller=new AbortController();validationRequest.current=controller;validationRunning.current=true;setValidationBusy(true);setPreparationError('');
    try{
      let pending=getPendingValidation(employee,brand);
      if(!pending){
        if(!validExecutionName(taskName.trim())||!validPlannedTime||!validReminder||!templateReady)return;
        const notification:NotificationPreference|undefined=notify&&chosenRecipient?{enabled:true,...chosenRecipient,...(plannedTime&&reminderTime?{remind_at:new Date(reminderTime).toISOString()}:{})}:undefined;
        pending=startValidationSubmission(employee,brand,{display_name:taskName.trim(),require_confirmation:false,...(plannedTime?{run_at:new Date(plannedTime).toISOString()}:{})},notification);
      }
      setValidationPending(pending);
      await resumeValidationSubmission(employee,brand,pending,controller.signal);
      if(controller.signal.aborted)return;
      setValidationPending(null);window.dispatchEvent(new Event(platformTasksChanged));onClose?.();
    }catch(error){if(!controller.signal.aborted){
      try{setValidationPending(getPendingValidation(employee,brand));}catch{/* Keep the original locked state when storage cannot be verified. */}
      setPreparationError(error instanceof Error?error.message:'无法核实原任务结果，请勿重复创建。');
    }}
    finally{if(validationRequest.current===controller){validationRunning.current=false;if(!controller.signal.aborted)setValidationBusy(false);}}
  }
  function openLocalReview() {
    if (!canLaunch || canOpenCollector || !employee || sensitive || !validExecutionName(taskName.trim()) || !validPlannedTime || !validReminder || !templateReady) return;
    const next = new URLSearchParams({brand_id:brand,module,application_id:appId,task_entry:'biore',mode:'create'});
    if (selectedTemplate) next.set('template_id',selectedTemplate.template_id);
    const notification:NotificationPreference|undefined=notify && chosenRecipient?{enabled:true,...chosenRecipient,...(plannedTime && reminderTime?{remind_at:new Date(reminderTime).toISOString()}:{})}:undefined;
    try {
      const localPreparationId=saveLocalPreparation(employee,plannedTime,notification,taskName.trim());
      setParams(next,{replace:true,state:{...location.state,localPreparationId}});
    } catch {setPreparationError('无法保存本次任务设置，请恢复浏览器存储后再提交。');}
  }
  function openAnfPreparation() {
    if (!canLaunch || !canOpenAnf || !application?.actions.includes('file.upload') || sensitive ||
      !validExecutionName(taskName.trim()) || !validPlannedTime || !validReminder || !templateReady) return;
    // Keep the intent confirmed on the original form while refreshed permissions
    // are checked. A directory refresh must never silently remove a reminder.
    setAnfPreparation({scope:approvalScope,device,taskName:taskName.trim(),plannedTime,
      ...(isAnfReviewPreset(selectedTemplate?.preset)?{preset:structuredClone(selectedTemplate.preset)}:{}),
      ...(notify&&chosenRecipient?{notification:{enabled:true,...chosenRecipient}}:{})});
  }

  function openCollectorPreparation(){
    if(!canLaunch||!canOpenCollector||sensitive||!validExecutionName(taskName.trim())||!validPlannedTime||!validReminder||!templateReady)return;
    setCollectorPreparation({scope:approvalScope,application:application!,flow:{taskName:taskName.trim(),plannedTime,
      ...(notify&&chosenRecipient?{notification:{enabled:true,...chosenRecipient}}:{})}});
  }
  const preparation=findLocalPreparation(employee,location.state?.localPreparationId,params.get('task_id'));
  const rechecking = approvedReviewScope === approvalScope &&
    !directory?.error && (directory?.loading || ((canOpenLocalBiore||canOpenAnf) && canExecute && !current));
  const reviewEnabled = canLaunch && templateReady;
  const checkingTemplate = canLaunch && Boolean(templateId) && templates===undefined;
  const canUploadOriginal = Boolean(application?.actions.includes('file.upload'));
  const anfReviewEnabled = reviewEnabled && canOpenAnf && canUploadOriginal;
  const anfRecheckFailed = approvedReviewScope===approvalScope && !directory?.error && canOpenAnf && canExecute &&
    current?.error && !current.denied;
  const retryAnfDirectory = approvedReviewScope===approvalScope && directory?.error ? directory.retryDirectory : undefined;
  const showAnf=Boolean(employee && anfPreparation?.scope===approvalScope && anfBrands.has(brand) &&
      (retryAnfDirectory || (directory?.loading || canUploadOriginal) && (anfReviewEnabled || rechecking || anfRecheckFailed || checkingTemplate)));
  useEffect(()=>{
    if(!showAnf)setAnfPreparation(undefined);
  },[showAnf]);
  const ritualsEnabled=canOpenRituals&&current?.response?.reason==='AVAILABLE'&&current.response.entry==='RITUALS_REVIEW';
  const ritualsRechecking=approvedReviewScope===approvalScope&&!directory?.error&&
    Boolean(directory?.loading||(canOpenRituals&&canExecute&&(!current||current.error&&!current.denied)));
  if(employee&&ritualsAccess?.scope===approvalScope&&(ritualsEnabled||ritualsRechecking)){
    return <>
      {!ritualsEnabled&&(current?.error?<p role="alert">{current.error} <button type="button" onClick={()=>refresh(n=>n+1)}>重新核对授权</button></p>:<p role="status">正在核对品牌授权，已填写的内容会保留。</p>)}
      <div hidden={!ritualsEnabled} inert={!ritualsEnabled}>
        <Suspense fallback={<p role="status">正在打开新品核价…</p>}>
          <RitualsWorkspace key={approvalScope} brandId={brand} employee={employee} actions={ritualsAccess.actions}
            suspended={!ritualsEnabled} initialBatch={taskName.trim()} openTask={params.get('task_id')||undefined}
            onDenied={collectorDenied} onBack={()=>choose(module)}/>
        </Suspense>
      </div>
    </>;
  }
  if(employee&&collectorPreparation?.scope===approvalScope&&(collectorEnabled||collectorRechecking)){
    const flow={...collectorPreparation.flow,onSubmitted:()=>{window.dispatchEvent(new Event(platformTasksChanged));onClose?.();}};
    const collectorApp=application??collectorPreparation.application;
    return <>{!collectorEnabled&&(current?.error?<p role="alert">{current.error} <button type="button" className="dw-button" onClick={()=>{setAccess(null);refresh(value=>value+1);}}>重新核对</button></p>:<p role="status">正在核对应用执行资格…</p>)}<div hidden={!collectorEnabled} inert={!collectorEnabled}><button type="button" className="dw-button" onClick={()=>setCollectorPreparation(undefined)}>返回任务设置</button><Suspense fallback={<p role="status">正在打开复查准备…</p>}>
      {registeredReviewTool(brand,collectorAppId)==='bape'?<PilotReview key={approvalScope} brandId={brand} applicationId={collectorAppId} employeeId={employee} canCreate suspended={!collectorEnabled} flow={flow}/>:collectorShops.status==='ready'?<EnrolledReview key={approvalScope} shops={collectorShops.shops} employee={employee} actions={collectorApp.actions} suspended={!collectorEnabled} onDenied={collectorDenied} flow={flow}/>:collectorShops.status==='error'?<><p role="alert">店铺信息读取失败，请重试。</p><button type="button" className="dw-button" onClick={collectorShops.reload}>重新读取店铺</button></>:collectorShops.status==='empty'?<><p role="status">此应用尚未登记可用店铺。</p><button type="button" className="dw-button" onClick={collectorShops.reload}>重新读取店铺</button></>:<p role="status">正在读取已登记店铺…</p>}
    </Suspense></div></>;
  }
  const clearanceEnabled=Boolean(application && clearancePreview && current?.response);
  const clearanceRechecking=clearanceAccess?.scope===approvalScope && !directory?.error &&
    Boolean(directory?.loading || (clearancePreview && (!current || (current.error && !current.denied))));
  if (clearanceAccess?.scope===approvalScope && (clearanceEnabled || clearanceRechecking)) {
    return <>
      {!clearanceEnabled && (current?.error ? <p role="alert">{current.error} <button type="button" className="dw-button" onClick={()=>refresh(value=>value+1)}>重新核对</button></p>
        : <p role="status">正在核对清仓配置授权，已填写的内容会保留。</p>)}
      <div hidden={!clearanceEnabled} inert={!clearanceEnabled}>
        <ClearancePreview key={approvalScope} brand={brand} app={application ?? clearanceAccess.application} employee={employee} suspended={!clearanceEnabled}/>
      </div>
    </>;
  }
  if (application && clearancePreview) {
    if (current?.error) return <p role="alert">{current.error} <button type="button" className="dw-button"
      onClick={()=>refresh(value=>value+1)}>重新核对</button></p>;
    return <p role="status">正在核对清仓配置授权…</p>;
  }
  if (employee && anfPreparation && showAnf) {
    return <><div hidden={!anfReviewEnabled} inert={!anfReviewEnabled}>
      <Suspense fallback={<p role="status">正在打开复查准备…</p>}>
        <AnfReviewPreparation key={approvalScope} scope={{employee_id:employee,brand_id:brand,application_id:anfApplication,
          shop_id:brand==='e4df136a99874a164cf5910e8f8921c9'?'ANF0S01':'HCO0S01'}}
          device={anfPreparation.device} taskName={anfPreparation.taskName} plannedTime={anfPreparation.plannedTime}
          notification={anfPreparation.notification}
          preset={anfPreparation.preset} onSaveTemplate={preset=>navigate('/workspace/templates?'+new URLSearchParams({brand_id:brand}),
            {state:{workflowDraft:{employee_id:employee,brand_id:brand,application_id:anfApplication,name:anfPreparation.taskName,preset}}})}
          onSubmitted={onClose?()=>{window.dispatchEvent(new Event(platformTasksChanged));onClose();}:undefined}
          suspended={!anfReviewEnabled} onBack={()=>setAnfPreparation(undefined)} onDenied={error=>{
            if (error instanceof ApiError && [401,403,404].includes(error.status)) {
              setApprovedReviewScope(undefined);setAccess({key,snapshot:accessSnapshot,error:'当前账号无权使用该应用创建任务。'});
            }
          }}/>
      </Suspense>
    </div>{retryAnfDirectory || anfRecheckFailed ? <p role="alert">{retryAnfDirectory ? directory?.error : current?.error} <button type="button" className="dw-button"
      onClick={retryAnfDirectory ?? (()=>{setAccess(null);refresh(value=>value+1);})}>重新核对</button></p> :
      !anfReviewEnabled&&<p role="status">正在核对应用执行资格…</p>}</>;
  }
  if (LocalBioreReview && employee && (reviewEnabled || rechecking || checkingTemplate) && params.get('task_entry') === 'biore') {
    return <>
      {!reviewEnabled && <p role="status">正在核对应用执行资格…</p>}
      <div hidden={!reviewEnabled} inert={!reviewEnabled}>
        <Suspense fallback={<p role="status">正在打开应用…</p>}>
          <LocalBioreReview key={approvalScope} employee={employee} canCreate initialPlannedTime={preparation?.plannedTime} initialTaskName={preparation?.taskName} initialNotification={preparation?.notification} preparationId={preparation?.id} preferredSheet={selectedTemplate?.preset&&'sheet' in selectedTemplate.preset?selectedTemplate.preset.sheet:undefined} suspended={!reviewEnabled} onDenied={error=>{
            if (error instanceof ApiError && [401,403,404].includes(error.status)) {
              setApprovedReviewScope(undefined);
              setAccess({key,snapshot:accessSnapshot,error:'当前账号无权使用该应用创建任务。'});
            }
          }}/>
        </Suspense>
      </div>
    </>;
  }

  return <>
  {onClose && <div className="dw-task-scope"><label>任务名称<input value={taskName} disabled={validationBusy||Boolean(validationPending)} onChange={event=>setTaskName(event.target.value)} required maxLength={90} placeholder="例如：完成今日店铺数据采集"/></label></div>}
  <section className={directory ? 'task-create-fields' : 'dw-surface dw-config-preview'} aria-label="选择任务应用" inert={validationBusy||Boolean(validationPending)}>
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
    {directory?.loading && <p role="status">正在核对品牌授权…</p>}
    {directory?.error && <p role="alert">{directory.error}</p>}
    {!directory?.loading && !directory?.error && brand && !knownBrand && <p role="alert">当前品牌不可用，请选择其他品牌。</p>}
    {module && scopeReady && applications.length === 0 && <p>当前品牌在此工作台没有可查看的应用。</p>}
    {templateId && scopeReady && !application && <p role="alert">该模板对应的应用当前不可用。</p>}
    {appId && !canExecute && <p>{unavailable.NO_EXECUTE_PERMISSION}</p>}
    {appId && canExecute && !current && <p role="status">正在核对应用执行资格…</p>}
    {current?.error && <p role="alert">{current.error} <button className="dw-button" onClick={() => {setAccess(null); refresh(value => value + 1);}}>重新核对</button></p>}
    {directory && <TaskTiming review={reviewNotifications} notify={notify} initialPlan={plannedTime}
      onSchedule={setPlannedTime} onReminder={setReminderTime}/>}
    {canOpenAnf && <fieldset className="task-create-modes">
      <legend>执行设备</legend>
      <label><input type="radio" name="anfDevice" checked={device==='browser'} onChange={()=>setDevice('browser')}/>浏览器插件</label>
      <label><input type="radio" name="anfDevice" checked={device==='computer'} onChange={()=>setDevice('computer')}/>员工机</label>
    </fieldset>}
    {directory && !canReadTemplates && <div className="dw-task-scope"><label>使用模板（可选）
      <select disabled><option>不使用模板</option></select></label></div>}
    {canReadTemplates && <TaskTemplatePicker anf={canOpenAnf} templates={templates} refresh={refreshTemplates}
      selectedId={templateId} select={id => choose(module, appId, id)}/>}
    {canOpenAnf && canLaunch && canUploadOriginal &&
      <a className="dw-button" href="/assets/anf-review/AF-HCO-Review-89db0cf1f3c3.xlsx"
        download="AF-HCO-标准核验模板.xlsx">下载标准核验模板（Excel）</a>}
    {directory && <>
      <p className="task-create-note">{canOpenAnf ? '工作流模板只复用任务设置。点击“创建任务”后上传原表，必填 Brand 和商品编号（也可写商品编码或 KIC）。Price Flag 和促销生效时间可选。' :
        '模板只复用已批准的业务参数；账号、Cookie、Token 和当前授权不会被复制。'}</p>
      <label className="task-create-check"><input type="checkbox" checked={notify} onChange={event=>{setNotify(event.target.checked);setRecipient(undefined);}}/>
        {canOpenCollector&&!plannedTime?'通过飞书发送提醒和复查结果':reviewNotifications && plannedTime?'通过飞书发送复查结果':isSuperadmin || reviewNotifications?'通过飞书发送提醒':'通过飞书提醒我'}</label>
      {notify && refreshingRecipients && !directory.loading && <small role="status">正在核对接收权限…</small>}
      {notify && <TaskNotificationFields scheduledReview={Boolean(reviewNotifications && plannedTime)}
        key={reviewDraft?approvalScope:key} draftRef={draftRef}
        employee={employee??''} isSuperadmin={isSuperadmin} brand={brand} app={reviewDraft?requestedApp:appId}
        allowed={Boolean(!refreshingRecipients && current?.response && canExecute && scopeReady && (reviewDraft
          ? canLaunch && application?.actions.includes('file.upload') : current.response.reason!=='NO_EXECUTE_PERMISSION'))}
        accessSnapshot={directory.accessSnapshot} onSelection={selectRecipient}/>}
      <label className="task-create-check"><input type="checkbox" checked={sensitive} onChange={event=>setSensitive(event.target.checked)}/>此任务包含敏感操作（如发布、正式配置变更）</label>
      <p className="task-create-note" role={sensitive?'alert':undefined}>{sensitive?'该应用尚未接入敏感操作审批，暂不能创建此类任务。':'敏感操作不会因选择立即执行而自动越过审批。系统会在执行前暂停并要求有权限的员工确认。'}</p>
    </>}
    {current?.response && current.response.reason !== 'AVAILABLE' && <p>{unavailable[current.response.reason]}</p>}
    {canOpenAnf && !application?.actions.includes('file.upload') && <p>当前账号缺少复查原表上传权限。</p>}
    {canOpenCollector&&registeredReviewTool(brand,appId)==='bape'&&<p className="task-create-note">请在已连接插件的 Chrome 中登录智慧商城 BAPE 店铺。下一步上传目标价表，确认后导出一次全部商品及规格并核价，不修改商品价格。</p>}
    {canLaunch&&canOpenLocalBiore && <p className="task-create-note">复查准备页沿用这里选择的执行方式。敏感操作需先完成该应用的服务端审批接入。</p>}
  </section>
  {validationPending&&<p role="status">请先核对原任务结果，避免重复创建。</p>}
  {preparationError && <p role="alert">{preparationError}</p>}
  {onClose && <footer className="task-create-actions">
    <button className="dw-button" type="button" onClick={onClose}>取消</button>
    <button className={canOpenAnf?'dw-button anf-review-submit':'dw-button'} type="button" disabled={!canLaunch||validationBusy||sensitive||(canOpenAnf&&!application?.actions.includes('file.upload'))||(!validationPending&&(!validExecutionName(taskName.trim())||!validPlannedTime||!validReminder||!templateReady))} onClick={()=>{if(canOpenValidation)void submitValidation();else if(canOpenAnf)openAnfPreparation();else if(canOpenCollector)openCollectorPreparation();else openLocalReview();}}>{validationBusy?'正在核对…':validationPending?'核对原任务':'创建任务'}</button>
  </footer>}
  </>;
}

export function TaskLaunchModal({open=true, brands, brand, apps, loading, refreshing, error, retryDirectory, accessSnapshot, employee, isSuperadmin=false, onClose}: TaskDirectory & {
  open?:boolean; brand:string; apps:Application[]; employee?:string; isSuperadmin?:boolean; onClose:()=>void;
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
      <TaskLaunch brand={brand} apps={apps} employee={employee} isSuperadmin={isSuperadmin} onClose={onClose} directory={{brands,loading,refreshing,error,retryDirectory,accessSnapshot}}/>
    </div>
  </dialog>;
}
