import {dispatchDates} from '../api/platformTasks';
import React, { useEffect, useState } from 'react';
import { Link, Navigate, useParams, useSearchParams } from 'react-router-dom';
import { coreAll, type CoreEmployee } from '../api/core';
import { useAuth } from '../auth/AuthProvider.jsx';
import DigitalWorkspaceShell, { DeskPageHeading } from '../layout/DigitalWorkspaceShell';
import { brandName, type Brand } from '../workspace/catalog';
import EmployeeFeedback from '../workspace/EmployeeFeedback';
import PlatformDictionary from './PlatformDictionary';
import EfficiencyTiming from './EfficiencyTiming';
import DispatchSummary, {type DispatchSummaryView} from './DispatchSummary';
import DashboardOverview from './DashboardOverview';
import BrandOperations from './BrandOperations';
import BusinessOperations from './BusinessOperations';
import SystemMonitoring from './SystemMonitoring';
import { AdminAreaWorkspace } from './AdminDetailWorkspace';
import { cockpitPages } from './cockpitPages';
import BrandSelect from '../ui/BrandSelect';
import { adminGroups, adminTools, cockpitPath as path } from './adminNavigation';
import './station-cockpit.css';

type Page = keyof typeof cockpitPages;
const root = '/admin/cockpit';
const windows: Record<string,string> = {today:'今天','7d':'近 7 天','30d':'近 30 天',custom:'自定义'};
const efficiencyWindows: Record<string,string> = {'30d':'近 30 天','7d':'近 7 天','90d':'近 90 天',all:'全部时间'};
const efficiencyModules: Record<string,string> = {P1:'P1 · 数据',P2:'P2 · 素材',P3:'P3 · 配置',P4:'P4 · 复查'};
const directoryLoading='正在核对管理范围…';
const directoryUnavailable='管理范围暂不可用。';
const brandUnavailable='该品牌不存在或已不在当前管理范围内。';
export default function StationCockpit({user}: {user:CoreEmployee}) {
  const {section='overview'}=useParams();
  const [params]=useSearchParams();
  const search = params.size ? '?' + params : '';
  if (!user.is_superadmin) return <section role="alert">当前员工无系统管理权限。 <Link to="/workspace">返回工作总览</Link></section>;
  if (section === 'security' || section === 'employees') return <AdminAreaWorkspace user={user} area={section}/>;
  if (!Object.hasOwn(cockpitPages,section)) return <Navigate replace to={root + search}/>;
  return <CockpitPage user={user} section={section as Page}/>;
}

function CockpitPage({user,section}: {user:CoreEmployee;section:Page}) {
  const [params,setParams]=useSearchParams();
  const {refresh}=useAuth();
  const [brands,setBrands]=useState<Brand[]>([]);
  const [directory,setDirectory]=useState(directoryLoading);
  const [query,setQuery]=useState('');
  const [status,setStatus]=useState('全部');
  const needsBrands=section!=='system' && section!=='feedback' && section!=='dictionary';
  useEffect(()=>{
    if(!needsBrands)return;
    let controller:AbortController;
    function clear(){controller?.abort();setBrands([]);setDirectory(directoryLoading);}
    async function load(){
      clear();
      if(document.hidden)return;
      controller=new AbortController();
      const signal=controller.signal;
      try {
        const records=await coreAll<Brand>('/admin/brands',signal);
        if(!signal.aborted){setBrands(records);setDirectory('');}
      } catch {
        if(!signal.aborted){setDirectory(directoryUnavailable);void refresh();}
      }
    }
    void load();
    const timer=window.setInterval(load,60_000);
    document.addEventListener('visibilitychange',load);
    window.addEventListener('pageshow',load);
    window.addEventListener('pagehide',clear);
    return ()=>{controller?.abort();clearInterval(timer);document.removeEventListener('visibilitychange',load);window.removeEventListener('pageshow',load);window.removeEventListener('pagehide',clear);};
  },[refresh,user.employee_id,needsBrands]);
  useEffect(()=>{setQuery('');setStatus('全部');},[section]);
  const key=section as Page;
  const page=cockpitPages[key];
  const selected=params.get('brand_id') || '';
  const isEfficiency=key==='efficiency';
  const requestedWindow=params.get('window') || '';
  const efficiencyRanges=Object.hasOwn(windows,requestedWindow) && !Object.hasOwn(efficiencyWindows,requestedWindow)
    ? {...efficiencyWindows,[requestedWindow]:windows[requestedWindow]} : efficiencyWindows;
  const range=isEfficiency
    ? Object.hasOwn(efficiencyRanges,requestedWindow) ? requestedWindow : '30d'
    : Object.hasOwn(windows,requestedWindow) ? requestedWindow : '7d';
  const requestedModule=params.get('module_id') || '';
  const moduleId=Object.hasOwn(efficiencyModules,requestedModule)?requestedModule:'';
  const start=params.get('from') || '',end=params.get('to') || '';
  const invalid=Boolean(start && end && start>end);
  const windowText=range==='custom' && start && end && !invalid
    ? start+' 至 '+end : (isEfficiency?efficiencyRanges:windows)[range];
  function change(name:string,value:string){
    const next=new URLSearchParams(params);
    if(value)next.set(name,value);else next.delete(name);
    if(name==='window' && value!=='custom'){next.delete('from');next.delete('to');}
    setParams(next);
  }
  function resetEfficiency(){
    const next=new URLSearchParams(params);
    for(const key of ['brand_id','module_id','window','from','to'])next.delete(key);
    setParams(next);
  }
  const applicationFilter={value:params.get('application_id')||'',onChange:(id:string)=>change('application_id',id)};
  const scoped=(p:string,includeApplication=true)=>{
    const next=new URLSearchParams(params);
    if(!includeApplication)next.delete('application_id');
    return p+(next.size?'?'+next:'');
  };
  const shown=brands.filter(b=>(!selected||b.brand_id===selected)&&(status==='全部'||b.status===status)&&brandName(b).toLowerCase().includes(query.toLowerCase().trim()));
  const context=brands.find(b=>b.brand_id===selected);
  const ready=!directory && (!selected||Boolean(context));
  const isOperations=key==='brands'||key==='business';
  const missingBrand=Boolean(selected&&!context&&!directory);
  const unavailableSummary:DispatchSummaryView={rows:[],total:null,
    error:missingBrand?brandUnavailable:directory===directoryUnavailable?directoryUnavailable:''};
  const scopeLabel=context?brandName(context):selected?'当前范围不可用':'全部品牌';
  const summaryKey=JSON.stringify([user.employee_id,selected,range,start,end]);
  const brandFilter=<BrandSelect aria-label="品牌范围" value={selected} onChange={value=>change('brand_id',value)}
    options={[{value:'',label:'全部品牌'},...(selected&&!context?[{value:selected,label:'当前范围不可用'}]:[]),...brands.map(b=>({value:b.brand_id,label:brandName(b)}))]}/>;

  const dateFields=range==='custom' && <div className="station-date-range" role="group" aria-label="自定义日期">
    <label>开始日期 <input type="date" value={start} onChange={event=>change('from',event.target.value)}/></label>
    <label>结束日期 <input type="date" value={end} onChange={event=>change('to',event.target.value)}/></label>
    {invalid && <span role="alert">结束日期不能早于开始日期。</span>}
  </div>;

  function businessLink(brandId:string) {
    const next=new URLSearchParams(params);
    next.set('brand_id',brandId);
    return path('business')+'?'+next;
  }
  const brandOperations=(summary:DispatchSummaryView)=><BrandOperations application={summary.application} summary={summary} brands={shown} scope={ready ? dispatchDates(range,start,end) : undefined}
    scopeLabel={scopeLabel} activeBrandCount={directory?null:brands.filter(b=>b.status==='ACTIVE').length}
    businessLink={businessLink}
    filters={<div className="station-controls">
      <input aria-label="搜索品牌" placeholder="搜索品牌名称" value={query} onChange={e=>setQuery(e.target.value)}/>
      <select aria-label="品牌状态" value={status} onChange={e=>setStatus(e.target.value)}>
        <option>全部</option><option value="ACTIVE">有效</option><option value="INACTIVE">停用</option>
      </select>
    </div>}/>;
  const businessOperations=(summary:DispatchSummaryView)=><BusinessOperations summary={summary} scopeLabel={scopeLabel} detailsDisabled={!ready}
    scope={ready ? {brand:selected,application:summary.application,...dispatchDates(range,start,end)} : undefined}/>;
  return <DigitalWorkspaceShell kind="admin" user={user} current={page.label} groups={adminGroups(params)} toolsLabel="管理入口"
    extraLinks={adminTools(params)}
    actions={key!=='feedback' && !isEfficiency && <div className="station-controls">
      {key!=='dictionary' && <select aria-label="时间范围" value={range} onChange={e=>change('window',e.target.value)}>{Object.entries(windows).map(([id,text])=><option key={id} value={id}>{text}</option>)}</select>}
      {key!=='dictionary' && dateFields}{needsBrands && brandFilter}
      {(isOperations||key==='overview') && applicationFilter.value &&
        <button className="dw-button" onClick={()=>applicationFilter.onChange('')}>清除应用筛选（{applicationFilter.value}）</button>}
    </div>}>
    {key!=='feedback' && <DeskPageHeading title={page.title} eyebrow={page.eyebrow}
      subtitle={key==='overview'?'查看平台健康与派发情况，按品牌和时段核对。':page.subtitle}
      meta={key==='dictionary'?undefined:key==='overview'?'统计窗口：'+windowText:windowText}/>}
    {isEfficiency && <div className="station-controls efficiency-filters" role="group" aria-label="效率分析筛选">
      {brandFilter}
      <select aria-label="业务域" value={moduleId} onChange={e=>change('module_id',e.target.value)}><option value="">全部业务域</option>
        {Object.entries(efficiencyModules).map(([id,text])=><option key={id} value={id}>{text}</option>)}</select>
      <select aria-label="时间范围" value={range} onChange={e=>change('window',e.target.value)}>
        {Object.entries(efficiencyRanges).map(([id,text])=><option key={id} value={id}>{text}</option>)}</select>
      {dateFields}
      <button className="dw-button" onClick={resetEfficiency}>重置筛选</button>
    </div>}

    {needsBrands && !isOperations && directory && <p role="status">{directory}</p>}
    {needsBrands && !isOperations && missingBrand && <p role="alert">{brandUnavailable}</p>}
    {key==='system' && <SystemMonitoring key={JSON.stringify([user.employee_id,range,start,end])} range={range} start={start} end={end}/>}
    {key==='feedback' && <EmployeeFeedback key={user.employee_id} admin/>}
    {key==='dictionary' && <PlatformDictionary key={user.employee_id}/>}
    {key==='efficiency' && !directory && (!selected||context) &&
      <EfficiencyTiming key={JSON.stringify([user.employee_id,selected,moduleId,range,start,end])}
        brand={selected} moduleId={moduleId} range={range} start={start} end={end}/>}
    {key==='overview' && <DashboardOverview key={JSON.stringify([user.employee_id,selected,range,start,end])}
      ready={!directory && (!selected||Boolean(context))} brand={selected} brands={selected?(context?[context]:[]):brands}
      range={range} start={start} end={end} systemsLink={scoped(path('system'),false)} applicationFilter={applicationFilter}
      businessLink={scoped(path('business'))} brandsLink={scoped(path('brands'))}/>}
    {key==='brands' && (ready ? <DispatchSummary key={summaryKey} brand={selected} brands={shown}
      range={range} start={start} end={end} applicationFilter={applicationFilter} restrictToBrands showDetails={false} overview={brandOperations}/>
      : brandOperations(unavailableSummary))}
    {key==='business' && (ready ? <DispatchSummary key={summaryKey} brand={selected} brands={brands}
      range={range} start={start} end={end} applicationFilter={applicationFilter} showDetails={false} overview={businessOperations}/>
      : businessOperations(unavailableSummary))}
  </DigitalWorkspaceShell>;
}
