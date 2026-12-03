import React,{useEffect,useState} from 'react';
import {ApiError,coreRequest,type CoreEmployee} from '../api/core';
import {readBrandAccess,allowedActions} from './brandAccess';
import {brandName,type Brand} from './catalog';

type Mapping={physical_table?:string;physical_column?:string;null_meaning?:string;brand_difference?:string;mapping_id:string;field_id:string;scope:string;field_name:string;report:string;category:string;source_field:string;definition:string;type_unit:string;rule:string;source_location:string;status:string};
type Catalog={brand_id:string;catalog_version?:string;catalog_sha256:string;mappings:Mapping[]};
type Section={name:string;catalog?:Catalog;message?:string};
async function read(brand:Brand,user:CoreEmployee,signal:AbortSignal):Promise<Section>{
  const name=brandName(brand);
  try{
    const access=await readBrandAccess(user.employee_id,brand.brand_id,user.is_superadmin,signal);
    const app=access.apps.find(a=>a.active&&a.module_id==='P1'&&allowedActions(a,access.permission).includes('dictionary.read'));
    if(!app||!access.membershipEffective)return {name,message:'当前账号没有该品牌的字典读取权限。'};
    const catalog=await coreRequest<Catalog>('/brands/'+encodeURIComponent(brand.brand_id)+'/field-dictionary?'+new URLSearchParams({application_id:app.application_id}),{signal});
    if(catalog.brand_id!==brand.brand_id||!Array.isArray(catalog.mappings)||!catalog.mappings.every(row=>row&&typeof row.mapping_id==='string'&&typeof row.field_id==='string'))throw Error();
    return {name,catalog};
  }catch(e){return {name,message:e instanceof ApiError&&e.status===403?'当前账号没有该品牌的字典读取权限。':e instanceof ApiError&&e.code==='FIELD_DICTIONARY_NOT_CONFIGURED'?'该品牌尚未配置字典。':'字典暂时无法读取。'};}
}
export default function FieldDictionary({brands,user}:{brands:Brand[];user:CoreEmployee}){
  const [groups,setGroups]=useState<Section[]>([]),[query,setQuery]=useState(''),[loading,setLoading]=useState(true);
  useEffect(()=>{
    const ctrl=new AbortController();setGroups([]);setLoading(true);
    Promise.all(brands.map(b=>read(b,user,ctrl.signal))).then(items=>{if(!ctrl.signal.aborted){setGroups(items);setLoading(false);}});
    return ()=>ctrl.abort();
  },[brands,user]);
  const q=query.trim().toLowerCase();
  function matches(m:Mapping){return [m.field_name,m.field_id,m.source_field,m.source_location,m.report,m.category,m.physical_table,m.physical_column].some(v=>typeof v==='string'&&v.toLowerCase().includes(q));}
  return <section className="dw-surface dw-config-preview"><label>搜索字段、来源或报表<input type="search" value={query} onChange={e=>setQuery(e.target.value)}/></label>
    {loading&&<p role="status">正在读取数据字典…</p>}
    {groups.map((g,i)=><section key={i}><h2>{g.name}</h2>{g.message&&<p>{g.message}</p>}
    {g.catalog&&<><p>版本 {g.catalog.catalog_version||g.catalog.catalog_sha256}</p>
      {g.catalog.mappings.filter(matches).map(m=><details key={m.mapping_id}><summary>{m.field_name} · {m.field_id} · {m.status==='confirmed'?'已确认':'草稿'}</summary><dl>
      {Object.entries({'数仓物理表':m.physical_table,'数仓字段':m.physical_column,'空值含义':m.null_meaning,'品牌差异':m.brand_difference,'业务定义':m.definition,'所属报表':m.report,'字段分类':m.category,'字段来源':m.source_location,'源字段':m.source_field,'类型与单位':m.type_unit,'处理规则':m.rule,'适用范围':m.scope==='scoped'?'当前品牌及报表':m.scope==='shared_candidate'?'跨品牌候选，口径待确认':m.scope}).map(([k,v])=><React.Fragment key={k}><dt>{k}</dt><dd>{v||'待确认'}</dd></React.Fragment>)}</dl></details>)}
      {!g.catalog.mappings.some(matches)&&<p>没有匹配的字段。</p>}</>}</section>)}</section>;
}
