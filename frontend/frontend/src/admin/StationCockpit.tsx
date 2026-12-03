import React, { useEffect, useState } from 'react';
import { Link, Navigate, useParams, useSearchParams } from 'react-router-dom';
import { coreAll, type CoreEmployee } from '../api/core';
import { useAuth } from '../auth/AuthProvider.jsx';
import DigitalWorkspaceShell, { DeskPageHeading } from '../layout/DigitalWorkspaceShell';
import { brandName, type Brand } from '../workspace/catalog';
import EmployeeFeedback from '../workspace/EmployeeFeedback';
import FieldDictionary from '../workspace/FieldDictionary';
import EfficiencyTiming from './EfficiencyTiming';
import DispatchSummary from './DispatchSummary';
import TaskSummary from './TaskSummary';
import { AdminAreaWorkspace } from './AdminDetailWorkspace';
import { cockpitPages } from './cockpitPages';
import { adminGroups, adminTools, cockpitPath as path } from './adminNavigation';
import './station-cockpit.css';

type Page = keyof typeof cockpitPages;
const root = '/admin/cockpit';
const windows: Record<string,string> = {today:'今天','7d':'近 7 天','30d':'近 30 天',custom:'自定义'};
const shanghaiDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' });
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
  const [directory,setDirectory]=useState('正在核对管理范围…');
  const [query,setQuery]=useState('');
  const [module,setModule]=useState('全部');
  const [status,setStatus]=useState('全部');
  useEffect(()=>{
    let controller:AbortController;
    function clear(){controller?.abort();setBrands([]);setDirectory('正在核对管理范围…');}
    async function load(){
      clear();
      if(document.hidden)return;
      controller=new AbortController();
      const signal=controller.signal;
      try {
        const records=await coreAll<Brand>('/admin/brands',signal);
        if(!signal.aborted){setBrands(records);setDirectory('');}
      } catch {
        if(!signal.aborted){setDirectory('管理范围暂不可用。');void refresh();}
      }
    }
    void load();
    const timer=window.setInterval(load,60_000);
    document.addEventListener('visibilitychange',load);
    window.addEventListener('pageshow',load);
    window.addEventListener('pagehide',clear);
    return ()=>{controller?.abort();clearInterval(timer);document.removeEventListener('visibilitychange',load);window.removeEventListener('pageshow',load);window.removeEventListener('pagehide',clear);};
  },[refresh,user.employee_id]);
  useEffect(()=>{setQuery('');setModule('全部');setStatus('全部');},[section]);
  const key=section as Page;
  const page=cockpitPages[key];
  const selected=params.get('brand_id') || '';
  const range=params.get('window') || '7d';
  const start=params.get('from') || '',end=params.get('to') || '';
  const invalid=Boolean(start && end && start>end);
  const windowText=range==='custom' && start && end && !invalid ? start+' 至 '+end : windows[range] || windows['7d'];
  function change(name:string,value:string){
    const next=new URLSearchParams(params);
    if(value)next.set(name,value);else next.delete(name);
    if(name==='window' && value!=='custom'){next.delete('from');next.delete('to');}
    setParams(next);
  }
  const scoped=(p:string)=>p+(params.size?'?'+params:'');
  const shown=brands.filter(b=>(!selected||b.brand_id===selected)&&(status==='全部'||b.status===status)&&brandName(b).toLowerCase().includes(query.toLowerCase().trim()));
  const context=brands.find(b=>b.brand_id===selected);
  const today = shanghaiDay.format(new Date());
  const includesToday = range !== 'custom' || (start && end && start <= today && today <= end);
  const taskSnapshot = Boolean(includesToday) && !directory && (!selected || context) &&
    <TaskSummary compact brand={selected} moduleId={key === 'business' && module !== '全部' ? module : ''}/>;

  function brandTable(rows:Brand[]) {
    return <section className="dw-surface station-table" aria-label="品牌清单">
      <table><thead><tr><th>品牌</th><th>状态</th><th>工作站</th></tr></thead><tbody>
        {rows.map(brand => <tr key={brand.brand_id}><td>{brandName(brand)}</td>
          <td>{brand.status === 'ACTIVE' ? '有效' : '停用'}</td>
          <td><Link to={'/workspace?brand_id='+encodeURIComponent(brand.brand_id)}>进入工作站</Link></td></tr>)}
        {!rows.length && <tr><td colSpan={3}>{directory || '没有符合条件的品牌。'}</td></tr>}
      </tbody></table>
    </section>;
  }
  return <DigitalWorkspaceShell kind="admin" user={user} current={page.label} groups={adminGroups(params)} toolsLabel="管理入口"
    extraLinks={adminTools()}
    actions={key!=='feedback' && <div className="station-controls">
      {key!=='dictionary' && <select aria-label="时间范围" value={range} onChange={e=>change('window',e.target.value)}>{Object.entries(windows).map(([id,text])=><option key={id} value={id}>{text}</option>)}</select>}
      <select aria-label="品牌范围" value={selected} onChange={e=>change('brand_id',e.target.value)}><option value="">全部品牌</option>
        {selected && !context && <option value={selected}>当前范围不可用</option>}{brands.map(b=><option key={b.brand_id} value={b.brand_id}>{brandName(b)}</option>)}</select></div>}>
    <DeskPageHeading title={page.title} eyebrow={page.eyebrow} subtitle={page.subtitle} meta={key==='dictionary'||key==='feedback'?undefined:windowText}/>
    {key!=='feedback' && key!=='dictionary' && range==='custom' && <div className="station-controls"><label>开始日期 <input type="date" value={start} onChange={e=>change('from',e.target.value)}/></label><label>结束日期 <input type="date" value={end} onChange={e=>change('to',e.target.value)}/></label>{invalid&&<span role="alert">结束日期不能早于开始日期。</span>}</div>}
    {key!=='feedback' && directory && <p role="status">{directory}</p>}
    {key!=='feedback' && selected && !context && !directory && <p role="alert">该品牌不存在或已不在当前管理范围内。</p>}
    {key==='feedback' && <EmployeeFeedback key={user.employee_id} admin/>}
    {key==='dictionary' && !directory && (!selected||context) && <FieldDictionary key={user.employee_id+selected} brands={shown} user={user}/>}
    {key==='efficiency' && !directory && (!selected||context) && <EfficiencyTiming brand={selected} range={range} start={start} end={end}/>}
    {key==='overview' && !directory && (!selected||context) && <DispatchSummary key={JSON.stringify([user.employee_id,selected,range,start,end])} brand={selected} brands={brands} range={range} start={start} end={end}/>}
    {key==='overview' && <>
      {taskSnapshot}
      <div className="dw-section-head"><h2>品牌清单</h2><Link to={scoped(path('brands'))}>全部品牌</Link></div>
      {brandTable(shown.slice(0,5))}
    </>}
    {key==='brands' && <>
      {taskSnapshot}
      <div className="station-controls">
        <input aria-label="搜索品牌" placeholder="搜索品牌名称" value={query} onChange={e=>setQuery(e.target.value)}/>
        <select aria-label="品牌状态" value={status} onChange={e=>setStatus(e.target.value)}>
          <option>全部</option><option value="ACTIVE">有效</option><option value="DISABLED">停用</option>
        </select>
      </div>
      {brandTable(shown)}
    </>}
    {key==='business' && <>
      <div className="dw-task-tabs">{['全部','P1','P2','P3','P4'].map(m=><button key={m}
        aria-pressed={module===m} onClick={()=>setModule(m)}>{m}</button>)}</div>
      {taskSnapshot || (!includesToday && <p role="status">任务快照仅提供当天数据。</p>)}
    </>}
  </DigitalWorkspaceShell>;
}
