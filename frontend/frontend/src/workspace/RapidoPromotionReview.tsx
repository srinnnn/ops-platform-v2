import {useEffect,useRef,useState} from 'react';
import {Link,useSearchParams} from 'react-router-dom';
import {rapidoBrand} from './rapidoPromotionApi';
import {configurationText,localTime,optionKey,readVersion,versions,type Version,type VersionDetail} from './rapidoVersions';
import './rapido-promotion.css';

const verdict={PASS:'与确认标准一致',FAIL:'发现配置差异',UNKNOWN:'证据不足，待核对'};
type Check=VersionDetail['reviews'][number];

function Differences({result:r}:{result:Check}){
  return <>
    {r.issues.map((issue,i)=><p key={i}>{issue}</p>)}
    {r.differences.length>0&&<div className="rp-deltas">
      <p><b>核对项</b><b>确认标准</b><b>模拟商城</b></p>
      {r.differences.map((d,i)=><p key={i}><strong>{d.field}</strong><span>{d.expected}</span><span>{d.actual}</span></p>)}
    </div>}
    {r.missing_codes.length>0&&<details open><summary>缺少 {r.missing_codes.length} 个货号</summary><p>{r.missing_codes.join('，')}</p></details>}
    {r.extra_codes.length>0&&<details open><summary>多出 {r.extra_codes.length} 个货号</summary><p>{r.extra_codes.join('，')}</p></details>}
  </>;
}

export default function RapidoPromotionReview(){
  const [params]=useSearchParams();
  const requested=params.get('promotion');
  const [records,setRecords]=useState<Version[]>([]);
  const [selected,setSelected]=useState<Version>();
  const [detail,setDetail]=useState<VersionDetail>();
  const [busy,setBusy]=useState(true);
  const [error,setError]=useState('');
  const pending=useRef<AbortController|null>(null);
  const [check,...history]=detail?.reviews??[];
  const s=detail?.standard;
  async function load(item?:Version,review=false){
    pending.current?.abort();
    const c=new AbortController();
    pending.current=c;
    setBusy(true);setError('');setDetail(undefined);setSelected(item);
    try {
      if(!item){
        const all=await versions(c.signal);
        if(c.signal.aborted)return;
        setRecords(all);
        item=requested?all.find(v=>optionKey(v)===requested):all[0];
        if(requested&&!item)throw new Error('未找到指定的确认版本，请核对活动和当前账号。');
        setSelected(item);
      }
      if(item){
        const value=await readVersion(item,c.signal,review);
        if(!c.signal.aborted)setDetail(value);
      }
    }catch(e){
      if(!c.signal.aborted){
        setError((e as Error).message);
        setRecords([]);setSelected(undefined);
      }
    }finally{
      if(pending.current===c){pending.current=null;setBusy(false);}
    }
  }
  useEffect(()=>{void load();return ()=>pending.current?.abort();},[requested]);
  return <section className="rp-promotion dw-surface" aria-label="常规促销复查">
    <p className="rp-note">本地模拟 · 复查时重新读取模拟商城当前配置。只核对，不修改活动。</p>
    {records.length>0&&<label>已确认的活动版本
      <select disabled={busy} value={selected?optionKey(selected):''}
        onChange={e=>void load(records.find(v=>optionKey(v)===e.target.value))}>
        {records.map(v=><option key={optionKey(v)} value={optionKey(v)}>{v.name} · 第 {v.version} 版 · {localTime(v.confirmed_at)}</option>)}
      </select>
    </label>}
    {s&&detail&&<div className="rp-rules">
      {detail.configuration!=='VERIFIED'&&<p>{configurationText[detail.configuration]}</p>}
      <p>确认标准 · {s.starts_at.slice(0,19).replace('T',' ')} 至 {s.ends_at.slice(0,19).replace('T',' ')}（北京时间）</p>
      <p>{s.tiers.map(t=>s.kind==='AMOUNT_OFF'?'满 '+t.threshold+' 元减 '+t.value+' 元':'满 '+t.threshold+' 件打 '+t.value+' 折').join('，')}</p>
      {s.scope==='ALL'?<p>全部商品参加</p>:<details><summary>指定 {s.codes.length} 个货号</summary><p>{s.codes.join('，')}</p></details>}
    </div>}
    {busy&&<p role="status">正在读取活动与核对记录…</p>}
    {error&&<p role="alert">{error}</p>}
    {!busy&&!error&&!records.length&&<p>暂无已确认的促销活动。</p>}
    <div className="rp-actions">
      {selected&&detail&&<button type="button" className="dw-button" onClick={()=>void load(selected,true)}>重新取数并复查</button>}
      {error&&<button type="button" className="dw-button" onClick={()=>void load()}>重新读取版本</button>}
      <Link to={'/workspace/workbench-p3?brand_id='+rapidoBrand}>返回配置工作台</Link>
    </div>
    {detail&&!check&&<p>此版本尚无复查记录。</p>}
    {detail&&check&&<section aria-live="polite" className="rp-result">
      <h4>第 {check.version} 版 · {verdict[check.outcome]}</h4>
      <p>最近复查于 {localTime(check.checked_at)}（北京时间）</p>
      <Differences result={check}/>
    </section>}
    {history.length>0&&<div className="rp-history">
      <h4>此前的复查</h4>
      {history.map(r=><details key={r.checked_at}><summary>{localTime(r.checked_at)} · {verdict[r.outcome]}</summary>
        <Differences result={r}/></details>)}
    </div>}
  </section>;
}
