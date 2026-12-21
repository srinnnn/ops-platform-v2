import {useEffect, useRef, useState, type FormEvent} from 'react';
import {previewPromotion, type Draft, type Promotion, type PromotionBuffer} from './rapidoPromotionApi';
import './rapido-promotion.css';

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

export default function RapidoPromotion({buffer,revision}:{buffer?:PromotionBuffer;revision:number}) {
  const [fields,setFields]=useState<NonNullable<PromotionBuffer['current']>>(()=>buffer?.current?.revision===revision
    ? buffer.current : {revision,name:'',start:'',end:'',tiers:'',codes:'',kind:'AMOUNT_OFF',scope:''});
  const {kind,scope}=fields;
  const [draft,setDraft]=useState<Draft>();
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const pending=useRef<AbortController|null>(null);
  useEffect(()=>()=>pending.current?.abort(),[]);
  const amount=kind==='AMOUNT_OFF';
  function change(update:Partial<typeof fields>) {
    const next={...fields,...update};
    if (buffer) buffer.current=next;
    setFields(next);
    pending.current?.abort();
    pending.current=null;
    setDraft(undefined);
    setBusy(false);
    setError('');
  }
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!scope || pending.current) return;
    const controller=new AbortController();
    pending.current=controller;
    setBusy(true); setDraft(undefined); setError('');
    try {
      const input:Promotion={
        name:fields.name.trim(), starts_at:beijing(fields.start), ends_at:beijing(fields.end),
        kind,tiers:readTiers(fields.tiers),scope,
        codes:scope==='ALL'?[]:fields.codes.replace(/\r?\n$/,'').split(/,|\r?\n/).map(v=>v.trim()),
      };
      const result=await previewPromotion(input,controller.signal);
      if (!controller.signal.aborted) setDraft(result);
    } catch (err) {
      if (!controller.signal.aborted)
        setError(err instanceof Error && !(err instanceof TypeError) ? err.message : '未能连接预览服务，请重新预览。');
    } finally {
      if (pending.current===controller) {pending.current=null;setBusy(false);}
    }
  }
  return <form className="rp-promotion dw-surface" aria-label="常规促销配置" onSubmit={submit}>
    <div className="rp-fields">
      <label>活动名称<input required name="name" maxLength={160} value={fields.name} onChange={e=>change({name:e.target.value})}/></label>
      <label>优惠方式<select value={kind} onChange={e=>change({kind:e.target.value as Promotion['kind'],tiers:''})}>
        <option value="AMOUNT_OFF">满减</option><option value="QUANTITY_DISCOUNT">满件折</option>
      </select></label>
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
      </div>
    </div>
    <div className="rp-rules">
      <p>活动设为开启，档期内每天全天生效。全体会员参加，可用优惠券。</p>
      <p>不使用积分、现金券、红包和余额，不按商品原价计算。特殊规则需另行核对。</p>
    </div>
    <div className="rp-actions">
      <button type="submit" className="dw-button" disabled={busy}>{busy?'正在核对…':'预览复查标准'}</button>
      <span>仅生成草稿，不会修改商城活动。</span>
    </div>
    {error&&<p role="alert">{error}</p>}
    <div aria-live="polite">{draft&&<DraftResult draft={draft}/>}</div>
  </form>;
}
