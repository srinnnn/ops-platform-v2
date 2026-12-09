import React, {useEffect, useState} from 'react';
import {ApiError, coreRequest} from '../api/core';
import './platform-dictionary.css';

type Field = {key:string;name:string;definition:string;data_type:string|null;unit:string|null;source_url:string};
type Dataset = {id:string;name:string;description:string;grain:string|null;source_url:string;fields:Field[]};
type Catalog = {platform_id:string;platform_name:string;catalog_version:string;catalog_sha256:string;versions:string[];status:string;sources:{title:string;url:string}[];datasets:Dataset[]};

export default function PlatformDictionary(){
  const [catalog,setCatalog]=useState<Catalog|null>(null);
  const [error,setError]=useState(''),[attempt,setAttempt]=useState(0);
  const [version,setVersion]=useState('');
  const [versions,setVersions]=useState<string[]>([]);
  const [dataset,setDataset]=useState(''),[query,setQuery]=useState('');
  useEffect(()=>{
    const controller=new AbortController();setCatalog(null);setError('');
    coreRequest<Catalog>('/admin/platform-dictionary?'+new URLSearchParams({platform:'tencent-youshu',...(version?{version}:{})}),{signal:controller.signal})
      .then(value=>{if(!controller.signal.aborted){setCatalog(value);setVersions(value.versions); }})
      .catch(reason=>{if(!controller.signal.aborted)setError(reason instanceof ApiError && reason.status===403?'没有查看平台数据字典的权限。':'平台数据字典暂不可用，请重新读取。');});
    return ()=>controller.abort();
  },[attempt,version]);
  const q=query.trim().toLowerCase();
  const rows=(catalog?.datasets??[]).filter(item=>!dataset||item.id===dataset);
  const matches=(field:Field)=>[field.key,field.name,field.definition].some(value=>value.toLowerCase().includes(q));
  return <section className="dw-surface platform-dictionary" aria-label="平台数据字典">
    <div className="station-controls">
      <label>平台<select aria-label="平台" value="tencent-youshu" onChange={()=>{}}><option value="tencent-youshu">腾讯有数</option></select></label>
      <label>版本<select aria-label="版本" value={version||catalog?.catalog_version||''} disabled={!versions.length} onChange={event=>{setVersion(event.target.value);setDataset('');setQuery('');}}>{!versions.length&&<option value="">正在读取</option>}{versions.map(item=><option key={item} value={item}>{item}</option>)}</select></label>
      <label>数据集<select aria-label="数据集" value={dataset} onChange={event=>{setDataset(event.target.value);setQuery('');}}><option value="">全部数据集</option>{catalog?.datasets.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <label>搜索字段<input type="search" placeholder="字段名称、标识或定义" value={query} onChange={event=>setQuery(event.target.value)}/></label>
    </div>
    {!catalog&&!error&&<p role="status">正在读取平台数据字典…</p>}
    {error&&<div role="alert"><p>{error}</p><button className="dw-button" onClick={()=>setAttempt(value=>value+1)}>重新读取</button></div>}
    {catalog&&<>
      <p>版本 {catalog.catalog_version}</p>
      <details><summary>版本与资料依据</summary><p style={{overflowWrap:'anywhere'}}>内容校验值：{catalog.catalog_sha256}</p>{catalog.sources.map(source=><p key={source.url}><a href={source.url} target="_blank" rel="noreferrer">{source.title}</a></p>)}</details>
      {catalog.status==='awaiting_source'&&<p role="status">正式数据集字段资料尚待核实，当前没有可发布的字段。</p>}
      {rows.map(item=><section key={item.id}><h2>{item.name}</h2><p>{item.description}</p><p>数据粒度：{item.grain||'待核实'}</p><a href={item.source_url} target="_blank" rel="noreferrer">数据集来源依据</a>
        {item.fields.filter(matches).map(field=><details key={JSON.stringify([item.id,field.key,q])}><summary>{field.name}{field.key!==field.name?' · '+field.key:''}</summary><dl>
          <dt>字段定义</dt><dd>{field.definition}</dd><dt>数据类型</dt><dd>{field.data_type||'待核实'}</dd><dt>单位</dt><dd>{field.unit||'待核实'}</dd><dt>来源依据</dt><dd><a href={field.source_url} target="_blank" rel="noreferrer">查看正式资料</a></dd>
        </dl></details>)}
      </section>)}
      {catalog.status!=='awaiting_source'&&!rows.some(item=>item.fields.some(matches))&&<p role="status">没有匹配的字段。</p>}
    </>}
  </section>;
}
