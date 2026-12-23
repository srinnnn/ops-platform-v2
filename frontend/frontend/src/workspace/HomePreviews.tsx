import {scopedTasks} from './dispatchScope';
import {taskTitle} from '../api/platformTasks';
import React,{useState} from 'react';
import {Link} from 'react-router-dom';
import {coreList,coreRequest} from '../api/core';
import {dispatchLabel,type DispatchPage,type DispatchRow} from '../api/platformTasks';
import {brandName,type Application,type Brand} from './catalog';
import {taskCreationPath,workbenches} from './TaskLaunch';
import {isPlainTemplate,workflowTemplateEndpoint,type WorkflowTemplate} from './workflowTemplate';
import './home-previews.css';

type Preview<T>={items:T[]}|{error:true};
type Previews={templates?:Preview<WorkflowTemplate>;plans?:Preview<DispatchRow>;attention?:Preview<DispatchRow>};
function List<T>({source,empty,render}:{source?:Preview<T>;empty:string;render:(row:T)=>React.ReactNode}){
  if(!source)return <p role="status">正在读取…</p>;
  if('error' in source)return <p role="alert">暂时无法读取。</p>;
  return source.items.length?<>{source.items.map(render)}</>:<p>{empty}</p>;
}
export default function HomePreviews({brand,brands,apps}:{brand:string;brands:Brand[];apps:Application[]}){
  const [data,setData]=useState<Previews>({});
  React.useLayoutEffect(()=>{
    setData({});
    const controller=new AbortController();
    const q=new URLSearchParams();
    if(brand)q.set('brand_id',brand);
    function load<T>(key:keyof Previews,read:Promise<T[]>){
      read.then(items=>{
        if(!controller.signal.aborted)setData(prev=>({...prev,[key]:{items:items.slice(0,3)}}));
      }).catch(()=>{
        if(!controller.signal.aborted)setData(prev=>({...prev,[key]:{error:true}}));
      });
    }
    async function dispatches(status:string){
      const params=new URLSearchParams(q);
      params.set('status',status);
      params.set('view','tasks');
      const page=await coreRequest<DispatchPage>('/me/platform-tasks?'+params,{signal:controller.signal});
      return scopedTasks(page,brand,brands,apps);
    }
    load('templates',coreList<WorkflowTemplate>(workflowTemplateEndpoint+(q.size?'?'+q:''),controller.signal)
      .then(page=>page.items.filter(item=>!item.archived)));
    load('plans',dispatches('scheduled'));
    load('attention',Promise.all([dispatches('waiting'),dispatches('unknown')])
      .then(groups=>groups.flat().sort((a,b)=>Date.parse(b.created_at)-Date.parse(a.created_at))));
    return ()=>controller.abort();
  },[brand,brands,apps]);
  const suffix=brand?'?'+new URLSearchParams({brand_id:brand}):'';
  function ownerName(id:string){
    const owner=brands.find(b=>b.brand_id===id);
    return owner?brandName(owner):id;
  }
  function taskMeta(row:DispatchRow){
    return ownerName(row.brand_id)+' · '+(apps.find(app=>app.application_id===row.application_id)?.name || row.application_id);
  }
  return <div className="dw-home-previews">
    <section aria-label="常用工作流"><header><h2>常用工作流</h2><Link to={'/workspace/templates'+suffix}>查看全部 →</Link></header>
      <List source={data.templates} empty="当前范围没有工作流模板。" render={t=>{
        if ((brand && t.brand_id!==brand) || !brands.some(b=>b.brand_id===t.brand_id && b.status==='ACTIVE')) return null;
        const canUse=isPlainTemplate(t) && t.can_use===true && workbenches.some(b=>b.module===t.module_id) &&
          (!brand || apps.some(a=>a.active && a.application_id===t.application_id && a.module_id===t.module_id &&
            a.actions.includes('view') && a.actions.includes('execute')));
        return <div className="workflow-row" key={t.template_id}><span className="workflow-icon">{t.module_id}</span>
          <div><strong className="workflow-name">{t.name}</strong><small className="workflow-meta">{ownerName(t.brand_id)} · {t.module_id} · {t.description}</small></div>
          <span className={t.scope==='company'?'scope public':'scope'}>{t.scope==='company'?'公司公共模板':'个人模板'}</span>
          {canUse && <Link className="dw-button" to={taskCreationPath(t.brand_id,t.module_id,t.application_id,t.template_id)}
            state={{returnSection:'home',returnBrandId:brand}}>使用模板</Link>}</div>;
      }}/>
    </section>
    <div className="lower-grid">
      <section aria-label="执行计划"><header><h2>执行计划</h2><Link to={'/workspace/execution-plans'+suffix}>查看日程 →</Link></header>
        <List source={data.plans} empty="当前范围没有待执行计划。" render={r=><div className="plan-row" key={r.execution_id}>
          <span className="plan-time">{r.scheduled_for && Number.isFinite(Date.parse(r.scheduled_for))?
            new Date(r.scheduled_for).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'}):'计划时间待核实'}</span>
          <div><strong className="plan-title">{taskTitle(r)}</strong><small className="plan-meta">{taskMeta(r)}</small></div>
          <span className="plan-state">{dispatchLabel(r.state)}</span></div>}/>
      </section>
      <aside className="side-note" aria-label="需要你处理"><h3>需要你处理</h3><p>系统已筛选出必须人工确认的事项。</p>
        <List source={data.attention} empty="当前范围没有待处理事项。" render={r=><div className="note-row" key={r.execution_id}>
          <strong>{taskTitle(r)}</strong><span>{taskMeta(r)} · {dispatchLabel(r.state)}</span></div>}/>
      </aside>
    </div>
  </div>;
}
