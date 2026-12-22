import {useEffect,useState} from 'react';
import {collect,platformRequest,readerHelp,type PlatformAccess} from './rapidoPlatform';
import {csrfValue} from '../api/http.js';
import type {Promotion} from './rapidoPromotionApi';
import {localTime} from './rapidoVersions';
import RapidoActivities from './RapidoActivities';
import {describeCoverage,describeExclusion,describePeriod,describeScope,describeTiers,liveTimeout,recovery,
  StandardError,validActivity,validComparison,validTiers,validUTC,type Activity,type Comparison,type StandardMode} from './rapidoStandardApi';
import './rapido-observation.css';

type ProductTotals<T>={selected_count:T;unique_codes:T;rapido_titles:T;beanpole_titles:T};
type Products=({selection_issue?:never} & ProductTotals<number>) |
  ({selection_issue:string;mode:StandardMode;scope:'SELECTED'} & ProductTotals<null>);

type Observation = Omit<Promotion,'codes'> & Activity & Products & {
  source:'MERCHANT_READ_ONLY'|'SAMPLE_READ_ONLY'; outcome:'UNKNOWN'; captured_at:string;
  task_id?:string;mode?:StandardMode; comparison?:Comparison|null;
  brand_evidence?:{rapido:number;beanpole:number;sport:number;unknown:number;verified:boolean}|null;
  checks:{label:string;expected:string;actual:string;matched:boolean}[];
};

const switches=['开启','关闭'];
const settings=new Map([
  ['活动启用',switches],['生效周期',['每天']],['每天限时',switches],['参与会员',['全体会员','部分会员']],
  ['使用优惠券',switches],['使用积分',switches],['使用现金券',switches],['按商品原价计算',switches],
  ['使用红包',switches],['使用余额',switches],
]);

function validEvidence({brand_evidence:e,selected_count}:Observation){
  if(e===null)return true;
  if(!e || typeof e.verified!=='boolean' || (e.verified&&e.unknown>0))return false;
  const counts=[e.rapido,e.beanpole,e.sport,e.unknown];
  return counts.every(n=>Number.isSafeInteger(n)&&n>=0) && counts.reduce((a,b)=>a+b,0)===selected_count;
}

function validProducts(r:Observation) {
  if(r.selection_issue!==undefined){
    return !!r.mode && r.scope==='SELECTED' && typeof r.selection_issue==='string' && !!r.selection_issue.trim() &&
      [r.selected_count,r.unique_codes,r.rapido_titles,r.beanpole_titles].every(total=>total===null);
  }
  const n=r.selected_count;
  return Number.isSafeInteger(n) && r.unique_codes===n &&
    ((r.scope==='ALL' && n===0) || (r.scope==='SELECTED' && n>0)) &&
    [r.rapido_titles,r.beanpole_titles].every(total=>Number.isSafeInteger(total)&&total>=0&&total<=n);
}

function validReport(data:unknown,mode?:StandardMode,activity?:Activity):data is Observation {
  const r=data as Observation;
  if(r?.source!==(mode==='SAMPLE'?'SAMPLE_READ_ONLY':'MERCHANT_READ_ONLY') || r.mode!==mode ||
    r.outcome!=='UNKNOWN' || 'simulation' in r || !validActivity(r) || !validUTC(r.captured_at) ||
    !validProducts(r) || !validTiers(r))return false;
  if(activity){
    if(!mode || activity.rule_id!==r.rule_id || activity.name!==r.name || activity.kind!==r.kind ||
       !validEvidence(r) || (r.comparison===null && mode!=='PLATFORM' && r.coverage!==activity.coverage))return false;
  }else if(r.brand_evidence!==undefined || r.coverage==='RAPIDO' || (mode && r.coverage!=='RAPIDO_BEANPOLE'))return false;
  if(mode===undefined ? r.comparison!==undefined :
      r.comparison!==null && (!r.comparison || !validComparison(r.comparison,r,activity)))return false;
  return Array.isArray(r.checks) && r.checks.length===settings.size && r.checks.every(check=>{
    const values=settings.get(check?.label);
    return values?.includes(check.expected) && values.includes(check.actual) && check.matched===(check.actual===check.expected);
  }) && new Set(r.checks.map(check=>check.label)).size===settings.size;
}

const disconnected='商家列表连接已中断，本次没有复查结果。请让助手在 Ego 重新连接商家列表，连接恢复后会自动重新取数。';

async function readReport(signal:AbortSignal,mode?:StandardMode,activity?:Activity):Promise<Observation|string> {
  const csrf=csrfValue();
  const label=mode==='SAMPLE'?'模拟复查报告':'实店只读报告';
  if(!csrf)throw new StandardError('请重新登录后查看'+label+'。',401);
  const response=await fetch('/api/p4/v1/rapido/promotion-observation',{
    method:'POST',mode:'same-origin',credentials:'same-origin',cache:'no-store',redirect:'error',signal,
    headers:{'Content-Type':'application/json','X-CSRF-Token':csrf,
      ...(activity&&{'X-Rapido-Activity':activity.rule_id})},body:'{}',
  });
  if(response.status===401 && !signal.aborted)window.dispatchEvent(new CustomEvent('portal-auth-expired'));
  if([401,403].includes(response.status))throw new StandardError('当前账号无法查看'+label+'，请核对登录状态和品牌权限。',response.status);
  if(activity&&mode&&[409,503].includes(response.status)){
    const failure=await response.json().catch(()=>null);
    if(response.status===409)return failure?.error?.code==='STANDARD_CHANGED'
      ? '取数期间配置工作台已确认新版标准。请点击「重新取数并复查」，按新版核对。'
      : '本次取数与当前场次或标准不一致，请核对场次后重新取数。';
    if(mode==='LOCAL'&&failure?.error?.code==='READER_DISCONNECTED')return disconnected;
  }
  if(activity&&mode&&response.status!==200)return '本次取数未完成，无法复查。'+recovery(mode);
  if(response.status!==200)return '暂时无法读取'+label+'，请稍后重新打开复查工作台。';
  const data=await response.json().catch(()=>null);
  if(validReport(data,mode,activity))return data;
  return activity?label+'不完整或与所选场次不符，请核实后重新取数。':label+'不完整或内容异常，请核实采集结果后重新打开工作台。';
}

const beijingTime=(time:string)=>Date.parse(time.replace(' ','T')+'+08:00');
const count=(n:number)=>n.toLocaleString('zh-CN');

function Codes({label,codes}:{label:string;codes:string[]}) {
  if(!codes.length)return null;
  return <details>
    <summary>{label} · {count(codes.length)} 个货号</summary>
    <p tabIndex={0}>{codes.join('，')}</p>
  </details>;
}

function ProductBrands({report:r}:{report:Observation}){
  const e=r.brand_evidence;
  if(e===undefined)return r.coverage==='RAPIDO_BEANPOLE'
    ? <p>RAPIDO 与 BEANPOLE 共用活动。{r.scope==='SELECTED'&&!r.selection_issue?'全部已选商品一起核对。':''}</p>
    : <p>活动的品牌归属待核实，仅展示本场活动汇总。</p>;
  return <>
    <p>{r.coverage==='UNCONFIRMED'?'应参加品牌待核实。':'应参加品牌 · '+describeCoverage(r.coverage)}</p>
    {r.scope==='ALL'?<p>未指定商品，不适用已选商品品牌筛选。</p>:
      !e?<p>缺少商品品牌筛选结果，已选品牌待核实。</p>:<>
        <p>商品品牌筛选 · RAPIDO {count(e.rapido)} 件，BEANPOLE {count(e.beanpole)} 件，BEANPOLE SPORT {count(e.sport)} 件，未识别 {count(e.unknown)} 件。</p>
        {!e.verified&&<p>以上为商家筛选汇总，商品品牌未全部核实，不能据此判定每个货号的品牌。</p>}
      </>}
    {r.comparison&&<details className="rp-brand-check">
      <summary>品牌核对说明</summary><p>{r.comparison.brand_check}</p>
    </details>}
  </>;
}

function ComparisonResult({comparison:c,sample,productsKnown,platform}:{comparison:Comparison;sample:boolean;productsKnown:boolean;platform:boolean}) {
  const r=c.record;
  const hasDifferences=c.differences.length+c.missing_codes.length+c.extra_codes.length+c.excluded_selected.length>0;
  return <section className="rp-comparison" aria-label="确认标准自动比对">
    <div className="rp-observation-pending">
      <strong>{hasDifferences?'发现差异，整场待核对':'整场待核对'}</strong>
      {c.issues.map((issue,i)=><p key={i}>{issue}</p>)}
      {!c.issues.length&&<p>请进一步核实排除范围和活动期间的实际设置。</p>}
    </div>
    <h4>{sample?'模拟确认':platform?'确认':'本机确认'}标准 · 第 {r.version} 版</h4>
    <p>确认于 {localTime(r.confirmed_at!)}（北京时间）</p>
    <p>{describePeriod(r)}</p>
    <p>{describeTiers(r)}</p>
    {productsKnown&&<p>{describeScope(r)}，{describeExclusion(r)}</p>}
    {c.exclusion_check&&<p>{c.exclusion_check}</p>}
    {!!c.differences.length&&<table>
      <caption>设置差异 · {count(c.differences.length)} 项</caption>
      <thead><tr><th scope="col">核对项</th><th scope="col">确认标准</th><th scope="col">{sample?'模拟快照':'实店快照'}</th></tr></thead>
      <tbody>{c.differences.map((d,i)=><tr key={i}>
        <th scope="row">{d.field}</th><td>{d.expected}</td><td>{d.actual}</td>
      </tr>)}</tbody>
    </table>}
    {(c.missing_codes.length>0||c.extra_codes.length>0||c.excluded_selected.length>0)&&<>
      <h4>已选清单差异</h4>
      <Codes label="标准有，快照未选" codes={c.missing_codes}/>
      <Codes label="快照已选，标准没有" codes={c.extra_codes}/>
      <Codes label="标准列为排除，快照已选" codes={c.excluded_selected}/>
      <p>请结合排除规则核实，不能仅凭清单差异判断漏配。</p>
    </>}
  </section>;
}

function Report({report:r}:{report:Observation}) {
  const captured=Date.parse(r.captured_at);
  const ended=captured>beijingTime(r.ends_at);
  const period=ended?'已结束':captured<beijingTime(r.starts_at)?'尚未开始':'处于档期内';
  const attention=r.checks.filter(c=>!c.matched).length;
  const closed=r.checks.some(c=>c.label==='活动启用' && c.actual==='关闭');
  const sample=r.mode==='SAMPLE';
  const live=r.brand_evidence!==undefined;
  return <>
    <header>
      {r.mode!=='PLATFORM'&&<h3>{sample?'本地模拟 · 仅供演练':'实店只读'} · {r.name}{live&&' · 编号 '+r.rule_id}</h3>}
      <p>{r.mode==='PLATFORM'?'实店只读快照':live?'本次取数':'仅展示本次快照'} · 采集于 <time dateTime={r.captured_at}>{localTime(r.captured_at)}</time>（北京时间）</p>
    </header>
    <div className="rp-observation-body">
      <div>
        {r.comparison ? <ComparisonResult platform={r.mode==='PLATFORM'} comparison={r.comparison} sample={sample} productsKnown={r.selection_issue===undefined}/> : <div className="rp-observation-pending">
          <strong>整场待核对</strong>
          <p>缺少配置工作台（P3）独立确认的同场活动版本，无法判断档期和优惠阶梯是否正确、商品是否漏配。</p>
          {r.mode&&<p>请到配置工作台选择{sample?'模拟样例':'定稿文件'}并确认标准，{live?'再点击「重新取数并复查」。':'再打开本页自动比对。'}</p>}
        </div>}
        <h4>{r.comparison&&(sample?'模拟快照 · ':'实店快照 · ')}活动档期 · 采集时{period}</h4>
        <p>{r.starts_at} 至 {r.ends_at}（北京时间）</p>
        {ended && closed && !r.comparison &&
          <p>采集时活动已关闭，无法据此判断活动期间是否开启。</p>}
        <h4>{r.kind==='AMOUNT_OFF'?'满减':'满件折'}</h4>
        <p>{describeTiers(r)}</p>
        <h4>参与商品</h4>
        <ProductBrands report={r}/>
        {r.selection_issue!==undefined?<p className="rp-observation-pending">{r.selection_issue}</p>:
          r.scope==='ALL'?<p>全部商品，未指定货号。</p>:<>
          <p>已选 {count(r.selected_count)} 件商品，唯一货号 {count(r.unique_codes)} 个。</p>
          <p>活动详情的已选编号、查询返回编号和商品列表行已逐一核对，三方一致。</p>
          <p>商品名称中出现 RAPIDO 的有 {count(r.rapido_titles)} 件，出现 BEANPOLE 的有 {count(r.beanpole_titles)} 件。名称仅作线索，不据此判定品牌或筛选货号。</p>
        </>}
        {!r.comparison&&<p>排除项尚未单独核验。</p>}
      </div>
      <table>
        <caption>常规设置核对 · {r.checks.length} 项中 {attention} 项需关注</caption>
        <thead><tr><th scope="col">核对项</th><th scope="col">SOP 参考</th><th scope="col">{sample?'模拟快照':'实店快照'}</th><th scope="col">对照结果</th></tr></thead>
        <tbody>{r.checks.map(c=><tr key={c.label} className={c.matched?undefined:'rp-observation-attention'}>
          <th scope="row">{c.label}</th><td>{c.expected}</td><td>{c.actual}</td><td>{c.matched?'一致':'需关注'}</td>
        </tr>)}</tbody>
      </table>
    </div>
  </>;
}

export default function RapidoObservation({mode,live,access}:{mode?:StandardMode;live?:boolean;access?:PlatformAccess}){
  const label=mode==='SAMPLE'?'模拟复查报告':'实店只读报告';
  return <section className="rp-observation dw-surface" aria-label={'常规促销'+label}>
    {live&&mode?<RapidoActivities module="P4" mode={mode} access={access}>
      {(activity,onDenied,onRead)=>mode==='PLATFORM'&&access?
        <PlatformReview activity={activity} access={access} onDenied={onDenied} onRead={onRead}/>:
        <Review mode={mode} label={label} activity={activity} onDenied={onDenied} onRead={onRead}/>}
    </RapidoActivities>:<Review mode={mode} label={label}/>}
  </section>;
}

function PlatformReview({activity,access,onDenied,onRead}:{
  activity:Activity;access:PlatformAccess;onDenied:(message:string)=>void;onRead:(r:Activity)=>void;
}){
  const [reports,setReports]=useState<Observation[]>([]);
  const [index,setIndex]=useState(0);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState('正在查询历史报告…');
  const [fresh,setFresh]=useState(false);
  const [request,setRequest]=useState({capture:false});
  const report=reports[index];
  useEffect(()=>{
    const controller=new AbortController();
    const {signal}=controller;
    const capture=request.capture;
    const timer=window.setTimeout(()=>{
      controller.abort();
      setError(capture?'本次取数超时。'+readerHelp:'查询历史报告超时，请重试。');
      setBusy('');
    },capture?liveTimeout:15000);
    function valid(row:Observation){
      return row?.rule_id===activity.rule_id&&validReport(row,'PLATFORM',capture?activity:row)&&typeof row.task_id==='string'&&/^[a-f0-9]{32}$/.test(row.task_id)&&
        (!row.comparison||row.comparison.record.confirmed_by===access.employee);
    }
    async function read(){
      const response=capture?
        await collect('/api/p4/v1/rapido/promotion-observation',access.employee,signal,activity.rule_id,setBusy):
        await platformRequest('/api/p4/v1/rapido/promotion-history',signal,access.employee,activity.rule_id);
      if(response.status!==200)throw new Error();
      const data=await response.json();
      if(signal.aborted)return;
      const result:Observation[]=capture?[data]:data?.reports;
      if(data?.mode!=='PLATFORM'||!Array.isArray(result)||!result.every(valid)||
         new Set(result.map(r=>r.task_id)).size!==result.length)throw new Error();
      if(capture)onRead(data);
      setFresh(capture);
      setReports(result);
    }
    read().catch(e=>{
      if(signal.aborted)return;
      if(e instanceof StandardError&&[401,403].includes(e.status))return onDenied(e.message);
      setError(e instanceof StandardError?e.message:capture?'未取得本场有效报告。'+readerHelp:'无法核实历史报告，请重新查询。');
    }).finally(()=>{
      clearTimeout(timer);
      if(!signal.aborted)setBusy('');
    });
    return ()=>{clearTimeout(timer);controller.abort();};
  },[request,activity,access.employee,onDenied,onRead]);
  function start(capture:boolean){
    if(busy||capture&&(!access.execute||activity.history_only))return;
    setBusy(capture?'正在请求插件读取本场活动，请保持工作台和商家列表页打开。':'正在查询历史报告…');
    setError('');setReports([]);setIndex(0);setFresh(false);
    setRequest({capture});
  }
  return <>
    <h3>常规促销复查 · {activity.name} · 编号 {activity.rule_id}</h3>
    <div className="rp-activity-actions">
      {access.execute&&!activity.history_only?<button type="button" className="dw-button" disabled={!!busy} onClick={()=>start(true)}>
        {report||error?'重新取数并复查':'取数并复查'}</button>:<span>当前仅可查看历史报告。</span>}
      {(fresh||error)&&<button type="button" className="dw-button" disabled={!!busy} onClick={()=>start(false)}>查询历史报告</button>}
      {busy&&<p role="status">{busy}</p>}
    </div>
    {error&&<p role="alert">{error}</p>}
    {!report&&!busy&&!error&&<p>本场还没有复查报告。{access.execute&&!activity.history_only&&readerHelp}</p>}
    {report&&!fresh&&<label className="rp-activity">历史报告（最近 10 份，按取数时的确认版本比对）
      <select value={index} onChange={e=>setIndex(Number(e.target.value))}>
        {reports.map((r,i)=><option key={r.task_id} value={i}>{localTime(r.captured_at)} · {r.comparison?'第 '+r.comparison.record.version+' 版':'当时未确认标准'} · {r.task_id?.slice(0,8)}</option>)}
      </select>
    </label>}
    {report&&!fresh&&(report.name!==activity.name||report.kind!==activity.kind)&&<p>原活动名称为「{report.name}」，优惠方式为{report.kind==='AMOUNT_OFF'?'满减':'满件折'}。此报告仅供追溯。</p>}
    {report&&<Report report={report}/>}
  </>;
}

function Review({mode,label,activity,onDenied,onRead}:{
  mode?:StandardMode;label:string;activity?:Activity;onDenied?:(message:string)=>void;onRead?:(report:Activity)=>void;
}){
  const [result,setResult]=useState<Observation|string>();
  const [attempt,setAttempt]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    const channel=activity&&mode==='LOCAL'&&window.BroadcastChannel?new BroadcastChannel('rapido-reader'):null;
    let ready=false,waiting=false;
    function resume(){
      if(!waiting||!ready||controller.signal.aborted)return;
      waiting=false;
      setResult(undefined);
      setAttempt(n=>n+1);
    }
    if(channel)channel.onmessage=event=>{
      if(event.data==='ready'){ready=true;resume();}
    };
    const timer=window.setTimeout(()=>{
      controller.abort();
      setResult(activity&&mode?'本次取数超时，无法复查。'+recovery(mode):'读取'+label+'超时，请稍后重新打开复查工作台。');
    },activity?liveTimeout:10000);
    readReport(controller.signal,mode,activity).then(value=>{
      if(controller.signal.aborted)return;
      if(typeof value!=='string')onRead?.(value);
      waiting=value===disconnected;
      setResult(value);
      resume();
    }).catch(error=>{
      if(controller.signal.aborted)return;
      if(error instanceof StandardError){(onDenied??setResult)(error.message);return;}
      setResult(activity&&mode?'无法连接本地服务。'+recovery(mode):'无法连接本地服务，请稍后重新打开复查工作台。');
    }).finally(()=>clearTimeout(timer));
    return ()=>{clearTimeout(timer);controller.abort();channel?.close();};
  },[mode,label,activity,onDenied,onRead,attempt]);
  return <>
    {activity&&<div className="rp-activity-actions">
      <button type="button" className="dw-button" disabled={!result}
        onClick={()=>{setResult(undefined);setAttempt(n=>n+1);}}>重新取数并复查</button>
      {!result&&<p role="status">正在读取{mode==='SAMPLE'?'模拟':'实店'}活动「{activity.name}」并核对当前标准…</p>}
    </div>}
    {!result&&!activity&&<p role="status">正在读取{label}…</p>}
    {result&&(typeof result==='string'?<p role="alert">{result}</p>:<Report report={result}/>)}
  </>;
}
