import React, { useEffect, useRef, useState } from 'react';
import { csrfValue } from '../api/http.js';
import type { Application } from './catalog';

const bape = 'b3fcfcc319ba669fae2a92780cc62601';
const sortBrands = ['e4df136a99874a164cf5910e8f8921c9','ac21743329a6a4f80f7be4438c19c5ef'];
export function configRoute(brand: string, app: Application) {
  if (app.module_id !== 'P3' || !app.actions.includes('view')) return null;
  if (brand === bape && app.application_id === 'p3-bape-price-adjustment') return 'bape-price-previews';
  if (sortBrands.includes(brand) && app.application_id === 'p3-anf-hco-new-product-sort') return 'anf-hco-sort-previews';
  return null;
}

type Row = Record<string, unknown>;
type Result = { status: string; rows?: Row[]; groups?: Row[]; issues: Row[] };
function sample(brand: string) {
  const observed_at = new Date().toISOString().slice(0,10)+'T00:00:00+08:00';
  if (brand === bape) return {
    mode:'DIRECT', grain:'PLU', targets:[{source_row:2,code:'EXAMPLECODE01',target_price:'10.00'}],
    snapshot:{brand_id:brand,observed_at,prices:[{product_code:'EXAMPLECODE01',sku_code:'EXAMPLECODE01RED',
      product_id:'example-product',sku_id:'example-red',sale_price:'10.01',tag_price:'20.00',sku_status:'启用中',price_type:'标准价格'}]},
  };
  return {listing_date:observed_at.slice(0,10),groups:[{category:'女上',snapshot:{brand_id:brand,observed_at,
    rule_code:'example-rule',published:true,order:['OLD-A','NEW-WHITE']},
    new_products:[{code:'NEW-WHITE',source_row:2,grade:'WHITE'}]}]};
}

export default function ConfigPreview({brand,app}: {brand:string; app:Application}) {
  const [input,setInput] = useState('');
  const [result,setResult] = useState<Result|null>(null);
  const [message,setMessage] = useState('');
  const [busy,setBusy] = useState(false);
  const request = useRef<AbortController|null>(null);
  useEffect(()=>()=>request.current?.abort(),[]);
  function edit(value:string) {setInput(value);setResult(null);setMessage('');}
  const route=configRoute(brand,app);
  async function preview() {
    if (!route || busy) return;
    setResult(null);setMessage('');
    if (new Blob([input]).size>2*1024*1024) {setMessage('配置快照超过 2 MiB。');return;}
    try { JSON.parse(input); } catch { setMessage('请检查配置快照的 JSON 格式。');return; }
    const controller=new AbortController();request.current=controller;setBusy(true);
    try {
      const response=await fetch('/api/p3/v1/brands/'+brand+'/'+route,{method:'POST',credentials:'same-origin',
        cache:'no-store',redirect:'error',signal:controller.signal,
        headers:{'Content-Type':'application/json','X-CSRF-Token':csrfValue()},body:input});
      if (response.status===401) window.dispatchEvent(new Event('portal-auth-expired'));
      if ([401,403].includes(response.status)) throw Error('当前账号无法预览该品牌配置，请核对登录和授权。');
      if (response.status>=500 || response.status===404) throw Error('当前环境的配置预览服务不可用。');
      const data=await response.json();
      if (!response.ok) throw Error('请核对配置快照中的字段：'+(data.error?.field || data.error?.code || '输入无效'));
      if (data.brand_id!==brand || data.application_id!==app.application_id || data.writes_performed!==0 ||
          data.source!=='SUPPLIED_SNAPSHOT' || !['PREVIEW_READY','NEEDS_INPUT'].includes(data.status) ||
          !Array.isArray(data.issues) || !Array.isArray(brand===bape?data.rows:data.groups)) throw Error('返回的预览与当前品牌或应用不匹配。');
      if (!controller.signal.aborted) setResult(data);
    } catch (error) { if (!controller.signal.aborted) setMessage(error instanceof Error?error.message:'预览读取失败。'); }
    finally {if (!controller.signal.aborted) setBusy(false);}
  }
  return <section className="dw-surface dw-config-preview">
    <h2>{app.name}</h2>
    <p>核对本次快照的差异，线上配置保持原值。</p>
    <label>配置快照（JSON）<textarea disabled={busy} value={input} onChange={e=>edit(e.target.value)} rows={8}/></label>
    <div><button className="dw-button" disabled={busy} onClick={()=>edit(JSON.stringify(sample(brand),null,2))}>载入合成样例</button>
    <button className="dw-button" disabled={busy || !input.trim()} onClick={preview}>{busy?'正在预览…':'预览差异'}</button></div>
    {message && <p role="alert">{message}</p>}
    {result && <section aria-label="配置预览结果"><h3>{result.status==='PREVIEW_READY'?'预览完成':'有项目需要核对'}</h3>
      {result.rows?.map((r,i)=><p key={i}>SKU {String(r.sku_code)} · 当前价 {String(r.current_price)} → 目标价 {String(r.target_price)} · 差额 {String(r.difference)}</p>)}
      {result.groups?.map((r,i)=><p key={i}>{String(r.category)} · 当前顺序 {Array.isArray(r.before_order)?r.before_order.join('、'):'待确认'} → 预览顺序 {Array.isArray(r.proposed_order)?r.proposed_order.join('、'):'待确认'}</p>)}
      {result.issues.map((r,i)=><p key={i}>{String(r.code ?? r.category ?? r.source_row ?? '')} · {String(r.reason)}</p>)}
    </section>}
  </section>;
}
