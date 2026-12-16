import {useEffect,useRef,useState,type ReactNode} from 'react';
import ReviewRecovery from '../workspace/ReviewRecovery';
import {platformTasksChanged} from '../api/platformTasks';
import {ApiError} from '../api/core';
import type {OutcomeScope} from '../api/businessOutcomes';
import {reviewApplication,type ReviewCollection,type ReviewException} from '../api/reviewCollections';
import {ritualsApp,stages} from '../workspace/rituals/task';
import {useAuth} from '../auth/AuthProvider.jsx';
import {detail,isActivity,list,reviewScope,summary,tracksRecovery,type Range,type Task} from './ReviewCollectionsData';
import {emptyFilters,Facts,Metrics,states,TaskList} from './ReviewCollectionsFacts';
import './ReviewCollections.css';

type CheckExecution=(task:ReviewCollection)=>ReactNode;
type Filter=Pick<Range,'employee'|'state'|'exception'>;
const clear:Filter={employee:'',state:'',exception:''};
type Read<T>={data:T;error?:never}|{data?:never;error:string}|undefined;

export default function ReviewCollections({scope,checkExecution}:{scope?:OutcomeScope;checkExecution?:CheckExecution}){
  if(!scope?.brand)return <p>请先选择一个品牌查看复查任务。</p>;
  if(!scope.from||!scope.to||scope.from>scope.to)return <p>请选择完整的起止日期查看复查任务。</p>;
  const target=reviewScope(scope.brand,scope.application);
  if(!target)return <p>当前品牌和应用尚未接入复查监控。</p>;
  return <Authorized key={JSON.stringify([scope.brand,target.application,scope.from,scope.to])}
    scope={{...scope,...target}} checkExecution={checkExecution}/>;
}

function Authorized({scope,checkExecution}:{scope:OutcomeScope & {application:string;label:string};checkExecution?:CheckExecution}){
  const {status,user}=useAuth();
  if(status!=='authenticated'||user?.status!=='ACTIVE'||user.is_superadmin!==true){
    return <p role="alert">仅已启用的超级管理员可核对复查任务。</p>;
  }
  return <Monitor key={JSON.stringify([user.employee_id,user.revision])} range={{...scope,actor:user.employee_id,...clear}}
    title={scope.label} checkExecution={checkExecution}/>;
}

function Monitor({range,title,checkExecution}:{range:Range;title:string;checkExecution?:CheckExecution}){
  const [filter,setFilter]=useState<Filter>(clear);
  const [draft,setDraft]=useState<Filter>(clear);
  const [version,refresh]=useState(0);
  const [denied,deny]=useState('');
  function apply(next:Filter){
    setDraft(next);setFilter(next);refresh(n=>n+1);
  }
  if(denied)return <p role="alert">{denied}</p>;
  return <section className="review-monitor" aria-label="复查任务监控">
    <header className="business-operations-heading"><h3>{title}</h3>
      <button type="button" className="dw-button" onClick={()=>apply(filter)}>刷新复查任务</button>
    </header>
    <p className="business-operations-note">按北京时间的任务创建日统计{range.from&&range.to?' · '+range.from+' 至 '+range.to:''}</p>
    <form onSubmit={e=>{e.preventDefault();apply({...draft,employee:draft.employee.trim()});}}>
      <label>员工编号<input value={draft.employee} placeholder="全部员工" maxLength={128}
        pattern="[a-zA-Z0-9_\-]{1,128}" onChange={e=>setDraft({...draft,employee:e.target.value})}/></label>
      <label>任务状态<select value={draft.state} onChange={e=>setDraft({...draft,state:e.target.value})}>
        <option value="">全部状态</option>
        {Object.entries(range.application===ritualsApp?stages:states).map(([key,label])=><option key={key} value={key}>{label}</option>)}
        {range.application!==reviewApplication&&range.application!==ritualsApp&&<>
          <option value="WAITING_FOR_CAPTURE">等待采集</option><option value="EXPIRED">已过期</option>
        </>}
      </select></label>
      <label>异常类型<select value={draft.exception} onChange={e=>setDraft({...draft,exception:e.target.value as ReviewException|''})}>
        <option value="">全部任务</option><option value="true">仅异常任务</option>
        <option value="technical_failure">执行或采集异常</option><option value="business_difference">复查有差异</option>
      </select></label>
      <div className="review-buttons"><button type="submit" className="dw-button">筛选</button>
        <button type="button" className="dw-button" onClick={()=>apply(clear)}>重置</button></div>
    </form>
    {JSON.stringify(draft)!==JSON.stringify(filter)&&<p role="status">筛选条件有变化，请点击“筛选”更新结果。</p>}
    <Results key={version} scope={{...range,...filter}} deny={deny} checkExecution={checkExecution}
      employee={id=>apply({...filter,employee:id})}/>
  </section>;
}

// 列表、汇总和详情分别读取。权限失效则同时收起三个区域。
function useRead<T>(load:(signal:AbortSignal)=>Promise<T>,deny:(message:string)=>void,sync=0){
  const [version,retry]=useState(0);
  const [response,setResponse]=useState<{sync:number;version:number;result:Read<T>}>();
  const result=response?.sync===sync&&response.version===version?response.result:undefined;
  useEffect(()=>{
    const c=new AbortController();
    const setResult=(result:Read<T>)=>setResponse({sync,version,result});
    const timer=window.setTimeout(()=>{
      c.abort();setResult({error:'读取超时，请重新读取。'});
    },10000);
    load(c.signal).then(data=>{
      if(!c.signal.aborted)setResult({data});
    }).catch(error=>{
      if(c.signal.aborted)return;
      if(error instanceof ApiError && (error.status===401||error.status===403)){
        deny(error.status===401?'登录已过期，请重新登录。':'当前账号无权查看此范围，已收起任务和统计。');
        return;
      }
      const message=error instanceof ApiError && error.status===404?'记录已变化或不可见，请刷新复查任务。':
        error instanceof ApiError && error.code==='INVALID_RESPONSE'?'返回的数据与查询范围不符，请刷新复查任务。':'读取失败，请稍后重试。';
      setResult({error:message});
    }).finally(()=>window.clearTimeout(timer));
    return ()=>{c.abort();window.clearTimeout(timer);};
    // 查询范围、页码和任务由上层 key 隔离，翻页不会再次读取全量汇总。
  },[version,sync]);
  return [result,()=>retry(n=>n+1)] as const;
}

type Props={scope:Range;deny:(m:string)=>void;checkExecution?:CheckExecution;employee:(id:string)=>void};
function Results(props:Props){
  const [sync,resync]=useState(0);
  useEffect(()=>{
    if(!tracksRecovery(props.scope.application))return;
    const changed=()=>resync(n=>n+1);
    window.addEventListener(platformTasksChanged,changed);
    return ()=>window.removeEventListener(platformTasksChanged,changed);
  },[props.scope.application]);
  const [stats,retry]=useRead(signal=>summary(props.scope,signal),props.deny,sync);
  const [cursor,changePage]=useState('');
  return <>
    {!stats?<p role="status">正在读取复查统计…</p>:!stats.data||stats.data.source_state==='UNAVAILABLE'?
      <p role="alert">复查统计暂不可用。{stats.error} <button type="button" className="dw-button" onClick={retry}>重读统计</button></p>:
      stats.data.source_state==='NOT_CONNECTED'?<p>复查统计尚未接入。</p>:<Metrics data={stats.data}/>}
    <Page {...props} key={cursor} cursor={cursor} changePage={changePage} sync={sync}/>
  </>;
}

function Page({scope,deny,cursor,changePage,employee,checkExecution,sync}:Props & {cursor:string;changePage:(c:string)=>void;sync:number}){
  const [page]=useRead(signal=>list(scope,cursor,signal),deny,sync);
  const [selected,select]=useState<Task>();
  const [filters,setFilters]=useState(emptyFilters);
  function filter(next:typeof emptyFilters){select(undefined);setFilters(next);}
  const data=page?.data;
  const current=data?.items.find(item=>item.task_id===selected?.task_id);
  const selection=current && selected && (current.execution_id!==selected.execution_id ||
    current.shop_id!==selected.shop_id || current.employee_id!==selected.employee_id) ? undefined : current??selected;
  return <>
    {!page?<p role="status">正在读取复查任务…</p>:!data||data.source_state==='UNAVAILABLE'?<p role="alert">复查监控暂不可用，请刷新重试。{page.error}</p>:
      data.source_state==='NOT_CONNECTED'?<p>当前范围的复查监控尚未接入。</p>:<>
        {data.source_state==='PARTIAL'&&<p role="status">部分任务缺少创建日期，列表仅含日期可核实的记录。</p>}
        {data.items.length?<TaskList filters={filters} filter={filter} items={data.items} select={select} employee={employee} selected={selected}/>:
          <p>{data.source_state==='PARTIAL'?'当前没有可核实创建日期的匹配任务。':'当前范围没有复查任务。'}</p>}
      </>}
    <div className="review-buttons">
      {cursor&&<button type="button" className="dw-button" onClick={()=>changePage('')}>返回首页</button>}
      {data?.next_cursor&&<button type="button" className="dw-button" onClick={()=>changePage(data.next_cursor!)}>下一页</button>}
    </div>
    {selection&&<Details key={selection.task_id} row={selection} scope={scope} deny={deny} checkExecution={checkExecution}/>}
  </>;
}

function Details({row,scope,deny,checkExecution}:Pick<Props,'scope'|'deny'|'checkExecution'>&{row:Task}){
  const ref=useRef<HTMLElement>(null);
  const [result,retry]=useRead(signal=>detail(scope,row,signal),deny);
  useEffect(()=>{ref.current?.focus();},[]);
  const task=result?.data;
  const completed=task&&['COMPLETED','EXECUTION_COMPLETED'].includes(task.state);
  return <section ref={ref} tabIndex={-1} aria-label="复查任务详情">
    {!result?<p role="status">正在核对任务详情…</p>:!task?<p role="alert">任务详情暂不可用。{result.error}
      <button type="button" className="dw-button" onClick={retry}>重读详情</button></p>:<>
      <Facts row={task}/>
      {tracksRecovery(task.application_id)&&(!isActivity(task)||completed)&&
        <ReviewRecovery task={{...task,state:completed?task.state:row.recovery?.state??task.state}}
          storeHeld={row.recovery?.store_held}/>}
      {isActivity(task)&&task.execution_id&&checkExecution?.(task)}
    </>}
  </section>;
}
