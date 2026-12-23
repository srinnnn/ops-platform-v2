import React, {useCallback, useContext, useEffect, useState} from 'react';
import {flushSync} from 'react-dom';
import {Link, Navigate, useLocation, useNavigate, useParams, useSearchParams} from 'react-router-dom';
import {ApiError, coreAll, type CoreEmployee} from '../api/core';
import {operationReceiptsEnabled} from '../api/operations';
import {MaintenanceContext, type ScopeResult} from '../auth/Maintenance';
import DigitalWorkspaceShell, {DeskPageHeading} from '../layout/DigitalWorkspaceShell';
import {allowedActions, readBrandAccess, ScopeMismatch} from './brandAccess';
import {brandName, type Application, type Brand} from './catalog';
import BrandSelect from '../ui/BrandSelect';
import EmployeeFeedback from './EmployeeFeedback';
import HomePreviews from './HomePreviews';
import ResumeWork from './ResumeWork';
import PlatformDispatches, {reviewBrandFor} from './PlatformDispatches';
import WorkflowTemplates, {WorkflowTemplatesHeading} from './WorkflowTemplates';
import {ApplicationWorkbench, TaskLaunchModal, taskCreationPath, workbenches, type WorkbenchBrand} from './TaskLaunch';
import './employee-workspace.css';
import {isRapidoPromotion, type PromotionBuffer} from './rapidoPromotionApi';

const tools = [
  {id:'templates', label:'我的工作流', icon:'package', description:'查看与管理工作流模板'},
  {id:'execution-plans', label:'执行计划', icon:'calendar', description:'查看自己的待执行计划'},
  {id:'history', label:'执行记录', icon:'history', description:'查看我的平台派发记录'},
  {id:'feedback', label:'使用反馈', icon:'help', description:'反馈问题，查看处理进度'},
];
const createAction = {id:'create', label:'创建任务', icon:'plus', description:'选择工作台和应用'};
const quickActions = [
  {...createAction,description:'立即执行或定时执行'},
  {id:'templates',label:'从模板创建',icon:'package',description:'复用已保存配置'},
];
type Access = {scope:string; brand?:Brand; apps:Application[]; workbenchBrands?:WorkbenchBrand[]; unavailableReports?:string[]; message?:string; retryable?:boolean;
  authorizationRevision?:number; promotion?:{scope:string;buffer:PromotionBuffer}};

async function readAppAccess(user:CoreEmployee, brandId:string, signal:AbortSignal) {
  const grants=await readBrandAccess(user.employee_id,brandId,user.is_superadmin,signal);
  const apps=grants.membershipEffective ? grants.apps.filter(app=>app.active)
    .map(app=>({...app,actions:allowedActions(app,grants.permission)})).filter(app=>app.actions.includes('view')) : [];
  return {apps,authorizationRevision:grants.permission.authorization_revision};
}

async function readVisibleApps(user:CoreEmployee, brandId:string, signal:AbortSignal) {
  return (await readAppAccess(user,brandId,signal)).apps;
}

async function readWorkbenchBrands(user:CoreEmployee, brands:Brand[], module:string, signal:AbortSignal, unavailableReports?:string[]) {
  const groups:WorkbenchBrand[]=[];
  for(let offset=0;offset<brands.length && !signal.aborted;offset+=4){
    const batch=await Promise.all(brands.slice(offset,offset+4).map(async brand=>{
      try{
        const apps=(await readVisibleApps(user,brand.brand_id,signal)).filter(app=>app.module_id===module);
        return apps.length?{brand,apps}:null;
      }catch(error){
        if(error instanceof ApiError && [403,404].includes(error.status)) return null;
        if(!unavailableReports || signal.aborted || error instanceof ScopeMismatch ||
          (error instanceof ApiError && error.status===401))throw error;
        unavailableReports.push(brandName(brand));
        return null;
      }
    }));
    groups.push(...batch.filter(group=>group!==null));
  }
  return groups;
}

function useWorkspace(user:CoreEmployee, brandId:string, workbenchModule?:string, overview=false, onChecking?:(checking:boolean)=>void) {
  const recovery=useContext(MaintenanceContext);
  const [brands,setBrands]=useState<Brand[]>([]);
  const [access,setAccess]=useState<Access|null>(null);
  const promotion=React.useRef<Access['promotion']>(undefined);
  const [revision,setRevision]=useState(0);
  const [readVersion,setReadVersion]=useState(0);
  useEffect(()=>{
    let request:AbortController|undefined;
    let timer:ReturnType<typeof setTimeout>|undefined;
    function cancel(){request?.abort();clearTimeout(timer);}
    function suspend(){cancel();if(!recovery?.active)flushSync(()=>{setBrands([]);setAccess(null);});}
    async function load(recoverySignal?:AbortSignal):Promise<ScopeResult>{
      if(recovery?.active && !recoverySignal)return false;
      cancel();
      if(document.hidden)return false;
      onChecking?.(true);
      if(!brandId && workbenchModule && !recoverySignal)setAccess(null);
      const controller=new AbortController();
      request=controller;
      const signal=recoverySignal?AbortSignal.any([recoverySignal,controller.signal]):controller.signal;
      let next:Access;
      let directory:Brand[];
      try{
        directory=(await coreAll<Brand>('/brands',signal)).filter(b=>b.status==='ACTIVE');
        if(signal.aborted)return false;
        const brand=directory.find(b=>b.brand_id===brandId);
        if(!brand){
          if(!brandId && (workbenchModule || overview)){
            const unavailableReports=overview?[] as string[]:undefined;
            const workbenchBrands=await readWorkbenchBrands(user,
              overview?directory.filter(item=>reviewBrandFor(item.brand_id)):directory,
              workbenchModule ?? 'P4',signal,unavailableReports);
            if(signal.aborted)return false;
            next={scope:brandId,apps:[],workbenchBrands,unavailableReports};
          }else{
            next={scope:brandId,apps:[],message:brandId?'该品牌不存在或当前账号无权访问。':undefined};
          }
        }else{
          const grants=await readAppAccess(user,brandId,signal);
          if(signal.aborted)return false;
          next={scope:brandId,brand,...grants};
        }
      }catch(error){
        if(signal.aborted || (recovery?.active && !recoverySignal))return false;
        if(recoverySignal && error instanceof ScopeMismatch)throw new ApiError(403,'PERMISSION_DENIED');
        const denied=error instanceof ApiError && [401,403,404].includes(error.status);
        if(recoverySignal && !denied)return false;
        directory=[];
        const retryable=error instanceof ApiError && ([0,408,429].includes(error.status) || error.status>=500);
        next={scope:brandId,apps:[],retryable,message:denied
          ? '当前账号已无权读取该工作范围。':'工作范围暂时无法读取，请刷新后再试。'};
      }
      // Stage results during recovery until the session has been rechecked.
      const apply=()=>{
        if(signal.aborted)return;
        // Station already isolates employee, revision and brand. Keep inputs across suspension only
        // if the freshly checked grant and application still describe the same workbench.
        if(workbenchModule==='P3'){
          const app=next.apps.find(item=>isRapidoPromotion(brandId,item));
          if(!app || ((app.promotion_live||app.promotion_platform) && !app.actions.includes('execute')))promotion.current=undefined;
          else {
            const scope=JSON.stringify([next.brand?.access_epoch,next.authorizationRevision,app.revision,
              app.promotion_live,app.promotion_standard,app.promotion_simulation,app.promotion_platform,app.actions.includes('execute')]);
            if(promotion.current?.scope!==scope)promotion.current={scope,buffer:{}};
            next.promotion=promotion.current;
          }
        }
        setBrands(directory);
        setAccess(next);
        onChecking?.(false);
        if(recoverySignal)setReadVersion(n=>n+1);
        timer=setTimeout(load,60000);
      };
      if(!recoverySignal && !recovery?.active)apply();
      return {signal,apply};
    }
    function visibility(){if(document.hidden)suspend();else void load();}
    function restore(event:PageTransitionEvent){if(event.persisted)void load();}
    recovery?.checks.add(load);
    void load();
    document.addEventListener('visibilitychange',visibility);
    window.addEventListener('pagehide',suspend);
    window.addEventListener('pageshow',restore);
    return ()=>{recovery?.checks.delete(load);cancel();document.removeEventListener('visibilitychange',visibility);window.removeEventListener('pagehide',suspend);window.removeEventListener('pageshow',restore);};
  },[user.employee_id,user.is_superadmin,user.revision,brandId,workbenchModule,overview,revision,recovery,onChecking]);
  return {brands,readVersion,access:access?.scope===brandId?access:null,retry:()=>{setAccess(null);setRevision(n=>n+1);}};
}

function Station({user,section,brandId,children,title,taskDialog}:{
  user:CoreEmployee;section:string;brandId:string;children?:React.ReactNode;title?:string;taskDialog?:React.ReactNode;
}) {
  const [,setParams]=useSearchParams();
  const location=useLocation();
  const navigate=useNavigate();
  const workbench=workbenches.find(item=>item.id===section);
  const overview=section==='history'||section==='home';
  const {brands,access,retry,readVersion}=useWorkspace(user,brandId,workbench?.module,overview);
  const readTemplateApps=useCallback((id:string,signal:AbortSignal)=>readVisibleApps(user,id,signal),[user.employee_id,user.revision,user.is_superadmin]);
  const scoped=(path:string)=>brandId?path+'?'+new URLSearchParams({brand_id:brandId}):path;
  const tool=[createAction,...tools].find(item=>item.id===section);
  const current=title??workbench?.label??tool?.label??'工作总览';
  const [showBatchHint,setShowBatchHint]=useState(false);
  const workspaceTools=tools;
  const groups=[
    {label:'工作空间',links:[{path:scoped('/workspace'),label:'工作总览',icon:'home'},
      ...workbenches.map(item=>({path:scoped('/workspace/'+item.id),label:item.label,icon:item.icon}))]},
    {label:'效率工具',links:workspaceTools.map(item=>({path:scoped('/workspace/'+item.id),label:item.label,icon:item.icon}))},
  ];
  const selected=access?.brand;
  const receipts=operationReceiptsEnabled();
  return <DigitalWorkspaceShell kind="employee" user={user} current={current} groups={groups} toolsLabel="帮助"
    extraLinks={[{path:'/downloads',label:'Chrome 插件'},{path:scoped('/workspace/feedback'),label:'使用反馈'},...(receipts?[{path:'/operations',label:'我的操作'}]:[])]}
    sidebar={<div className="dw-brand-picker"><div className="dw-brand-choice"><span>当前品牌</span>
      <BrandSelect id="dw-employee-brand" aria-label="品牌范围" value={brandId} onChange={value=>setParams(value?{brand_id:value}:{})}
        options={[{value:'',label:'全部品牌'},...(brandId&&!brands.some(b=>b.brand_id===brandId)?[{value:brandId,label:'当前品牌',disabled:true}]:[]),...brands.map(b=>({value:b.brand_id,label:brandName(b)}))]}/></div></div>}
    actions={<button type="button" className="dw-button" aria-label="搜索" onClick={()=>{
      const field=document.getElementById('dw-home-task-search');
      if(section==='home' && field instanceof HTMLInputElement && !field.disabled){field.focus();return;}
      navigate(scoped('/workspace'),{state:{focusTaskSearch:true},replace:section==='home'});
    }}><span aria-hidden="true">⌕</span>搜索</button>}>
    <React.Fragment key={section==='feedback'?'feedback':readVersion}>
    {children ?? <>
      {section==='templates' && (!access || access.message) && <WorkflowTemplatesHeading/>}
      {section!=='feedback' && section!=='templates' && <DeskPageHeading title={section==='home'?'今天，把重要的工作交给系统。':workbench?.title ?? current}
        eyebrow={workbench?.eyebrow ?? (section==='home'?'MY WORKSPACE · V4':section==='execution-plans'?'SCHEDULED EXECUTION':section==='history'?'EXECUTION HISTORY':'')}
        meta={workbench ? <Link className="dw-button dw-workbench-create" to={taskCreationPath(brandId, workbench.module)}
          state={{returnSection:section,returnBrandId:brandId}}><span aria-hidden="true">＋</span> {workbench.createLabel}</Link> : section==='home'?new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'long',day:'numeric',weekday:'long'}).format(new Date()):section==='execution-plans'?<Link className="dw-button primary" to={scoped('/workspace/'+createAction.id)}
          state={{returnSection:section,returnBrandId:brandId}}>＋ 安排任务</Link>:undefined}
        subtitle={workbench ? <>{workbench.description} 当前品牌：<strong>{selected ? brandName(selected) : brandId ? '当前品牌' : '全部品牌'}</strong></> : section==='home'?'快速安排任务，系统自动执行；需要你判断时，再提醒你介入。':section==='execution-plans'?'查看定时任务、下次执行时间和提醒对象。':section==='history'?'查看自动执行结果、人工介入、重试和最终业务回执。':selected?'当前品牌为'+brandName(selected):undefined}/>}
      {!!access?.unavailableReports?.length && <p role="status">{access.unavailableReports.join('、')} 的复查报告暂时无法读取，系统会自动重试。</p>}
      {access?.message && <p role="alert">{access.message} <button className="dw-button" onClick={retry}>刷新权限</button></p>}
      {section==='home' && <><header className="dw-home-section-heading"><h2>快速操作</h2><span>常用操作，一步开始</span></header><div className="dw-quickbar">{quickActions.map(item=>
        <Link className="dw-quick" key={item.id} to={scoped('/workspace/'+item.id)}
          state={item.id===createAction.id?{returnSection:'home',returnBrandId:brandId}:undefined}><span className="dw-quick-icon" aria-hidden="true">{item.id===createAction.id?'＋':'▧'}</span>
          <span><strong>{item.label}</strong><small>{item.description}</small></span></Link>)}
        <button type="button" className="dw-quick" aria-label="批量创建" onClick={()=>setShowBatchHint(true)}>
          <span className="dw-quick-icon" aria-hidden="true">▦</span><span><strong>批量创建</strong><small>一次安排多项工作</small></span>
        </button>
        <ResumeWork brand={brandId} brands={brands} apps={access?.apps??[]} ready={Boolean(access&&!access.message)}/></div>
        {showBatchHint && <p role="status">批量创建入口：后续接入 CSV / 货号清单导入与批量校验</p>}</>}
      {overview && <PlatformDispatches key={brandId} reviewBrands={access?.workbenchBrands} brand={brandId} brands={brands} apps={access?.apps??[]}
        ready={Boolean(access&&!access.message)} searchable={section==='home'} focusRequest={location.state?.focusTaskSearch?location.key:undefined}/>}
      {section==='home' && access && !access.message && <HomePreviews key={'previews:' + brandId} brand={brandId} brands={brands} apps={access.apps}/>}
      {section==='execution-plans' && <PlatformDispatches brand={brandId} brands={brands} apps={access?.apps??[]} ready={Boolean(access&&!access.message)} planned/>}
      {workbench && (access && !access.message
        ? <><ApplicationWorkbench employee={user.employee_id} key={access.promotion?.scope??access.authorizationRevision} brand={brandId} module={workbench.module} apps={access.apps} overview={access.workbenchBrands} promotionBuffer={access.promotion?.buffer}/>
          <PlatformDispatches key={workbench.module+brandId} moduleId={workbench.module} brand={brandId} brands={brands} apps={access.apps}
            reviewBrands={workbench.module==='P4'?access.workbenchBrands:undefined}/></>
        : !access && <p role="status">正在核对品牌授权…</p>)}
      {section==='templates' && (access && !access.message
        ? <WorkflowTemplates key={user.employee_id+':'+brandId} readApps={readTemplateApps} brand={brandId} brands={brands} apps={access.apps} admin={user.is_superadmin}
          employee={user.employee_id} draft={location.state?.workflowDraft} onDraftConsumed={draft=>{
            if(location.state?.workflowDraft!==draft)return;
            const {workflowDraft:_,...remaining}=location.state;
            navigate(location.pathname+location.search+location.hash,{replace:true,state:remaining});
          }}/>
        : !access && <p role="status">正在核对品牌授权…</p>)}
      {section==='feedback' && <EmployeeFeedback key={user.employee_id} brands={brands} currentBrandId={brandId} directoryError={access?.message} retryDirectory={retry}/>}
    </>}
    </React.Fragment>
    {taskDialog}
  </DigitalWorkspaceShell>;
}

function StationTaskDialog({user,brandId,onClose}:{user:CoreEmployee;brandId:string;onClose:()=>void}) {
  const [refreshing,setRefreshing]=useState(false);
  const {brands,access,retry}=useWorkspace(user,brandId,undefined,false,setRefreshing);
  return <TaskLaunchModal employee={user.employee_id} isSuperadmin={user.is_superadmin} accessSnapshot={access??undefined} brands={brands} brand={brandId} apps={access?.apps??[]}
    loading={!access} refreshing={refreshing} error={access?.message} retryDirectory={access?.retryable?retry:undefined} onClose={onClose}/>;
}

export default function EmployeeWorkspace({user,children,title}:{user:CoreEmployee;children?:React.ReactNode;title?:string}) {
  const {section:requestedSection='home'}=useParams();
  const [params]=useSearchParams();
  const navigate=useNavigate();
  const {state}=useLocation();
  const selectedBrand=params.get('brand_id')??'';
  const creating=requestedSection===createAction.id;
  const returnSections=['home','templates','execution-plans',...workbenches.map(item=>item.id)];
  const fromWorkspace=creating && returnSections.includes(state?.returnSection) && typeof state?.returnBrandId==='string';
  const section=creating?(fromWorkspace?state.returnSection:'home'):requestedSection;
  const brandId=fromWorkspace?state.returnBrandId:selectedBrand;
  if(requestedSection==='dispatches')return <Navigate replace to={{pathname:'/workspace/history',search:params.toString()}}/>;
  if(!['home',...tools.map(t=>t.id),...workbenches.map(item=>item.id)].includes(section))return <Navigate replace to={{pathname:'/workspace',search:brandId?new URLSearchParams({brand_id:brandId}).toString():''}}/>;
  function closeTaskDialog(){
    if(fromWorkspace) navigate(-1);
    else navigate({pathname:'/workspace',search:brandId?new URLSearchParams({brand_id:brandId}).toString():''},{replace:true});
  }
  return <Station key={JSON.stringify([user.employee_id,user.is_superadmin,user.revision,section,brandId])}
    user={user} section={section} brandId={brandId} title={title}
    taskDialog={creating&&<StationTaskDialog user={user} brandId={selectedBrand} onClose={closeTaskDialog}/>}>{children}</Station>;
}
