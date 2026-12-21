import {useEffect,useState} from 'react';
import {csrfValue} from '../api/http.js';
import type {Promotion} from './rapidoPromotionApi';
import {localTime} from './rapidoVersions';
import './rapido-observation.css';

type Observation = Omit<Promotion,'codes'> & {
  source:'MERCHANT_READ_ONLY'; outcome:'UNKNOWN'; captured_at:string; rule_id:string;
  coverage:'RAPIDO_BEANPOLE'|'UNCONFIRMED';
  selected_count:number; unique_codes:number; rapido_titles:number; beanpole_titles:number;
  checks:{label:string;expected:string;actual:string;matched:boolean}[];
};

const switches=['开启','关闭'];
const settings=new Map([
  ['活动启用',switches],['生效周期',['每天']],['每天限时',switches],['参与会员',['全体会员','部分会员']],
  ['使用优惠券',switches],['使用积分',switches],['使用现金券',switches],['按商品原价计算',switches],
  ['使用红包',switches],['使用余额',switches],
]);

function validUTC(time:string) {
  return typeof time==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(time) &&
    Number.isFinite(Date.parse(time)) && new Date(time).toISOString().slice(0,19)===time.slice(0,19);
}

function validBeijing(time:string) {
  return typeof time==='string' && time.length===19 && time[10]===' ' && validUTC(time.replace(' ','T')+'Z');
}

function validTiers({kind,tiers}:Observation) {
  if(!Array.isArray(tiers) || !tiers.length || !['AMOUNT_OFF','QUANTITY_DISCOUNT'].includes(kind))return false;
  const amount=/^\d{1,12}(?:\.\d{1,2})?$/;
  return tiers.every((tier,i)=>{
    if(typeof tier?.threshold!=='string' || typeof tier.value!=='string')return false;
    const threshold=Number(tier.threshold),value=Number(tier.value);
    if(!Number.isFinite(threshold) || threshold<=(i===0?0:Number(tiers[i-1].threshold)) || !(value>0))return false;
    return kind==='AMOUNT_OFF'
      ? amount.test(tier.threshold) && amount.test(tier.value) && value<=threshold
      : /^\d+$/.test(tier.threshold) && /^\d+(?:\.\d+)?$/.test(tier.value) && value<=10;
  });
}

function validProducts(r:Observation) {
  const n=r.selected_count;
  return Number.isSafeInteger(n) && r.unique_codes===n &&
    ((r.scope==='ALL' && n===0) || (r.scope==='SELECTED' && n>0)) &&
    [r.rapido_titles,r.beanpole_titles].every(total=>Number.isSafeInteger(total)&&total>=0&&total<=n);
}

function validReport(data:unknown):data is Observation {
  const r=data as Observation;
  if(r?.source!=='MERCHANT_READ_ONLY' || r.outcome!=='UNKNOWN' || 'simulation' in r ||
    !['RAPIDO_BEANPOLE','UNCONFIRMED'].includes(r.coverage) ||
    typeof r.rule_id!=='string' || !/^[1-9]\d*$/.test(r.rule_id) || typeof r.name!=='string' || !r.name.trim() ||
    !validUTC(r.captured_at) || !validBeijing(r.starts_at) || !validBeijing(r.ends_at) || r.starts_at>=r.ends_at ||
    !validProducts(r) || !validTiers(r))return false;
  return Array.isArray(r.checks) && r.checks.length===settings.size && r.checks.every(check=>{
    const values=settings.get(check?.label);
    return values?.includes(check.expected) && values.includes(check.actual) && check.matched===(check.actual===check.expected);
  }) && new Set(r.checks.map(check=>check.label)).size===settings.size;
}

async function readReport(signal:AbortSignal):Promise<Observation|string> {
  const csrf=csrfValue();
  if(!csrf)return '请重新登录后查看实店只读报告。';
  const response=await fetch('/api/p4/v1/rapido/promotion-observation',{
    method:'POST',mode:'same-origin',credentials:'same-origin',cache:'no-store',redirect:'error',signal,
    headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:'{}',
  });
  if(response.status===401 && !signal.aborted)window.dispatchEvent(new CustomEvent('portal-auth-expired'));
  if([401,403].includes(response.status))return '当前账号无法查看实店只读报告，请核对登录状态和品牌权限。';
  if(response.status!==200)return '暂时无法读取实店只读报告，请稍后重新打开复查工作台。';
  const data=await response.json().catch(()=>null);
  return validReport(data)?data:'实店只读报告不完整或内容异常，请核实采集结果后重新打开工作台。';
}

const beijingTime=(time:string)=>Date.parse(time.replace(' ','T')+'+08:00');
const count=(n:number)=>n.toLocaleString('zh-CN');

function Report({report:r}:{report:Observation}) {
  const captured=Date.parse(r.captured_at);
  const ended=captured>beijingTime(r.ends_at);
  const period=ended?'已结束':captured<beijingTime(r.starts_at)?'尚未开始':'处于档期内';
  const attention=r.checks.filter(c=>!c.matched).length;
  const closed=r.checks.some(c=>c.label==='活动启用' && c.actual==='关闭');
  return <>
    <header>
      <h3>实店只读 · {r.name}</h3>
      <p>仅展示本次快照 · 采集于 <time dateTime={r.captured_at}>{localTime(r.captured_at)}</time>（北京时间）</p>
    </header>
    <div className="rp-observation-body">
      <div>
        <div className="rp-observation-pending">
          <strong>整场待核对</strong>
          <p>缺少配置工作台（P3）独立确认的同场活动版本，无法判断档期和优惠阶梯是否正确、商品是否漏配。</p>
        </div>
        <h4>活动档期 · 采集时{period}</h4>
        <p>{r.starts_at} 至 {r.ends_at}（北京时间）</p>
        {ended && closed && <p>采集时活动已关闭，无法据此判断活动期间是否开启。</p>}
        <h4>{r.kind==='AMOUNT_OFF'?'满减':'满件折'}</h4>
        <p>{r.tiers.map(t=>r.kind==='AMOUNT_OFF'?'满 '+t.threshold+' 元减 '+t.value+' 元':'满 '+t.threshold+' 件打 '+t.value+' 折').join('，')}</p>
        <h4>参与商品</h4>
        {r.coverage==='RAPIDO_BEANPOLE'
          ? <p>RAPIDO 与 BEANPOLE 共用活动。{r.scope==='SELECTED'?'全部已选商品一起核对。':''}</p>
          : <p>活动的品牌归属待核实，仅展示本场活动汇总。</p>}
        {r.scope==='ALL'?<p>全部商品，未指定货号。</p>:<>
          <p>已选 {count(r.selected_count)} 件商品，唯一货号 {count(r.unique_codes)} 个。</p>
          <p>活动详情的已选编号、查询返回编号和商品列表行已逐一核对，三方一致。</p>
          <p>商品名称中出现 RAPIDO 的有 {count(r.rapido_titles)} 件，出现 BEANPOLE 的有 {count(r.beanpole_titles)} 件。名称仅作线索，不据此判定品牌或筛选货号。</p>
        </>}
        <p>排除项尚未单独核验。</p>
      </div>
      <table>
        <caption>常规设置核对 · {r.checks.length} 项中 {attention} 项需关注</caption>
        <thead><tr><th scope="col">核对项</th><th scope="col">SOP 参考</th><th scope="col">实店快照</th><th scope="col">对照结果</th></tr></thead>
        <tbody>{r.checks.map(c=><tr key={c.label} className={c.matched?undefined:'rp-observation-attention'}>
          <th scope="row">{c.label}</th><td>{c.expected}</td><td>{c.actual}</td><td>{c.matched?'一致':'需关注'}</td>
        </tr>)}</tbody>
      </table>
    </div>
  </>;
}

export default function RapidoObservation(){
  const [result,setResult]=useState<Observation|string>();
  useEffect(()=>{
    const controller=new AbortController();
    const timer=window.setTimeout(()=>{
      controller.abort();
      setResult('读取实店只读报告超时，请稍后重新打开复查工作台。');
    },10000);
    readReport(controller.signal).catch(()=>'无法连接本地服务，请稍后重新打开复查工作台。').then(value=>{
      clearTimeout(timer);
      if(!controller.signal.aborted)setResult(value);
    });
    return ()=>{clearTimeout(timer);controller.abort();};
  },[]);
  return <section className="rp-observation dw-surface" aria-label="常规促销实店只读报告">
    {!result?<p role="status">正在读取实店只读报告…</p>:
      typeof result==='string'?<p role="alert">{result}</p>:<Report report={result}/>}
  </section>;
}
