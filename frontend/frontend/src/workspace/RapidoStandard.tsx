import {useCallback,useEffect,useRef,useState,type ReactNode} from 'react';
import {platformRequest,type PlatformAccess} from './rapidoPlatform';
import {Link} from 'react-router-dom';
import {rapidoBrand,type PromotionBuffer} from './rapidoPromotionApi';
import {localTime} from './rapidoVersions';
import RapidoActivities from './RapidoActivities';
import {describeCoverage,describeExclusion,describePeriod,describeScope,describeTiers,StandardError,standardRequest,
  validRecord,type ManualInput,type Activity,type StandardMode,type StandardRecord} from './rapidoStandardApi';
import './rapido-observation.css';

function sameVersion(r:StandardRecord|null,preview:StandardRecord) {
  return !!r && r.state==='CONFIRMED' && r.version===preview.version &&
    r.rule_id===preview.rule_id && r.coverage===preview.coverage &&
    r.standard_sha256===preview.standard_sha256 && r.name===preview.name && r.kind===preview.kind &&
    r.starts_at===preview.starts_at && r.ends_at===preview.ends_at && r.scope===preview.scope &&
    r.code_count===preview.code_count && r.exclusion===preview.exclusion && r.excluded_count===preview.excluded_count &&
    r.tiers.length===preview.tiers.length && r.tiers.every((tier,index)=>
      tier.threshold===preview.tiers[index].threshold&&tier.value===preview.tiers[index].value);
}

export function StandardSettings({confirmed=false}:{confirmed?:boolean}) {
  return <div className="rp-rules">
    {confirmed&&<p>确认标准包含以下固定设置。</p>}
    <p>活动设为开启，档期内每天全天生效。全体会员参加，可用优惠券。</p>
    <p>不使用积分、现金券、红包和余额，不按商品原价计算。特殊规则需另行核对。</p>
  </div>;
}

function Summary({record:r,activity,history}:{history?:boolean;record:StandardRecord;activity?:Activity}) {
  return <section className="rp-result" aria-label={r.state==='PREVIEW'?'文件预览':history?'历史确认版本':'当前确认版本'}>
    <h4>{r.name} · {r.state==='PREVIEW'?'待确认':'已确认'}第 {r.version} 版</h4>
    {activity&&r.coverage&&<p>标准品牌范围 · {describeCoverage(r.coverage)}</p>}
    <p>{describePeriod(r)}</p>
    <p>{describeTiers(r)}</p>
    <p>{describeScope(r)}，{describeExclusion(r)}</p>
    <StandardSettings confirmed/>
    {r.confirmed_at && <>
      <p>确认于 {localTime(r.confirmed_at)}（北京时间）</p>
      {!history&&<Link to={'/workspace/workbench-p4?brand_id='+rapidoBrand+(activity?'&rapido_activity='+activity.rule_id:'')}>到复查工作台查看自动比对</Link>}
    </>}
  </section>;
}

const unavailable='暂时无法读取当前版本，请稍后重新核对。';
const uncertain='确认结果待核实，请先核对当前版本，暂勿重复提交。';
const message=(e:unknown,fallback:string)=>e instanceof StandardError ? e.message : fallback;
const denied=(e:unknown):e is StandardError & {status:401|403}=>e instanceof StandardError && [401,403].includes(e.status);

export type ManualEntry={activity:Activity;coverage?:ManualInput['coverage'];preview:(input:ManualInput)=>Promise<void>;busy:boolean};
type StandardProps={mode:StandardMode;access?:PlatformAccess;buffer?:PromotionBuffer;
  children:(scopedDraft?:PromotionBuffer,onDenied?:(message:string)=>void,entry?:ManualEntry)=>ReactNode};
export default function RapidoStandard({mode,children,live,buffer,access}:StandardProps & {live?:boolean}) {
  const forget=useCallback(()=>{if(buffer)buffer.current=undefined;},[buffer]);
  return <section className="rp-promotion rp-standard dw-surface" aria-label="常规促销复查标准">
    {live?<RapidoActivities module="P3" access={access} mode={mode} onAccessLost={forget}>
      {(activity,onDenied)=><StandardForm mode={mode} access={access} activity={activity} buffer={buffer} onDenied={text=>{
        forget();
        onDenied(text);
      }}>{children}</StandardForm>}
    </RapidoActivities>:<StandardForm mode={mode} buffer={buffer}>{children}</StandardForm>}
  </section>;
}

function StandardForm({mode,children,activity,onDenied,buffer,access}:StandardProps & {activity?:Activity;onDenied?:(message:string)=>void}) {
  const platform=mode==='PLATFORM';
  const editable=!platform||!!access?.execute&&!activity?.history_only;
  const [history,setHistory]=useState<StandardRecord[]>();
  const [current,setCurrent]=useState<StandardRecord|null>(null);
  const [preview,setPreview]=useState<StandardRecord|null>(null);
  const [busy,setBusy]=useState('正在读取当前版本…');
  const [error,setError]=useState('');
  const [unchanged,setUnchanged]=useState(false);
  const [blocked,setBlocked]=useState(true);
  const pending=useRef<AbortController|null>(null);
  const confirmation=useRef<StandardRecord|null>(null);
  const input=useRef<HTMLInputElement>(null);
  const localDraft=useRef<PromotionBuffer['current']>(undefined);

  function clearPreview(){
    setPreview(null);
    if(input.current)input.current.value='';
  }

  function deny(reason:string){
    if(onDenied)return onDenied(reason);
    pending.current?.abort();
    pending.current=null;
    confirmation.current=null;
    if(buffer)buffer.current=undefined;
    clearPreview();
    setCurrent(null);setUnchanged(false);setBusy('');
    setBlocked(true);setError(reason);
  }

  async function readCurrent() {
    const c=new AbortController();
    pending.current=c;
    const expected=confirmation.current;
    setHistory(undefined);
    setBusy(expected?'正在查询确认结果…':'正在读取当前版本…');
    setCurrent(null);
    setError('');
    try{
      const result=await standardRequest(mode,{action:'current'},c.signal,activity,access?.employee);
      if(c.signal.aborted)return;
      if(expected&&!sameVersion(result,expected)){
        if(!result || result.version<expected.version){
          setError(uncertain);
          setBlocked(true);
          return;
        }
        setError('当前版本和本次预览不符，请核对后重新选择文件。');
      }
      confirmation.current=null;
      setCurrent(result);
      setBlocked(false);
    }catch(e){
      if(c.signal.aborted)return;
      if(denied(e))return deny(e.message);
      setBlocked(true);
      setError(message(e,expected?uncertain:unavailable));
    }finally{
      if(pending.current===c){pending.current=null;setBusy('');}
    }
  }

  useEffect(()=>{
    if(buffer&&activity){
      if(activity.history_only)buffer.current=undefined;
      const key=JSON.stringify([mode,activity.rule_id,activity.name,activity.kind,activity.coverage]);
      if(key!==buffer.activityKey)buffer.current=undefined;
      buffer.activityKey=key;
    }
    void readCurrent();
    return ()=>{pending.current?.abort();pending.current=null;};
  },[mode,activity,buffer]);

  async function resource(action:'history'|'template'){
    if(!activity||!platform||pending.current||blocked)return;
    const c=new AbortController();
    pending.current=c;
    const downloading=action==='template';
    setBusy(downloading?'正在生成标准文件…':'正在读取版本记录…');
    setError('');
    try{
      const response=await platformRequest('/api/p3/v1/rapido/standard/'+action,
        AbortSignal.any([c.signal,AbortSignal.timeout(15000)]),access?.employee??'',activity.rule_id);
      if(response.status!==200)throw new Error();
      if(downloading){
        const file=await response.blob();
        if(c.signal.aborted)return;
        if(!file.size||file.type!=='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')throw new Error();
        const link=document.createElement('a');
        link.href=URL.createObjectURL(file);
        link.download='RAPIDO-'+activity.rule_id+'.xlsx';
        link.click();
        window.setTimeout(()=>URL.revokeObjectURL(link.href),30000);
      }else{
        const result=await response.json();
        if(c.signal.aborted)return;
        const records:StandardRecord[]=result?.records;
        if(result?.mode!==mode||!Array.isArray(records)||!records.length||
           !records.every(r=>validRecord(r,'CONFIRMED',activity)&&r.confirmed_by===access?.employee)||
           new Set(records.map(r=>r.version)).size!==records.length)throw new Error();
        records.sort((a,b)=>b.version-a.version);
        setCurrent(records[0]);
        setHistory(records.slice(1));
      }
    }catch(e){
      if(c.signal.aborted)return;
      if(denied(e))return deny(e.message);
      setError(downloading?'未能生成标准文件，请重试。':'未能核实版本记录，请重试。');
    }finally{
      if(pending.current===c){pending.current=null;setBusy('');}
    }
  }

  async function select(file?:File,manual?:ManualInput){
    if(!editable||blocked||confirmation.current||platform&&pending.current)return;
    setHistory(undefined);
    pending.current?.abort();
    pending.current=null;
    setBusy('');
    setPreview(null);
    setUnchanged(false);
    setError('');
    if(!file&&!manual)return;
    if(file&&(!/\.xlsx$/i.test(file.name)||!file.size||file.size>2*1024*1024)){
      clearPreview();
      setError('请选择不超过 2 MB 的非空 .xlsx 标准文件。');
      return;
    }
    const c=new AbortController();
    pending.current=c;
    setBusy(manual?'正在核对活动标准…':'正在核对标准文件…');
    try{
      const r=await standardRequest(mode,manual?{action:'manual',input:manual}:{action:'preview',file:file!},c.signal,activity,access?.employee);
      if(c.signal.aborted)return;
      if(r&&sameVersion(current,r)){
        clearPreview();
        setUnchanged(true);
      }else setPreview(r);
    }catch(e){
      if(c.signal.aborted)return;
      if(denied(e))return deny(e.message);
      clearPreview();
      setError(message(e,'暂时无法预览，请稍后重新选择文件。'));
    }finally{
      if(pending.current===c){pending.current=null;setBusy('');}
    }
  }

  async function confirm(){
    if(!editable||!preview||pending.current||blocked||confirmation.current)return;
    const c=new AbortController();
    pending.current=c;
    confirmation.current=preview;
    setBusy('正在确认复查标准…');
    setError('');
    try{
      const result=await standardRequest(mode,{action:'confirm',record:preview},c.signal,activity,access?.employee);
      if(c.signal.aborted)return;
      if(!sameVersion(result,preview))throw new Error();
      confirmation.current=null;
      setCurrent(result);
      if(platform)(buffer??localDraft).current=undefined;
      clearPreview();
    }catch(e){
      if(c.signal.aborted)return;
      if(denied(e))return deny(e.message);
      clearPreview();
      if(e instanceof StandardError && [409,422].includes(e.status)){
        confirmation.current=null;
        setCurrent(null);
        setBlocked(true);
        setError(message(e,unavailable));
      }else await readCurrent();
    }finally{
      if(pending.current===c){pending.current=null;setBusy('');}
    }
  }

  const coverage=preview?.coverage??current?.coverage??activity?.coverage;
  return <>
    <div>
      <h4>{platform?'常规促销复查标准':mode==='SAMPLE'?'本地模拟 · 仅供演练':'本机复查标准'} · {describeCoverage(coverage??'RAPIDO_BEANPOLE')}</h4>
      {activity&&<p className="rp-note">{activity.name} · 编号 {activity.rule_id} · {activity.kind==='AMOUNT_OFF'?'满减':'满件折'}</p>}
      {editable&&coverage==='UNCONFIRMED'&&<p className="rp-note">请按定稿在「活动标准」B6 填写 RAPIDO 或 RAPIDO + BEANPOLE。</p>}
      {platform?<p className="rp-note">{editable?'按独立定稿上传文件或手工填写，确认后用于复查，不会修改商家配置。':'当前仅可查看已确认的标准。'}</p>:
      <p className="rp-note">{mode==='SAMPLE'?'只接收模拟样例，结果不用于实店。':'请按独立定稿填写标准文件。'}确认后仅用于本机复查，不会修改商家配置。</p>}
    </div>
    {current&&!preview&&<Summary record={current} activity={activity}/>}
    {platform&&!blocked&&!preview&&<>
      {!current&&<p>本场还没有已确认的标准。</p>}
      <div className="rp-actions">
        {editable&&<button className="dw-button" type="button" disabled={!!busy} onClick={()=>void resource('template')}>下载本场标准模板</button>}
        {current&&current.version>1&&<button className="dw-button" type="button" disabled={!!busy}
          onClick={()=>history?setHistory(undefined):void resource('history')}>{history?'收起历史版本':'查看历史版本'}</button>}
      </div>
      {history?.map(record=><Summary key={record.version} record={record} activity={activity} history/>)}
    </>}
    {editable&&!blocked&&(!platform||!preview)&&<label>
      {current?'选择新版标准文件':'选择复查标准文件'}（.xlsx）
      <input type="file" ref={input} accept=".xlsx" disabled={!!busy} onChange={e=>void select(e.target.files?.[0])}/>
    </label>}
    {busy&&<p role="status">{busy}</p>}
    {unchanged&&<p role="status">文件与当前已确认标准相同，无需再次确认。</p>}
    {error&&<p role="alert">{error}</p>}
    {blocked&&!busy&&<div className="rp-actions">
      <button type="button" className="dw-button" onClick={()=>void readCurrent()}>核对当前版本</button>
    </div>}
    {preview&&<>
      <Summary record={preview} activity={activity}/>
      <div className="rp-actions">
        <button type="button" className="dw-button" disabled={!!busy} onClick={()=>void confirm()}>
          {mode==='SAMPLE'?'模拟确认':'确认'}第 {preview.version} 版复查标准
        </button>
        <button type="button" className="dw-button rp-cancel" disabled={!!busy} onClick={clearPreview}>取消预览</button>
        <span>{current?'确认后将按新版自动比对。':'请核对档期、阶梯和货号数量。'}</span>
      </div>
    </>}
    {editable&&!preview&&!blocked&&<details open={!!activity&&!!buffer?.current}>
      <summary>{platform?'手工填写复查标准':'手工预览草稿（不保存为确认版本）'}</summary>
      {children(activity?buffer??localDraft:undefined,deny,platform&&activity?{
        activity,busy:!!busy,coverage:coverage==='UNCONFIRMED'?undefined:coverage,
        preview:input=>select(undefined,input)
      }:undefined)}
    </details>}
  </>;
}
