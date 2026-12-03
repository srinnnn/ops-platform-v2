import React, {useEffect, useState} from 'react';
import {flushSync} from 'react-dom';
import {Link, Navigate, useParams, useSearchParams} from 'react-router-dom';
import {ApiError, coreAll, type CoreEmployee} from '../api/core';
import {operationReceiptsEnabled} from '../api/operations';
import DigitalWorkspaceShell, {DeskPageHeading} from '../layout/DigitalWorkspaceShell';
import UiIcon from '../ui/UiIcon.jsx';
import {allowedActions, readBrandAccess} from './brandAccess';
import {brandName, type Application, type Brand} from './catalog';
import EmployeeFeedback from './EmployeeFeedback';
import FieldDictionary from './FieldDictionary';
import {bioreApp, bioreBrand} from '../api/p4';
import ReviewSchedules from './ReviewSchedules';
import PlatformDispatches from './PlatformDispatches';
import './employee-workspace.css';

const modules = [
  {id:'p1', label:'数据工作台', icon:'data'},
  {id:'p2', label:'素材工作台', icon:'image'},
  {id:'p3', label:'配置工作台', icon:'settings'},
  {id:'p4', label:'复查工作台', icon:'check'},
];
const tools = [
  {id:'history', label:'执行记录', icon:'history', description:'查看我的平台派发记录'},
  {id:'dictionary', label:'数据字典', icon:'data', description:'查阅品牌字段和来源'},
  {id:'feedback', label:'使用反馈', icon:'help', description:'反馈问题，查看处理进度'},
];
type Access = {brand?:Brand; apps:Application[]; message?:string};

function useWorkspace(user:CoreEmployee, brandId:string) {
  const [brands,setBrands]=useState<Brand[]>([]);
  const [access,setAccess]=useState<Access|null>(null);
  const [revision,setRevision]=useState(0);
  useEffect(()=>{
    let request:AbortController|undefined;
    let timer:ReturnType<typeof setTimeout>|undefined;
    function cancel(){request?.abort();clearTimeout(timer);}
    function suspend(){cancel();flushSync(()=>{setBrands([]);setAccess(null);});}
    async function load(){
      cancel();
      if(document.hidden)return;
      const controller=new AbortController();
      request=controller;
      const {signal}=controller;
      try{
        const directory=(await coreAll<Brand>('/brands',signal)).filter(b=>b.status==='ACTIVE');
        if(signal.aborted)return;
        setBrands(directory);
        const brand=directory.find(b=>b.brand_id===brandId);
        if(!brand){
          setAccess({apps:[],message:brandId?'该品牌不存在或当前账号无权访问。':undefined});
        }else{
          const grants=await readBrandAccess(user.employee_id,brandId,user.is_superadmin,signal);
          if(signal.aborted)return;
          const apps=grants.membershipEffective ? grants.apps.filter(app=>app.active)
            .map(app=>({...app,actions:allowedActions(app,grants.permission)})).filter(app=>app.actions.includes('view')) : [];
          setAccess({brand,apps});
        }
        timer=setTimeout(load,60000);
      }catch(error){
        if(signal.aborted)return;
        setBrands([]);setAccess({apps:[],message:error instanceof ApiError && [401,403].includes(error.status)
          ? '当前账号已无权读取该工作范围。':'工作范围暂时无法读取，请刷新后再试。'});
      }
    }
    function visibility(){if(document.hidden)suspend();else void load();}
    function restore(event:PageTransitionEvent){if(event.persisted)void load();}
    void load();
    document.addEventListener('visibilitychange',visibility);
    window.addEventListener('pagehide',suspend);
    window.addEventListener('pageshow',restore);
    return ()=>{cancel();document.removeEventListener('visibilitychange',visibility);window.removeEventListener('pagehide',suspend);window.removeEventListener('pageshow',restore);};
  },[user.employee_id,user.is_superadmin,user.revision,brandId,revision]);
  return {brands,access,retry:()=>{setAccess(null);setRevision(n=>n+1);}};
}

function Station({user,section,brandId,children,title}:{
  user:CoreEmployee;section:string;brandId:string;children?:React.ReactNode;title?:string;
}) {
  const [params,setParams]=useSearchParams();
  const {brands,access,retry}=useWorkspace(user,brandId);
  const scoped=(path:string)=>brandId?path+'?'+new URLSearchParams({brand_id:brandId}):path;
  const module=modules.find(item=>item.id===section);
  const tool=tools.find(item=>item.id===section);
  const current=title??module?.label??tool?.label??(section==='plans'?'执行计划':section==='apps'?'工作空间':'工作总览');
  const canReadPlans=brandId===bioreBrand && access?.apps.some(app=>app.module_id==='P4' && app.application_id===bioreApp);
  const workspaceTools=canReadPlans ? [{id:'plans',label:'执行计划',icon:'clock',description:'查看和取消我的复查计划'},...tools] : tools;
  const groups=[
    {label:'工作空间',links:[{path:scoped('/workspace'),label:'工作总览',icon:'home'},
      ...modules.map(item=>({path:scoped('/workspace/'+item.id),label:item.label,icon:item.icon,badge:item.id.toUpperCase()}))]},
    {label:'效率工具',links:workspaceTools.map(item=>({path:scoped('/workspace/'+item.id),label:item.label,icon:item.icon}))},
  ];
  const oldApp=params.get('application_id');
  if(section==='apps' && oldApp && access){
    const app=access.apps.find(a=>a.application_id===oldApp);
    const destination=modules.find(m=>m.id.toUpperCase()===app?.module_id)?.id;
    return <Navigate replace to={scoped(destination?'/workspace/'+destination:'/workspace')}/>;
  }
  const selected=access?.brand;
  const visibleApps=access?.apps.filter(a=>!module || a.module_id===module.id.toUpperCase())??[];
  const receipts=operationReceiptsEnabled();
  return <DigitalWorkspaceShell kind="employee" user={user} current={current} groups={groups} toolsLabel="帮助"
    extraLinks={[{path:scoped('/workspace/feedback'),label:'使用反馈'},...(receipts?[{path:'/operations',label:'我的操作'}]:[])]}
    sidebar={<div className="dw-brand-picker"><label htmlFor="dw-employee-brand">品牌范围</label><div className="dw-brand-choice"><span>当前品牌</span>
      <select id="dw-employee-brand" aria-label="品牌范围" value={brandId} onChange={e=>setParams(e.target.value?{brand_id:e.target.value}:{})}>
        <option value="">全部品牌</option>{brandId && !brands.some(b=>b.brand_id===brandId) && <option value={brandId} disabled>当前品牌</option>}
        {brands.map(b=><option key={b.brand_id} value={b.brand_id}>{brandName(b)}</option>)}</select></div></div>}
    actions={user.is_superadmin && <Link className="dw-button" to="/admin/cockpit" aria-label="管理中心"><UiIcon name="shield"/>管理中心</Link>}>
    {children ?? <>
      <DeskPageHeading title={section==='home'?'今天，把重要的工作交给系统。':current}
        eyebrow={section==='home'?'MY WORKSPACE':module?module.id.toUpperCase()+' · WORKSPACE':''}
        subtitle={selected?'当前品牌为'+brandName(selected):undefined}/>
      {access?.message && <p role="alert">{access.message} <button className="dw-button" onClick={retry}>刷新权限</button></p>}
      {section==='home' && <><h2>快速操作</h2><div className="dw-quickbar">{workspaceTools.map(item=>
        <Link className="dw-quick" key={item.id} to={scoped('/workspace/'+item.id)}><span className="dw-quick-icon"><UiIcon name={item.icon}/></span>
          <span><strong>{item.label}</strong><small>{item.description}</small></span></Link>)}</div></>}
      {(section==='history'||section==='home') && <PlatformDispatches key={brandId} brand={brandId} brands={brands} apps={access?.apps??[]} ready={Boolean(access&&!access.message)}/>}
      {section==='plans' && (canReadPlans?<ReviewSchedules brand={brandId}/>:<p role="status">{access?'当前范围没有可查看的执行计划。':'正在核对品牌授权…'}</p>)}
      {section==='feedback' && <EmployeeFeedback key={user.employee_id} brands={brands} currentBrandId={brandId} directoryError={access?.message} retryDirectory={retry}/>}
      {section==='dictionary' && <FieldDictionary user={user} brands={brandId?brands.filter(b=>b.brand_id===brandId):brands}/>}
      {(module || section==='apps') && <section className="dw-surface station-panel"><h2>授权应用</h2>
        {!access?<p role="status">正在核对品牌授权…</p>:!brandId?<p>选择品牌查看授权范围。</p>:visibleApps.length?
          <ul className="dw-app-list">{visibleApps.map(app=><li key={app.application_id}>{app.name}</li>)}</ul>:
          !access.message && <p role="status">当前范围暂无可用应用。</p>}
      </section>}
    </>}
  </DigitalWorkspaceShell>;
}
export default function EmployeeWorkspace({user,children,title}:{user:CoreEmployee;children?:React.ReactNode;title?:string}) {
  const {section='home'}=useParams();
  const [params]=useSearchParams();
  const brandId=params.get('brand_id')??'';
  if(section==='plans' && !brandId)return <Navigate replace to={'/workspace/plans?'+new URLSearchParams({brand_id:bioreBrand})}/>;
  if(section==='dispatches')return <Navigate replace to={{pathname:'/workspace/history',search:params.toString()}}/>;
  if(!['apps','home','plans',...modules.map(m=>m.id),...tools.map(t=>t.id)].includes(section))return <Navigate replace to={{pathname:'/workspace',search:brandId?new URLSearchParams({brand_id:brandId}).toString():''}}/>;
  return <Station key={JSON.stringify([user.employee_id,user.is_superadmin,user.revision,section,brandId])}
    user={user} section={section} brandId={brandId} title={title}>{children}</Station>;
}
