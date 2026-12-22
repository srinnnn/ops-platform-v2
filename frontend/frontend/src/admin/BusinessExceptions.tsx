import {CockpitRefreshContext} from './CockpitRefreshContext';
import React, {useContext,useEffect,useState} from 'react';
import {ApiError,coreRequest} from '../api/core';
import type {OutcomeScope} from '../api/businessOutcomes';
import DetailDrawer from './DetailDrawer';

import {reviewManagementSource,validProjection,validCoverage,coverageLabel,type ManagementCoverage,type Projection} from '../api/managementCoverage';
const kinds = {FAILED:'明确失败',UNKNOWN:'UNKNOWN',DELAYED:'延迟',EVENT_COVERAGE:'事件覆盖'};
const severityOrder = {CRITICAL:0,WARNING:1,INFO:2};
const refs = {task_ref:'任务编号',request_ref:'请求编号',event_ref:'事件编号',receipt_ref:'回执编号'};
type Item = {
  severity?:keyof typeof severityOrder; exception_id:string; kind:keyof typeof kinds; status:'OPEN'|'RESOLVED'; observed_at:string;
  brand_id:string; application_id:string; module_id:string;
} & Partial<Record<keyof typeof refs,string>>;
const attention = [
  {key:'unknown_results',title:'UNKNOWN 结果待核实',unit:'个结果',kind:'UNKNOWN'},
  {key:'p2_delayed_batches',title:'P2 素材延迟批次',unit:'个批次',kind:'DELAYED'},
  {key:'event_coverage_gaps',title:'员工使用事件覆盖不足',unit:'个覆盖缺口',kind:'EVENT_COVERAGE'},
] as const;
type Attention = typeof attention[number];
type Snapshot = Projection & {coverage:ManagementCoverage;from:string;to:string;brand_id:string;application_id:string;module_id:string;
  state:'AVAILABLE'|'NOT_CONNECTED'|'UNAVAILABLE';total:number|null;items:Item[];attention_counts?:Partial<Record<Attention['key'],number|null>>};

function kindLabel(item:Item, source:string) {
  return source===reviewManagementSource && item.module_id==='P4' && item.kind==='FAILED'?'存在差异':kinds[item.kind];
}

export default function BusinessExceptions({scope,moduleId='',application='',attentionOnly=false}:{scope?:OutcomeScope;moduleId?:string;application?:string;attentionOnly?:boolean}) {
  const q = new URLSearchParams();
  if (scope && scope.from && scope.to && scope.from<=scope.to) {
    q.set('date_basis','task_created');
    q.set('from',scope.from);
    q.set('to',scope.to);
    if (scope.brand) q.set('brand_id',scope.brand);
    if (application || scope.application) q.set('application_id',application || scope.application!);
    if (moduleId) q.set('module_id',moduleId);
  }
  return <ExceptionList key={q.toString()} query={q.toString()} attentionOnly={attentionOnly}/>;
}

function ExceptionList({query,attentionOnly}:{query:string;attentionOnly:boolean}) {
  const refreshEpoch = useContext(CockpitRefreshContext);
  const [data,setData]=useState<Snapshot>();
  const [error,setError]=useState('');
  const [detail,setDetail]=useState<{item:Item;trigger:HTMLButtonElement}>();
  const [focus,setFocus]=useState<{group:Attention;trigger:HTMLButtonElement}>();
  useEffect(()=>{
    if (!query) return;
    const abort=new AbortController();
    const params=new URLSearchParams(query);
    (async()=>{
      try {
        const snapshot=await coreRequest<Snapshot>('/admin/business-exceptions?'+query,{signal:abort.signal});
        const keys=['from','to','brand_id','application_id','module_id'] as const;
        if (!validProjection(snapshot,'task_created') || !validCoverage(snapshot.coverage,'task_created',params.get('brand_id')??'',params.get('application_id')??'',params.get('module_id')??'') ||
            snapshot.state!==(snapshot.coverage.state==='NOT_CONNECTED'?'NOT_CONNECTED':'AVAILABLE') ||
            (snapshot.state==='NOT_CONNECTED' && (snapshot.total!==null || snapshot.items?.length!==0)) || !keys.every(k=>snapshot[k]===(params.get(k)??'')) || !Array.isArray(snapshot.items) ||
            (snapshot.state==='AVAILABLE' && (!Number.isSafeInteger(snapshot.total) || snapshot.total!<0 ||
              snapshot.items.length!==Math.min(snapshot.total!,50) || !snapshot.items.every(item=>
                item && snapshot.coverage.covered_scopes.some(s=>s.brand_id===item.brand_id && s.module_id===item.module_id && s.application_id===item.application_id) &&
                (!item.severity || Object.hasOwn(severityOrder,item.severity)) && Object.hasOwn(kinds,item.kind) && ['OPEN','RESOLVED'].includes(item.status) &&
                (['brand_id','application_id','module_id'] as const).every(k=>!params.has(k) || item[k]===params.get(k)))))) throw Error();
        if (!abort.signal.aborted) {setData(snapshot);setError('');}
      } catch (e) {
        if (!abort.signal.aborted) {setData(undefined);setDetail(undefined);setFocus(undefined);setError(e instanceof ApiError && [401,403].includes(e.status)?'无权查看业务异常':'业务异常暂不可用');}
      }
    })();
    return ()=>abort.abort();
  },[query,refreshEpoch]);
  if (attentionOnly) {
    const items=data?.items.filter(item=>item.kind===focus?.group.kind &&
      (item.kind!=='DELAYED' || item.module_id==='P2'))??[];
    return <>{data?.coverage.state==='PARTIAL' && <p>{coverageLabel(data.coverage)}</p>}<ul className="overview-risks">{attention.map(group=>{
      const count=data?.state==='AVAILABLE'?data.attention_counts?.[group.key]:null;
      const verified=typeof count==='number' && Number.isSafeInteger(count) && count>=0;
      return <li key={group.key}><div><strong>{group.title}</strong><small>{verified?count+' '+group.unit:error || '暂无已核实数据'}</small></div>
        {verified && count>0 && <button type="button" className="text-link" aria-haspopup="dialog"
          onClick={event=>setFocus({group,trigger:event.currentTarget})}>详情</button>}</li>;
    })}</ul>{focus && <DetailDrawer title={focus.group.title} closeLabel="关闭关注详情" trigger={focus.trigger} onClose={()=>setFocus(undefined)}>
      {items.length ? <ul>{items.map(item=><li key={item.exception_id}><strong>{item.module_id} · {item.application_id}</strong>
        <p>{item.exception_id} · {item.observed_at}</p>{Object.entries(refs).map(([k,label])=>{
          const ref=item[k as keyof typeof refs];
          return ref && <p key={k}>{label} · {ref}</p>;
        })}</li>)}</ul> : <p>最近返回的异常明细中暂无对应凭据。</p>}
      {data && data.total!=null && data.total>data.items.length && <p>明细范围为最近 {data.items.length} 条异常。</p>}
    </DetailDrawer>}</>;
  }
  if (!query || data?.state==='NOT_CONNECTED') return <p className="business-operations-note">当前范围暂无异常数据</p>;
  if (error || (data && data.state!=='AVAILABLE')) return <p role="status">{error || '业务异常暂不可用'}</p>;
  if (!data) return <p role="status">正在读取业务异常…</p>;
  if (!data.total) return <p className="business-operations-note">{data.coverage.state==='PARTIAL'?'已接入业务中没有异常（部分覆盖）':'当前范围没有业务异常'}</p>;
  return <>
    {data.coverage.state==='PARTIAL' && <p>{coverageLabel(data.coverage)}</p>}
    {data.total>data.items.length && <p>共 {data.total} 条，显示最近 {data.items.length} 条</p>}
    <div className="risk-list">{[...data.items].sort((a,b)=>
      (a.severity ? severityOrder[a.severity] : 3) - (b.severity ? severityOrder[b.severity] : 3)).map(item=>
      <div className="risk-row" key={item.exception_id}>
        <span className="risk-icon" aria-hidden="true">!</span>
        <div><strong>{item.module_id} {kindLabel(item,data.source)}</strong><small>{item.brand_id} · {item.application_id} · {item.status==='OPEN'?'待处理':'已处理'}</small></div>
        <button type="button" className="text-link" aria-haspopup="dialog" onClick={event=>setDetail({item,trigger:event.currentTarget})}>详情</button>
      </div>)}</div>
    {detail && <DetailDrawer title="业务异常详情" closeLabel="关闭异常详情" trigger={detail.trigger} onClose={()=>setDetail(undefined)}>
      <dl>{Object.entries({'异常编号':detail.item.exception_id,'异常':kindLabel(detail.item,data.source),'品牌':detail.item.brand_id,
        '应用':detail.item.application_id,'业务域':detail.item.module_id,'发生时间':detail.item.observed_at,
        ...Object.fromEntries(Object.entries(refs).map(([key,label])=>[label,detail.item[key as keyof typeof refs]]))})
        .filter(([,v])=>v).map(([label,v])=><div key={label}><dt>{label}</dt><dd>{v}</dd></div>)}</dl>
    </DetailDrawer>}
  </>;
}
