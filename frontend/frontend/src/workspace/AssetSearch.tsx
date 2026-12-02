import React, {useEffect, useRef, useState} from 'react';
import {csrfValue} from '../api/http.js';
import type {Application} from './catalog';

export function canSearchAssets(brand:string, app:Application) {
  return Boolean(brand && brand === import.meta.env.VITE_P2_ANTA_BRAND_ID &&
    app.module_id === 'P2' && app.application_id === import.meta.env.VITE_P2_ANTA_APPLICATION_ID &&
    app.actions.includes(import.meta.env.VITE_P2_ANTA_SEARCH_ACTION));
}

type Asset = {filename:string; metadata:{product_id:string; view?:string; brand_code?:string}};
export default function AssetSearch({name}: {name:string}) {
  const [sku,setSku]=useState('');
  const [items,setItems]=useState<Asset[]|null>(null);
  const [message,setMessage]=useState('');
  const [busy,setBusy]=useState(false);
  const request=useRef<AbortController|null>(null);
  useEffect(()=>()=>request.current?.abort(),[]);
  async function submit(event:React.FormEvent) {
    event.preventDefault();
    const query=sku.trim();
    if(!query || busy)return;
    const controller=new AbortController();request.current=controller;
    setBusy(true);setItems(null);setMessage('');
    try {
      const res=await fetch('/workbench/p2/api/vector/search?brand=ANTA',{
        method:'POST',credentials:'same-origin',redirect:'error',cache:'no-store',signal:controller.signal,
        headers:{'Content-Type':'application/json','X-CSRF-Token':csrfValue()},
        body:JSON.stringify({query,top_k:50,exact_product:true})});
      if(res.status===401) window.dispatchEvent(new Event('portal-auth-expired'));
      if([401,403].includes(res.status))throw Error('当前账号没有该品牌的素材查询权限。');
      if(!res.ok || !res.headers.get('content-type')?.includes('application/json'))throw Error('当前环境的素材查询服务暂不可用。');
      const body=await res.json();
      if(!Array.isArray(body.results) || !body.results.every((r:Asset)=>typeof r?.filename==='string' &&
        typeof r.metadata?.product_id==='string' && r.metadata.product_id.toUpperCase()===query.toUpperCase() &&
        (!r.metadata.brand_code || r.metadata.brand_code==='ANTA')))throw Error('查询结果与当前货号或品牌不匹配。');
      if(!controller.signal.aborted)setItems(body.results);
    } catch(e){if(!controller.signal.aborted)setMessage(e instanceof Error?e.message:'查询失败。');}
    finally{if(!controller.signal.aborted)setBusy(false);}
  }
  return <section className="dw-surface dw-config-preview"><h2>{name}</h2>
    <form onSubmit={submit}><label>商品货号<input value={sku} disabled={busy} maxLength={128} onChange={e=>{setSku(e.target.value);setItems(null);setMessage('');}}/></label>
    <button className="dw-button" disabled={busy || !sku.trim()}>{busy?'查询中…':'查询素材'}</button></form>
    {message && <p role="alert">{message}</p>}
    {items && <section aria-label="素材查询结果"><h3>{items.length?'匹配素材 '+items.length+' 项':'未找到该货号的素材'}</h3>
      <ul>{items.map((item,i)=><li key={i}>{item.filename} · {item.metadata.product_id}{item.metadata.view && ' · '+item.metadata.view}</li>)}</ul></section>}
  </section>;
}
