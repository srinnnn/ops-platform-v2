import {useEffect, useRef, useState, type FormEvent} from 'react';
import {Link} from 'react-router-dom';
import {previewPromotion, PreviewAccessDenied, rapidoBrand, type Draft, type Promotion, type PromotionBuffer} from './rapidoPromotionApi';
import {configurationText,confirmVersion,localTime,optionKey,readVersion,versions,UncertainConfirmation,type Version} from './rapidoVersions';
import './rapido-promotion.css';
import RapidoStandard, {StandardSettings} from './RapidoStandard';
import type {PlatformAccess} from './rapidoPlatform';
import type {ManualEntry} from './RapidoStandard';
import type {StandardMode} from './rapidoStandardApi';

function beijing(value:string) {
  return value.replace(/\.0+$/,'')+(value.length===16?':00':'')+'+08:00';
}

function readTiers(text:string) {
  return text.replace(/\r?\n$/,'').split(/\r?\n/).map((row,index)=>{
    const pair=row.includes('\t') ? row.split('\t') : row.trim().split(/ +/);
    if (pair.length!==2 || !pair.every(cell=>cell.trim()))
      throw new Error('第 '+(index+1)+' 档请填写门槛和优惠两个数，用空格或制表符分开。');
    return {threshold:pair[0].trim(),value:pair[1].trim()};
  });
}

function DraftResult({draft}:{draft:Draft}) {
  const s=draft.standard;
  const amount=s.kind==='AMOUNT_OFF';
  const time=(v:string)=>v.slice(0,19).replace('T',' ');
  return <section className="rp-result" aria-label="复查标准草稿">
    <h4>{s.name} · 复查标准草稿</h4>
    <p>{time(s.starts_at)} 至 {time(s.ends_at)}（北京时间）</p>
    <p>{s.tiers.map(row=>amount ? '满 '+row.threshold+' 元减 '+row.value+' 元' :
      '满 '+row.threshold+' 件打 '+row.value+' 折').join('，')}</p>
    {s.scope==='ALL' ? <p>全部商品参加</p> :
      <details><summary>已指定 {s.codes.length} 个货号</summary><p>{s.codes.join('，')}</p></details>}
    <p>仅供核对，未保存或发布。关闭页面后草稿不保留。</p>
  </section>;
}

type Inputs=NonNullable<PromotionBuffer['current']>;
const blank=(revision:number):Inputs=>({revision,name:'',start:'',end:'',tiers:'',codes:'',kind:'AMOUNT_OFF',scope:''});
type ManualProps={buffer?:PromotionBuffer;revision:number;simulation?:boolean};

export default function RapidoPromotion({standardMode,live,access,...props}:ManualProps & {access?:PlatformAccess;standardMode?:StandardMode;live?:boolean}) {
  return standardMode
    ? <RapidoStandard access={access} mode={standardMode} live={live} buffer={props.buffer}>
        {(scopedDraft,onDenied,entry)=><ManualPromotion {...props} entry={entry} buffer={scopedDraft??props.buffer} onDenied={onDenied}/>}
      </RapidoStandard>
    : <ManualPromotion {...props}/>;
}

function ManualPromotion({buffer,revision,simulation=false,onDenied,entry}:ManualProps & {entry?:ManualEntry;onDenied?:(reason:string)=>void}) {
  const [fields,setFields]=useState<Inputs>(()=>{
    const initial=buffer?.current?.revision===revision ? buffer.current : blank(revision);
    return entry?{...initial,name:entry.activity.name,kind:entry.activity.kind,coverage:entry.coverage??initial.coverage}:initial;
  });
  const {kind,scope}=fields;
  const [draft,setDraft]=useState<Draft>();
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [saving,setSaving]=useState(false);
  const [records,setRecords]=useState<Version[]>([]);
  const [saved,setSaved]=useState<Version>();
  const [formKey,setFormKey]=useState(0);
  const [loading,setLoading]=useState(simulation);
  const [reload,setReload]=useState(0);
  const [unavailable,setUnavailable]=useState(false);
  const latest=records.filter((r,i)=>records.findIndex(o=>o.activity_id===r.activity_id)===i);
  const stale=!!(simulation&&fields.base&&!latest.some(r=>optionKey(r)===optionKey(fields.base!)));
  const pending=useRef<AbortController|null>(null);
  function reportError(e:unknown){
    if(e instanceof PreviewAccessDenied){
      if(buffer)buffer.current=undefined;
      if(onDenied)return onDenied(e.message);
      setFields(blank(revision));setFormKey(n=>n+1);
      setRecords([]);setSaved(undefined);setDraft(undefined);setUnavailable(simulation);
    }
    setError(e instanceof Error && !(e instanceof TypeError) ? e.message : '未能连接预览服务，请重新预览。');
  }
  useEffect(()=>()=>pending.current?.abort(),[]);
  useEffect(()=>{
    if(!simulation)return;
    const c=new AbortController();
    setLoading(true);
    versions(c.signal).then(async list=>{
      if(c.signal.aborted)return;
      setRecords(list);
      setError('');
      const ref=fields.confirming;
      if(ref){
        const row=list.find(r=>optionKey(r)===optionKey(ref));
        if(!row){
          setError('尚未查到本次确认记录。重新预览后仍沿用原活动编号。');
        }else if(row.standard_sha256!==ref.standard_sha256){
          setError('该版本已确认了不同的内容，请重新选择活动。');
        }else{
          const result=await readVersion(ref,c.signal);
          if(c.signal.aborted)return;
          showSaved(result);
        }
      }
      setUnavailable(false);
    })
      .catch(e=>{if(!c.signal.aborted){reportError(e);setUnavailable(true);}})
      .finally(()=>{if(!c.signal.aborted)setLoading(false);});
    return ()=>c.abort();
  },[simulation,reload]);
  function showSaved(result:Version){
    const next={...fields,confirming:undefined,base:{activity_id:result.activity_id,version:result.version}};
    if(buffer)buffer.current=next;
    setFields(next);setSaved(result);setDraft(undefined);setError('');
  }
  const amount=kind==='AMOUNT_OFF';
  function change(update:Partial<typeof fields>) {
    const next={...fields,...update};
    if (buffer) buffer.current=next;
    setFields(next);
    setSaved(undefined);
    pending.current?.abort();
    pending.current=null;
    setDraft(undefined);
    setBusy(false);
    setError('');
  }
  async function selectVersion(value:string){
    const item=records.find(v=>optionKey(v)===value);
    const c=new AbortController();
    pending.current?.abort();
    pending.current=c;
    setDraft(undefined);setSaved(undefined);setError('');setLoading(true);
    try {
      const next=blank(revision);
      if(item){
        const {standard:s}=await readVersion(item,c.signal);
        if(c.signal.aborted)return;
        Object.assign(next,{base:{activity_id:item.activity_id,version:item.version},name:s.name,kind:s.kind,
          start:s.starts_at.slice(0,19),end:s.ends_at.slice(0,19),scope:s.scope,codes:s.codes.join('\n'),
          tiers:s.tiers.map(t=>t.threshold+' '+t.value).join('\n')});
      }
      if(buffer)buffer.current=next;
      setFields(next);setFormKey(n=>n+1);
    }catch(e){if(!c.signal.aborted)reportError(e);}
    finally{if(pending.current===c){pending.current=null;setLoading(false);}}
  }
  async function confirm(){
    if(!draft||pending.current||!simulation||loading||unavailable||stale)return;
    const c=new AbortController();
    pending.current=c;setSaving(true);setError('');
    try {
      const v={activity_id:fields.base?.activity_id??fields.confirming?.activity_id??crypto.randomUUID().replaceAll('-',''),
        version:(fields.base?.version??0)+1,
        standard_sha256:draft.standard_sha256};
      const queued={...fields,confirming:v};
      if(buffer)buffer.current=queued;
      setFields(queued);
      const result=await confirmVersion(v,draft,c.signal);
      if(c.signal.aborted)return;
      showSaved(result);
      setRecords(all=>[result,...all.filter(r=>optionKey(r)!==optionKey(v))]);
    }catch(e){
      if(!c.signal.aborted){
        reportError(e);setDraft(undefined);
        if(e instanceof UncertainConfirmation){setLoading(true);setReload(n=>n+1);}
      }
    }
    finally{if(pending.current===c){pending.current=null;setSaving(false);}}
  }
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (unavailable){setReload(n=>n+1);return;}
    if (!scope || pending.current || loading || saved || stale) return;
    const controller=new AbortController();
    pending.current=controller;
    setBusy(true); setDraft(undefined); setError('');
    try {
      const input:Promotion={
        name:fields.name.trim(), starts_at:beijing(fields.start), ends_at:beijing(fields.end),
        kind,tiers:readTiers(fields.tiers),scope,
        codes:scope==='ALL'?[]:fields.codes.replace(/\r?\n$/,'').split(/,|\r?\n/).map(v=>v.trim()),
      };
      if(entry){
        if(!fields.coverage||!fields.exclusion)throw new Error('请按定稿填写适用品牌和排除范围。');
        const excluded_codes=fields.exclusion==='LIST'?(fields.excluded??'').trim().split(/,|\r?\n/).map(v=>v.trim()):[];
        return await entry.preview({standard:input,coverage:fields.coverage,exclusion:fields.exclusion,excluded_codes});
      }
      const result=await previewPromotion(input,controller.signal);
      if (!controller.signal.aborted) setDraft(result);
    } catch (err) {
      if(!controller.signal.aborted)reportError(err);
    } finally {
      if (pending.current===controller) {pending.current=null;setBusy(false);}
    }
  }
  return <form className="rp-promotion dw-surface" aria-label="常规促销配置" onSubmit={submit}>
    {simulation&&<>
      <p className="rp-note">本地模拟 · 仅使用测试数据。确认后在模拟商城配置并读回，不影响真实活动。</p>
      {(records.length>0||fields.base)&&<label>配置对象<select disabled={saving||loading||busy||unavailable} value={fields.base?optionKey(fields.base):''}
        onChange={e=>void selectVersion(e.target.value)}>
        <option value="">新建活动</option>
        {stale&&fields.base&&<option value={optionKey(fields.base)} disabled>原版已变化，请重新选择活动</option>}
        {latest.map(r=>
          <option key={optionKey(r)} value={optionKey(r)}>{r.name} · 第 {r.version} 版 · {localTime(r.confirmed_at)}</option>)}
      </select></label>}
    </>}
    <fieldset className="rp-fields" key={formKey} disabled={loading||saving||unavailable||stale||entry?.busy}>
      <label>活动名称<input readOnly={!!entry} required name="name" maxLength={160} value={fields.name} onChange={e=>change({name:e.target.value})}/></label>
      <label>优惠方式<select disabled={!!entry} value={kind} onChange={e=>change({kind:e.target.value as Promotion['kind'],tiers:''})}>
        <option value="AMOUNT_OFF">满减</option><option value="QUANTITY_DISCOUNT">满件折</option>
      </select></label>
      {entry&&<label>适用品牌<select required disabled={!!entry.coverage} value={fields.coverage??''}
          onChange={e=>change({coverage:e.target.value as Inputs['coverage']})}>
        <option disabled value="">请按定稿选择</option>
        <option value="RAPIDO">仅 RAPIDO</option><option value="RAPIDO_BEANPOLE">RAPIDO 与 BEANPOLE 共用</option>
      </select></label>}
      <label>开始时间（北京时间）<input type="datetime-local" name="start" step="1" required defaultValue={fields.start} onInput={e=>change({start:e.currentTarget.value})}/></label>
      <label>结束时间（北京时间）<input type="datetime-local" name="end" step="1" required defaultValue={fields.end} onInput={e=>change({end:e.currentTarget.value})}/></label>
      <label>{amount?'门槛金额和减免金额（元）':'门槛件数和折扣（折）'}
        <textarea name="tiers" value={fields.tiers} onChange={e=>change({tiers:e.target.value})} required rows={4} placeholder={amount?'300 40\n600 80':'2 8.5\n3 8'} aria-describedby="rp-tier-help"/>
        <small id="rp-tier-help">每档一行，两个数用空格分开，也可直接粘贴表格的两列。</small>
      </label>
      <div className="rp-scope">
        <label>参与商品<select required value={scope} onChange={e=>change({scope:e.target.value as Promotion['scope'],codes:''})}>
          <option disabled value="">请选择商品范围</option><option value="ALL">全部商品</option><option value="SELECTED">指定货号</option>
        </select></label>
        {scope==='SELECTED'&&<label>参加活动的货号<textarea name="codes" value={fields.codes} onChange={e=>change({codes:e.target.value})} rows={3} required placeholder="用英文逗号分隔，或每行一个货号"/></label>}
        {entry&&<>
          <label>排除范围<select required value={fields.exclusion??''}
            onChange={e=>change({exclusion:e.target.value as Inputs['exclusion'],excluded:''})}>
            <option disabled value="">请按定稿选择</option>
            <option value="UNKNOWN">尚未核实</option><option value="NONE">无排除</option><option value="LIST">指定排除货号</option>
          </select></label>
          {fields.exclusion==='LIST'&&<label>排除的货号<textarea name="excluded" required rows={3} value={fields.excluded??''}
            onChange={e=>change({excluded:e.target.value})} placeholder="用英文逗号分隔，或每行一个货号"/></label>}
        </>}
        {simulation&&scope==='SELECTED'&&<small>可用测试货号为 0012、A010、AB123、B009 和 S00001 至 S12000。</small>}
      </div>
    </fieldset>
    <StandardSettings/>
    {!saved&&!(simulation&&draft)&&<div className="rp-actions">
      <button type="submit" className="dw-button" disabled={busy||entry?.busy||loading||(stale&&!unavailable)}>{loading?'正在读取…':unavailable?'重新读取版本':busy?'正在核对…':'预览复查标准'}</button>
      <span>仅生成草稿，不会修改商城活动。</span>
    </div>}
    {error&&<p role="alert">{error}</p>}
    <div aria-live="polite">{draft&&<DraftResult draft={draft}/>}</div>
    {simulation&&draft&&<div className="rp-actions">
      <button type="button" className="dw-button" disabled={saving} onClick={()=>void confirm()}>
        {saving?'正在确认并读回…':'确认第 '+((fields.base?.version??0)+1)+' 版并模拟配置'}
      </button>
      <span>确认版本仅在本次本地服务运行期间保留。</span>
    </div>}
    {simulation&&saved&&<section className="rp-result" role="status">
      <h4>{saved.name} · 第 {saved.version} 版已确认</h4>
      <p>{configurationText[saved.configuration]}</p>
      <Link to={'/workspace/workbench-p4?brand_id='+rapidoBrand+'&promotion='+optionKey(saved)}>到复查工作台核对第 {saved.version} 版</Link>
    </section>}
  </form>;
}
