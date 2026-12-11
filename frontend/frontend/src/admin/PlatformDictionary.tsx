import React, {useEffect, useState} from 'react';
import {ApiError, coreRequest} from '../api/core';
import './platform-dictionary.css';

type Attributes = {definition:string|null;unit:string|null;grain:string|null;refresh_frequency:string|null};
type Source = {id:string;kind:string;evidence_file:string;evidence_sha256:string;origin:string|null;path:string|null;article_id:number|null;checked_at:string};
type Reference = {reference_id:string;relation:string};
type Definition = {id:string;label:string;source_id:string;document_path:string[];attributes:Attributes;conflict_group:string|null;warnings:string[];location:{html_line:number;global_paragraph_ordinal:number}};
type Field = {id:string;name:string;source_id:string;source_pointer:string;semantic_status:string;attributes:Attributes;references:Reference[]};
type UIField = Field & {role:string;group_label:string|null;position:number;parent_candidates:{widget_id:number;title:string}[]};
type ModelField = Field & {widget_id:number;model_field_id:number|null;widget_field_id:number|null;raw_field_type_code:number|null;raw_table_field_type_code:number|null;physical_column_name:string|null;physical_type:string|null;api_key:string|null};
type ReportNote = {id:string;widget_id:number;content:string;source_id:string;source_pointer:string;warnings:string[]};
type Dataset = {id:string;name:string;section:string;navigation_group:string;evidence_status:string;configuration_status:string;gaps:string[];ui_fields:UIField[];export_fields?:UIField[];report_notes?:ReportNote[];model_fields:ModelField[];unnamed_configuration_entries:ModelField[];widgets:{id:number;title:string;parent_id:number|null}[]};
type Convention = {id:string;name:string;source_id:string;source_pointer:string;order_basis:string;amount_basis:string;applicability:string};
type Catalog = {schema_version:number;catalog_version:string;catalog_sha256:string;versions:string[];sources:Source[];definitions:Definition[];datasets:Dataset[];conventions:Convention[];coverage:{candidates:number;ui_occurrences:number;named_configuration_occurrences:number;unnamed_configuration_occurrences:number;complete_configuration_reports:number;export_column_occurrences?:number}};

const roles:Record<string,string>={metric_card:'指标卡',metric_switch:'指标切换',table_header:'表格表头',filter:'筛选项',metric_switch_candidate:'待核指标切换项',metric_card_candidate:'待核指标卡',ui_label_role_unverified:'界面文字（用途待核）'};
const semantics:Record<string,string>={document_matched:'已匹配官方说明',configuration_label_explicit:'仅原名粒度已核实',related_reference:'仅有相关资料，定义待核实',unknown:'定义待核实'};
const sourceKinds:Record<string,string>={frozen_baseline:'资料版本清单',ui_observation:'后台页面记录',source_assessment:'来源核对记录',official_document:'官方参考资料',model_configuration:'后台模型配置',platform_notice:'后台口径公告',provided_export_schema:'用户提供的导出表结构'};

function AttributesView({value}:{value:Attributes}){
  return <dl><dt>字段定义</dt><dd>{value.definition??'待核实'}</dd><dt>单位</dt><dd>{value.unit??'待核实'}</dd><dt>统计粒度</dt><dd>{value.grain??'待核实'}</dd><dt>更新频率</dt><dd>{value.refresh_frequency??'待核实'}</dd></dl>;
}

export default function PlatformDictionary(){
  const [catalog,setCatalog]=useState<Catalog|null>(null);
  const [error,setError]=useState(''),[attempt,setAttempt]=useState(0);
  const [version,setVersion]=useState(''),[versions,setVersions]=useState<string[]>([]);
  const [section,setSection]=useState(''),[dataset,setDataset]=useState(''),[query,setQuery]=useState('');
  useEffect(()=>{
    const controller=new AbortController();setCatalog(null);setError('');
    coreRequest<Catalog>('/admin/platform-dictionary?'+new URLSearchParams({platform:'tencent-youshu',...(version?{version}:{})}),{signal:controller.signal})
      .then(value=>{if(!controller.signal.aborted){
        if(value.schema_version!==2)throw new Error('字典格式不匹配');
        setCatalog(value);setVersions(value.versions);
      }})
      .catch(reason=>{if(!controller.signal.aborted)setError(reason instanceof ApiError && (reason.status===403||reason.status===401)?'没有查看平台数据字典的权限。':'平台数据字典暂不可用，请重新读取。');});
    return ()=>controller.abort();
  },[attempt,version]);
  const q=query.trim().toLowerCase();
  const definitions=new Map(catalog?.definitions.map(item=>[item.id,item]));
  const sources=new Map(catalog?.sources.map(item=>[item.id,item]));
  const matches=(field:Field)=>[field.name,field.attributes.definition??'',...('model_field_id' in field?[String(field.model_field_id??'')]:[])].some(value=>value.toLowerCase().includes(q));
  const rows=(catalog?.datasets??[]).filter(item=>(!section||item.section===section)&&(!dataset||item.id===dataset));
  const sourceView=(id:string,pointer?:string)=>{
    const source=sources.get(id);
    if(!source)return <p>来源待核实</p>;
    // 配置接口只展示已存证据，不从页面再次调用腾讯后台。
    const href=source.kind==='official_document'&&source.origin&&source.path?source.origin+source.path+(source.article_id!==null?'?p='+source.article_id:''):null;
    return <div className="dictionary-source"><p>{sourceKinds[source.kind]??'来源记录'} · {source.checked_at}</p>{href&&<a href={href} target="_blank" rel="noreferrer">查看官方资料</a>}<p>证据文件：{source.evidence_file}{pointer?' · 位置：'+pointer:''}</p><details><summary>来源校验值</summary><p>{source.evidence_sha256}</p></details></div>;
  };
  const referencesView=(field:Field)=>field.references.map(ref=>{
    const definition=definitions.get(ref.reference_id);
    return definition&&<details key={ref.reference_id}><summary>{ref.relation==='matched'?'已匹配定义':'相关资料（未作为字段定义）'} · {definition.label}</summary><p>{definition.document_path.join(' / ')}</p>{definition.conflict_group&&<p>同名口径存在冲突，未自动采用。</p>}<AttributesView value={definition.attributes}/>{definition.warnings.map((warning,i)=><p key={i}>{warning}</p>)}<p>原文位置：第{definition.location.html_line}行，第{definition.location.global_paragraph_ordinal}段</p>{sourceView(definition.source_id)}</details>;
  });
  const fieldView=(field:Field,content:React.ReactNode)=><details key={JSON.stringify([field.id,q,dataset,section])}><summary>{field.name}</summary><p>{semantics[field.semantic_status]??'定义待核实'}</p>{content}<AttributesView value={field.attributes}/>{referencesView(field)}{sourceView(field.source_id,field.source_pointer)}</details>;
  const modelView=(field:ModelField,item:Dataset)=>fieldView(field,<dl><dt>所属组件</dt><dd>{item.widgets.find(w=>w.id===field.widget_id)?.title||'组件名称未提供'} · {field.widget_id}</dd><dt>模型字段编号</dt><dd>{field.model_field_id??'未提供'}</dd><dt>组件字段编号</dt><dd>{field.widget_field_id??'未提供'}</dd><dt>字段原始类型码</dt><dd>{field.raw_field_type_code??'未提供'}</dd><dt>表字段原始类型码</dt><dd>{field.raw_table_field_type_code??'未提供'}</dd><dt>物理列 / 类型</dt><dd>{field.physical_column_name??'待核实'} / {field.physical_type??'待核实'}</dd><dt>取数接口键</dt><dd>{field.api_key??'待核实'}</dd></dl>);
  const noteMatches=(note:ReportNote)=>note.content.toLowerCase().includes(q);
  const entryMatches=(item:Dataset)=>item.ui_fields.some(matches)||item.model_fields.some(matches)||item.export_fields?.some(matches)||item.report_notes?.some(noteMatches);
  const hasMatches=rows.some(entryMatches);
  const visibleRows=q?rows.filter(entryMatches):rows;
  return <section className="dw-surface platform-dictionary" aria-label="平台数据字典">
    <div className="station-controls">
      <label>平台<select aria-label="平台" value="tencent-youshu" onChange={()=>{}}><option value="tencent-youshu">腾讯有数</option></select></label>
      <label>版本<select aria-label="版本" value={version||catalog?.catalog_version||''} disabled={!versions.length} onChange={event=>{setVersion(event.target.value);setSection('');setDataset('');setQuery('');}}>{!versions.length&&<option value="">正在读取</option>}{versions.map(item=><option key={item} value={item}>{item}</option>)}</select></label>
      <label>栏目<select aria-label="栏目" value={section} onChange={event=>{setSection(event.target.value);setDataset('');setQuery('');}}><option value="">全部栏目</option>{Array.from(new Set(catalog?.datasets.map(item=>item.section))).map(item=><option key={item}>{item}</option>)}</select></label>
      <label>分析入口<select aria-label="分析入口" value={dataset} onChange={event=>{setDataset(event.target.value);setQuery('');}}><option value="">全部入口</option>{catalog?.datasets.filter(item=>!section||item.section===section).map(item=><option key={item.id} value={item.id}>{[item.section,item.navigation_group,item.name].filter(Boolean).join(' / ')}</option>)}</select></label>
      <label>搜索字段<input type="search" placeholder="字段名称、模型编号或定义" value={query} onChange={event=>setQuery(event.target.value)}/></label>
    </div>
    {!catalog&&!error&&<p role="status">正在读取平台数据字典…</p>}
    {error&&<div role="alert"><p>{error}</p><button className="dw-button" onClick={()=>setAttempt(value=>value+1)}>重新读取</button></div>}
    {catalog&&<>
      <p>版本 {catalog.catalog_version}</p>
      <p>当前可见范围：{catalog.coverage.candidates}个候选分析入口，{catalog.coverage.ui_occurrences}次页面标签出现，{catalog.coverage.named_configuration_occurrences}次有名模型配置出现。出现次数包含重复，不代表唯一指标总数；平台完整字段范围仍待核实。</p>
      {catalog.coverage.export_column_occurrences!==undefined&&<p>另已核对{catalog.coverage.export_column_occurrences}次导出列出现。</p>}
      <details><summary>版本与资料依据</summary><p>内容校验值：{catalog.catalog_sha256}</p><p>{catalog.coverage.complete_configuration_reports}个入口取得本次完整模型配置响应，另有{catalog.coverage.unnamed_configuration_occurrences}条空名配置，未补造字段名。</p>{catalog.sources.map(source=><details key={source.id}><summary>{sourceKinds[source.kind]??'来源记录'} · {source.evidence_file}</summary>{sourceView(source.id)}</details>)}</details>
      <details><summary>交易口径公告</summary><p>以下为后台公告中的独立概念，未自动绑定到同名字段。</p>{catalog.conventions.map(item=><section key={item.id}><h3>{item.name}</h3><p>{item.order_basis}</p><p>{item.amount_basis}</p><p>{item.applicability}</p>{sourceView(item.source_id,item.source_pointer)}</section>)}</details>
      {visibleRows.map(item=><section key={item.id} aria-label={item.section+' / '+item.name}><h2>{[item.section,item.navigation_group,item.name].filter(Boolean).join(' / ')}</h2>
        <p>{item.evidence_status==='datasource_not_configured'?'当前报表数据源未配置；未取得字段，不表示报表无字段。':item.configuration_status==='complete_single_response'?'已取得本次完整模型配置响应；页面指标覆盖与字段口径仍按下列依据逐项核实。':'已核对当前页面状态，完整模型配置仍待核实。'}</p>
        <details><summary>待核实范围</summary><ul>{item.gaps.map(gap=><li key={gap}>{gap}</li>)}</ul></details>
        {!!item.report_notes?.length&&item.report_notes.filter(noteMatches).map(note=><details key={note.id}><summary>报表口径原文（组件{note.widget_id}）</summary><p>以下为本报表后台配置原文，未自动绑定到同名字段。</p>{note.warnings.map((warning,index)=><p key={index}>{warning}</p>)}{note.content.split('\n').map((line,index)=><p key={index}>{line}</p>)}{sourceView(note.source_id,note.source_pointer)}</details>)}
        {(!q||item.ui_fields.some(matches))&&<><h3>页面标签</h3>{!item.ui_fields.length&&<p>当前状态未取得可用标签，不能据此判断没有字段。</p>}{item.ui_fields.filter(matches).map(field=>fieldView(field,<><p>{roles[field.role]??'用途待核实'} · {field.group_label??'分组名称待核实'} · 页面位置{field.position+1}</p>{field.parent_candidates.length>0&&<p>{field.parent_candidates.length>1?'所属图表待核实，候选：':'所属图表：'}{field.parent_candidates.map(p=>p.title+'（'+p.widget_id+'）').join('、')}</p>}</>))}</>}
        {!!item.export_fields?.length&&(!q||item.export_fields.some(matches))&&<><h3>导出字段</h3><p>已核对导出列名与顺序，统计口径仍按各项来源核实。</p>{item.export_fields.filter(matches).map(field=>fieldView(field,<><p>{field.group_label??'分组名称待核实'} · 导出列位置{field.position+1}</p>{field.parent_candidates.length===1?<p>已核对整表列名与顺序，对应后台组件：{field.parent_candidates[0].title}（{field.parent_candidates[0].widget_id}）。</p>:<p>对应后台组件仍待核实。</p>}</>))}</>}
        {(!q||item.model_fields.some(matches))&&<><h3>模型配置</h3><p>模型编号与原始类型码来自后台配置；物理列、数据类型及取数接口键分别核实。</p>{!item.model_fields.length&&<p>当前未取得有名模型字段。</p>}{item.model_fields.filter(matches).map(field=>modelView(field,item))}</>}
        {!q&&item.unnamed_configuration_entries.length>0&&<details><summary>空名配置（{item.unnamed_configuration_entries.length}条）</summary>{item.unnamed_configuration_entries.map(field=><div key={field.id}><p>组件{field.widget_id} · 模型字段编号{field.model_field_id??'未提供'} · 未提供名称</p>{sourceView(field.source_id,field.source_pointer)}</div>)}</details>}
      </section>)}
      {!hasMatches&&<p role="status">{q?'没有匹配的字段。':'当前所选范围未取得可展示字段，请查看入口的待核实范围。'}</p>}
    </>}
  </section>;
}
