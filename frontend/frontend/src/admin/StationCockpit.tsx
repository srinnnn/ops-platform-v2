import React, { useEffect, useState, type ReactNode } from 'react';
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
import { cockpitPages } from './cockpitPages';
import './station-cockpit.css';

type Page = keyof typeof cockpitPages;
const order: Page[] = ['overview','efficiency','brands','dictionary','business','system','security','employees','feedback'];
const icons = {feedback:'help',dictionary:'data',overview:'brands',efficiency:'clock',brands:'package',business:'activity',system:'monitor',security:'shield',employees:'people'};
const root = '/admin/cockpit';
const path = (key: Page) => key === 'overview' ? root : root + '/' + key;
const windows: Record<string,string> = {today:'今天','7d':'近 7 天','30d':'近 30 天',custom:'自定义'};
const shanghaiDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' });
const health = ['服务在线','API 请求量','5xx 错误率','API P95 延迟','数据库连接','事件采集延迟'];

function Panel({heading,metrics,children}: {heading:string;metrics?:string[];children?:ReactNode}) {
  return <section className="dw-surface station-panel"><h2>{heading}</h2>
    {metrics && <dl>{metrics.map(label=><div key={label}><dt>{label}</dt><dd aria-label="尚无数据">—</dd></div>)}</dl>}
    {children}</section>;
}

export default function StationCockpit({user}: {user:CoreEmployee}) {
  const {section='overview'}=useParams();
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
  if(!Object.hasOwn(cockpitPages,section))return <Navigate to={root} replace/>;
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
  const links=order.map(id=>({path:scoped(path(id)),label:cockpitPages[id].label,icon:icons[id]}));
  const shown=brands.filter(b=>(!selected||b.brand_id===selected)&&(status==='全部'||b.status===status)&&brandName(b).toLowerCase().includes(query.toLowerCase().trim()));
  const context=brands.find(b=>b.brand_id===selected);
  function pendingFilters(fields: string[]) {
    return <fieldset className="station-controls station-pending-filters" disabled aria-label="明细筛选待接入">
      {fields.map((name,i)=>i===0 && name.startsWith('搜索') ? <input key={name} aria-label={name} placeholder={name}/> :
        <select key={name} aria-label={name}><option>{name}</option></select>)}
      <button className="dw-button">重置筛选</button>
    </fieldset>;
  }
  const today = shanghaiDay.format(new Date());
  const includesToday = range !== 'custom' || (start && end && start <= today && today <= end);
  const taskSnapshot = Boolean(includesToday) && !directory && (!selected || context) &&
    <TaskSummary compact brand={selected} moduleId={key === 'business' && module !== '全部' ? module : ''}/>;
  const noSource=<p className="station-pending">统计来源待接入</p>;
  function table(title:string,columns:readonly string[],rows?:Brand[]) {
    return <section><div className="dw-section-head"><h2>{title}</h2></div><div className="dw-surface station-table"><table><thead><tr>{columns.map((v,i)=><th key={i}>{v}</th>)}</tr></thead><tbody>
      {rows?.map(brand=><tr key={brand.brand_id}>{columns.map((c,i)=><td key={i}>{i===0?brandName(brand):i===1?(brand.status==='ACTIVE'?'有效':'停用'):(c==='详情'||c==='')?<Link to={'/brands/'+encodeURIComponent(brand.brand_id)}>品牌空间</Link>:'—'}</td>)}</tr>)}
      {!rows?.length && <tr><td colSpan={columns.length}>{rows?(directory||'没有符合条件的品牌。'):'明细来源待接入'}</td></tr>}
    </tbody></table></div></section>;
  }
  return <DigitalWorkspaceShell kind="admin" user={user} current={page.label} groups={[{label:'全平台管理',links}]} toolsLabel="管理入口"
    extraLinks={[{path:'/workspace',label:'员工数字工作站'},{path:'/admin/audit',label:'操作审计'},{path:'/admin/employees',label:'员工与授权'},{path:'/admin/brands',label:'品牌管理'}]}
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
      <div className="station-pair"><Panel heading="平台健康" metrics={health}><Link to={scoped(path('system'))}>查看系统监控 →</Link></Panel>
      <Panel heading="业务经营" metrics={['业务任务总量','已完成','待执行','明确失败','UNKNOWN','活跃员工']}>{taskSnapshot}<Link to={scoped(path('business'))}>查看业务运行 →</Link></Panel></div>
      <div className="station-split"><Panel heading="业务运行趋势">{noSource}</Panel><Panel heading="需要管理员关注">{noSource}</Panel></div>
      {table('品牌运行概览',page.columns,shown.slice(0,5))}<Link className="dw-text-link" to={scoped(path('brands'))}>进入品牌运营分析 →</Link></>}
    {key==='brands' && <><div className="station-split"><Panel heading="品牌任务量对比">{taskSnapshot}</Panel><Panel heading="品牌数据说明">
      <p>当前可见品牌 {directory ? '—' : brands.length}</p><p>品牌任务与活跃员工按已接入的业务事件统计。</p></Panel></div><div className="station-controls"><input aria-label="搜索品牌" placeholder="搜索品牌名称" value={query} onChange={e=>setQuery(e.target.value)}/>
      <select aria-label="品牌状态" value={status} onChange={e=>setStatus(e.target.value)}>{['全部','ACTIVE','DISABLED'].map(s=><option key={s}>{s}</option>)}</select></div>
      {table('品牌运营对比',page.columns,shown)}</>}
    {key==='business' && <><div className="dw-task-tabs">{['全部','P1','P2','P3','P4'].map(m=><button key={m} aria-pressed={module===m} onClick={()=>setModule(m)}>{m}</button>)}</div>
      <div className="station-pair"><Panel heading={module==='全部'?'全业务任务状态':module+' 任务状态'} metrics={['任务总量','已完成','待执行','失败','UNKNOWN','完成率']}>{taskSnapshot}</Panel><Panel heading="业务状态边界"><p>任务执行、业务结果和证据归档分别核实。</p></Panel></div>
      <div className="station-split"><Panel heading="业务趋势">{noSource}</Panel><Panel heading="异常明细">{noSource}</Panel></div>{table('P1–P4 业务域对比',page.columns)}</>}
    {key==='system' && <><div className="station-pair"><Panel heading="API 运行指标" metrics={['请求总量','2xx 比例','4xx 比例','5xx 比例','P50 延迟','P95 / P99']}/>
      <Panel heading="数据库运行指标" metrics={['当前连接','活跃连接','等待连接','查询失败','查询 P95','最近成功探测']}/></div><Panel heading="服务与基础设施状态">{noSource}</Panel>{table('运行异常',page.columns)}</>}
    {key==='security' && <><div className="station-pair"><Panel heading="管理审计" metrics={['管理操作事件','权限变更','访问拒绝','UNKNOWN 操作']}/><Panel heading="审计覆盖说明"><Link to="/admin/audit">进入现有操作审计</Link></Panel></div>{pendingFilters(['搜索审计事件','全部类型','全部结果'])}{table('审计事件',page.columns)}<Panel heading="审计与安全异常">{noSource}</Panel></>}
    {key==='employees' && <><div className="station-pair"><Panel heading="员工账号概况" metrics={['员工账号','有效账号','已授权员工','待处理授权']}/>
      <Panel heading="权限管理原则"><Link to="/admin/employees">进入员工与授权管理</Link></Panel></div>{pendingFilters(['搜索姓名或员工账号','全部账号状态','全部角色'])}{table('员工账号目录',page.columns)}<Panel heading="授权管理说明"><Link to="/admin/grants">查看员工授权</Link></Panel></>}
    {key==='efficiency' && <>{pendingFilters(['当前品牌范围','全部业务域','统计时间窗口'])}<div className="dw-section-head"><h2>提效总览</h2></div><div className="station-pair"><Panel heading="累计节省人工工时" metrics={['累计节省人工时间','纳入统计的任务','人工基准总耗时','自动化机器耗时','自动化后人工介入','人工投入降低']}/><Panel heading="单次任务耗时对比">{noSource}</Panel></div>
      <div className="station-split"><Panel heading="累计节省工时趋势">{noSource}</Panel><Panel heading="提效贡献">{noSource}</Panel></div>{table('业务操作耗时对比',page.columns)}</>}
  </DigitalWorkspaceShell>;
}
