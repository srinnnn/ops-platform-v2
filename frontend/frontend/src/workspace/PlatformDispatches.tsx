import React,{useEffect,useState} from 'react';
import {ApiError,coreRequest} from '../api/core';
import {dispatchLabel,type DispatchPage} from '../api/platformTasks';
import {brandName,type Application,type Brand} from './catalog';

export default function PlatformDispatches({brand,brands,apps,ready=true}:{brand:string;brands:Brand[];apps:Application[];ready?:boolean}) {
  const [application,setApplication]=useState('');
  const [cursors,setCursors]=useState<string[]>([]);
  const [retry,setRetry]=useState(0);
  const [page,setPage]=useState<DispatchPage|null>(null);
  const [error,setError]=useState('');
  const cursor=cursors.at(-1) || '';
  const grants=JSON.stringify(apps.map(a=>[a.application_id,a.revision,a.actions]).sort());
  useEffect(()=>{
    const c=new AbortController();
    const q=new URLSearchParams();
    if(brand) q.set('brand_id',brand);
    if(application) q.set('application_id',application);
    if(cursor) q.set('cursor',cursor);
    setPage(null);setError('');
    if(!ready || document.hidden)return;
    coreRequest<DispatchPage>('/me/platform-tasks?'+q,{signal:c.signal}).then(result=>{
      if(result.source!=='core_executions'||!Array.isArray(result.items)) throw new Error();
      if(!c.signal.aborted) setPage(result);
    }).catch(e=>{
      if(!c.signal.aborted) setError(e instanceof ApiError && [401,403].includes(e.status)?'当前账号无权查看此范围的派发记录。':'派发记录暂时无法读取。');
    });
    return ()=>c.abort();
  },[brand,application,cursor,retry,grants,ready]);
  function reset(){setPage(null);setCursors([]);setRetry(n=>n+1);}
  return <section className="dw-surface station-panel" aria-label="我的平台派发记录">
    <h2>我的平台派发记录</h2>
    <p>每次派发对应一个执行编号。同一任务重新派发会留下新的记录。</p>
    {brand && <label>应用 <select value={application} onChange={e=>{setApplication(e.target.value);reset();}}>
      <option value="">全部应用</option>{apps.filter(a=>a.actions.includes('view')).map(a=><option key={a.application_id} value={a.application_id}>{a.name}</option>)}</select></label>}
    <button className="dw-button" onClick={reset}>刷新派发记录</button>
    {!ready?<p role="status">正在核对品牌授权…</p>:error?<p role="alert">{error}</p>:!page?<p role="status">正在读取派发记录…</p>:page.items.length===0?<p>当前可见范围没有平台派发记录。</p>:
      <ul className="dw-task-list">{page.items.map(row=>{
        const owner=brands.find(b=>b.brand_id===row.brand_id);
        return <li key={row.execution_id}><details><summary>{row.task_id || row.execution_id} · {dispatchLabel(row.state)}</summary>
          <dl><dt>执行编号</dt><dd>{row.execution_id}</dd><dt>品牌</dt><dd>{owner?brandName(owner):row.brand_id}</dd>
          <dt>应用</dt><dd>{apps.find(a=>a.application_id===row.application_id)?.name||row.application_id}</dd>
          <dt>创建时间（北京时间）</dt><dd>{new Date(row.created_at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})}</dd></dl></details></li>;
      })}</ul>}
    {cursors.length>0 && <button className="dw-button" onClick={()=>{setPage(null);setCursors(list=>list.slice(0,-1));}}>上一页</button>}
    {ready && page?.next_cursor && <button className="dw-button" onClick={()=>{setCursors([...cursors,page.next_cursor!]);setPage(null);}}>下一页</button>}
  </section>;
}
