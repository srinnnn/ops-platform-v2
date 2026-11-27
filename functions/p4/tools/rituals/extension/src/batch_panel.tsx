import React, {useEffect, useRef, useState} from 'react';
import {captureBoth, native, type ReviewRow} from './protocol';
import {audited,auditEvent,flushAudit} from './audit';
import type {CollectionChannel} from './collection_progress';
import {CollectionStatus,type CollectionStage,type TimedProgress} from './collection_status';

export type BatchStandard={standard_id:string;content_hash:string;rows:ReviewRow[];page_scope?:string};
type Detail={status:string;complete:boolean;reasons:string[];shop_id:string;shop_name:string;collection_errors:string[];
  matches:{product_id:string;sku_id:string;price_minor:number|null;status:string}[]};
export type BatchRun={run_id:string;standard_id:string;result:{status:string;total:number;counts:Record<string,number>;
  rows:{code:string;name:string;price_minor:number;status:string;channels:Record<string,Detail>}[]}};
export const resultTone=(status:string)=>status==='FAIL'?'result-fail':['INCOMPLETE','NOT_LIVE'].includes(status)?'result-pending':'result-pass';
const labels:Record<string,string>={PASS:'一致',FAIL:'价格不一致',INCOMPLETE:'待处理',NOT_LIVE:'未上架'};
const reasons:Record<string,string>={CHANNEL_NOT_READ:'渠道未读取',SHOP_IDENTITY_UNVERIFIED:'店铺身份未确认',
  CATALOGUE_INCOMPLETE:'目录未完整读取',CAPTURE_EXPIRED:'采集已过期',CODE_SCOPE_NOT_READ:'款号未完整查询',
  DUPLICATE_SKU_EVIDENCE:'SKU证据重复',NOT_LIVE:'未找到销售中SKU',NOT_FOUND:'未找到款号',SKU_FIELDS_INCOMPLETE:'SKU字段缺失'};

export function ResultCards({rows}:{rows:BatchRun['result']['rows']}){
  return <>{rows.map(row=><div className={`doc result-card ${resultTone(row.status)}`} data-code={row.code} key={row.code}>
    <strong>{row.code} · {row.name} · 标准 ¥{(row.price_minor/100).toFixed(2)}</strong>
    <span className={`result-badge ${resultTone(row.status)}`}>{labels[row.status]}</span>
    {Object.entries(row.channels).map(([channel,detail])=><div className={`channel-result ${resultTone(detail.status)}`} key={channel}>
      <p><strong>{channel==='mini_program'?'小程序':'微信小店'}：{labels[detail.status]}</strong> · {detail.shop_name||'店铺待确认'}</p>
      {detail.matches.map(m=><p className={`sku-result ${resultTone(m.status)}`} key={m.product_id+':'+m.sku_id}>
        商品 {m.product_id} / SKU {m.sku_id} · {m.price_minor===null?'缺价格':`¥${(m.price_minor/100).toFixed(2)}`} · 此 SKU {labels[m.status]||m.status}
        {m.status==='FAIL'&&m.price_minor!==null&&<b> · 差额 {m.price_minor>=row.price_minor?'+':''}¥{((m.price_minor-row.price_minor)/100).toFixed(2)}</b>}
      </p>)}
      {(detail.reasons.length>0||detail.collection_errors.length>0)&&<p className="batch-warning">{[...detail.reasons.map(r=>reasons[r]||r),...detail.collection_errors].join('；')}</p>}
    </div>)}
  </div>)}</>;
}

export type BatchDraft={standard_id?:string;run?:BatchRun;at?:number;acknowledged:boolean;inProgress?:boolean};
export function BatchPanel({standard,onRestore,saved,onDraft}:{standard?:BatchStandard;onRestore:()=>Promise<void>;saved?:BatchDraft;onDraft?:(draft:BatchDraft)=>void}){
  const restored=saved?.standard_id===standard?.standard_id?saved:undefined;
  const [busy,setBusy]=useState(false),[message,setMessage]=useState(restored?.inProgress?'上次读取没有完成，请重新读取两渠道价格。':'');
  const [run,setRun]=useState<BatchRun|undefined>(restored?.inProgress?undefined:restored?.run),[at,setAt]=useState<number|undefined>(restored?.at);
  const [acknowledged,setAcknowledged]=useState(restored?.acknowledged??false);
  const [collection,setCollection]=useState<{stage:CollectionStage;startedAt:number;endedAt?:number}>();
  const [channelProgress,setChannelProgress]=useState<Partial<Record<CollectionChannel,TimedProgress>>>({});
  useEffect(()=>{onDraft?.({standard_id:standard?.standard_id,run,at,acknowledged,inProgress:busy});},[standard?.standard_id,run,at,acknowledged,busy,onDraft]);
  const alive=useRef(true);
  useEffect(()=>{alive.current=true;return ()=>{alive.current=false;};},[]);
  async function inspect(){
    if(!standard)return;
    setBusy(true);setRun(undefined);setMessage('正在只读查询两个渠道，商品较多时可能需要数分钟');setAcknowledged(false);
    setCollection({stage:'preparing',startedAt:Date.now()});setChannelProgress({});
    try{
      const captures=await audited('batch.collect',async()=>{
        await auditEvent('batch.collection.started',{object_ids:[standard.standard_id]},{standard_id:standard.standard_id});
        for(const channel of ['mini_program','wechat_shop'])await auditEvent('batch.channel_requested',
          {phase:'requested'},{standard_id:standard.standard_id,channel});
        if(alive.current)setCollection(old=>old&&({...old,stage:'collecting'}));
        const captures=await captureBoth(standard.rows.map(r=>r.code),progress=>{
          if(alive.current)setChannelProgress(old=>({...old,[progress.channel]:{...progress,updatedAt:Date.now()}}));
        });
        if(alive.current)setChannelProgress(old=>({...old,...Object.fromEntries(captures.map(c=>[c.channel,
          {channel:c.channel,phase:c.complete?'done':'error',error:c.complete?undefined:c.errors.join('；'),updatedAt:Date.now()}]))}));
        for(const capture of captures)await auditEvent('batch.channel_collected',
          {phase:capture.complete?'succeeded':'failed',errors:capture.errors,item_count:capture.items.length},
          {standard_id:standard.standard_id,channel:capture.channel,shop_id:capture.shop_id});
        return captures;
      },{}, {standard_id:standard.standard_id});
      if(!alive.current){await auditEvent('batch.collection.cancelled',{reason:'STANDARD_CHANGED'},{standard_id:standard.standard_id});return;}
      setCollection(old=>old&&({...old,stage:'verifying'}));setMessage('后台读取结束，正在比价并写入本机审计…');
      const answer=await native<BatchRun>('inspect_batch',{standard_id:standard.standard_id,captures});
      if(!alive.current)return;
      if(answer.result.status!=='PASS')await auditEvent('notification.shown',{object_ids:[answer.run_id],reason_codes:['BATCH_NOT_PASS']},{run_id:answer.run_id});
      setRun(answer);setAt(Date.now());setMessage('结果和采集快照已写入本机审计');
      setCollection(old=>old&&({...old,stage:'saved',endedAt:Date.now()}));
    }catch(e){
      const detail=e instanceof Error?e.message:'双渠道核验失败';
      if(alive.current){setMessage(detail);setCollection(old=>old&&({...old,stage:'error',endedAt:Date.now()}));}
      await auditEvent('batch.collection.failed',{object_ids:[standard.standard_id],reason_codes:['BATCH_NOT_COMPLETED'],error:detail},{standard_id:standard.standard_id}).catch(()=>{});
    }finally{if(alive.current)setBusy(false);}
  }
  async function acknowledge(){
    if(!run)return;
    try{
      await flushAudit();await audited(acknowledged?'notification.revoke':'notification.acknowledge',async()=>{
        await auditEvent(acknowledged?'notification.revoked':'notification.acknowledged',
          {object_ids:[run.run_id],reason_codes:['BATCH_NOT_PASS'],before:acknowledged,after:!acknowledged},{run_id:run.run_id});
      },{}, {run_id:run.run_id});setAcknowledged(!acknowledged);
    }catch{setMessage('异常确认未成功落盘，请重试');}
  }
  return <section><h2>3 · 整批双渠道核验</h2>
    {!standard?<><p>先按 PDF 页确认整表，或恢复本机最近一次已确认标准后重新取数。</p>
      <button disabled={busy} onClick={()=>{setBusy(true);void onRestore().catch(e=>setMessage(e instanceof Error?e.message:'恢复失败')).finally(()=>setBusy(false));}}>恢复最近已确认标准</button></>
      :<><p>{standard.page_scope||'已确认的 PDF 选页范围'} · 本期 {standard.rows.length} 款 · 标准 {standard.standard_id.slice(0,12)}…</p>
        <div className="codes">{standard.rows.map(r=><div className="code" key={r.code}>{r.code} · ¥{(r.price_minor/100).toFixed(2)} · {r.channels.map(c=>c==='mini_program'?'小程序':'微信小店').join(' / ')}</div>)}</div>
        <p>先在 Chrome 中登录并打开小程序商品库和微信小店商品列表。按款号读取已找到的全部链接；缺失或读取失败列为待处理。</p>
        <button disabled={busy} onClick={()=>void inspect()}>{busy?'正在处理…':'读取双渠道并核验本期全部款号'}</button></>}
    {message&&<p className="inline-message" role="status" style={{whiteSpace:'pre-wrap'}}>{message}</p>}
    {collection&&<CollectionStatus progress={channelProgress} {...collection}/>}
    {run&&<div className="readout"><strong className={`result-summary ${resultTone(run.result.status)}`}>本批适用渠道结论：{labels[run.result.status]} · 一致 {run.result.counts.PASS} / 价格不一致 {run.result.counts.FAIL} / 待处理 {run.result.counts.INCOMPLETE}</strong>
      <p>核验编号 {run.run_id}<br/>采集记录时间 {at?new Date(at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'}):'—'}；结果仅反映本次采集时点。</p>
      {run.result.status!=='PASS'&&<button className="quiet" disabled={busy} onClick={()=>void acknowledge()}>{acknowledged?'已记录看到异常（点击撤销确认）':'我已看到整批异常'}</button>}
      <p><span className="result-badge result-fail">红色：价格不一致</span> <span className="result-badge result-pending">橙色：待处理</span></p>
      <ResultCards rows={run.result.rows}/>
    </div>}
  </section>;
}
