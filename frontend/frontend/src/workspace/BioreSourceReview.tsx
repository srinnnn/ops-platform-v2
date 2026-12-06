import { useEffect, useRef, useState } from 'react';
import { ApiError } from '../api/core';
import { sourcePacket, sourceReport, type ReviewTask, type SourceReport } from '../api/p4';

const findings:Record<string,string>={PASS:'一致',FAIL:'不符',UNKNOWN:'待核对',NOT_APPLICABLE:'不适用'};
const receipts:Record<string,string>={RECEIVED:'已收到，来源未认证',PARTIAL:'已收到部分商品，来源未认证',INVALID:'回执未通过校验',NOT_RECEIVED:'待采集'};
export default function BioreSourceReview({task,canWrite,onDenied}:{
  task:ReviewTask;canWrite:boolean;onDenied:(error:unknown)=>void;
}) {
  const [report,setReport]=useState<SourceReport|null>(null);
  const [file,setFile]=useState<File|null>(null),[busy,setBusy]=useState(false),[message,setMessage]=useState('');
  const active=useRef<AbortController|null>(null);
  useEffect(()=>()=>active.current?.abort(),[]);
  async function act(action:(signal:AbortSignal)=>Promise<void>) {
    if(active.current)return;
    const controller=new AbortController();
    active.current=controller;setBusy(true);setMessage('');
    try{await action(controller.signal);}catch(error){
      if(!controller.signal.aborted){onDenied(error);setMessage(error instanceof ApiError?
        '服务未确认操作，请读取已保存结果后再试。':error instanceof Error?error.message:'资料暂时无法读取。');}
    }finally{if(!controller.signal.aborted){active.current=null;setBusy(false);}}
  }
  return <section className="daily-result" aria-label="商家价格与订单加赠"><h4>商家价格与订单加赠</h4>
    {canWrite && <fieldset className="daily-inputs" disabled={busy}><legend>采集资料</legend>
      <button onClick={()=>void act(async signal=>{
        const packet=await sourcePacket(task,signal);
        if(signal.aborted)return;
        if(packet.pending_sources?.length===0){setMessage('本次采集资料已收齐。');return;}
        if(!packet.entries.length)setMessage('千牛价格已收齐，本次只需补交订单加赠回执。');
        const url=URL.createObjectURL(new Blob([JSON.stringify(packet)],{type:'application/json'}));
        const a=document.createElement('a');a.href=url;a.download='biore-'+task.task_id+'.json';a.click();
        setTimeout(()=>URL.revokeObjectURL(url),1000);
      })}>下载本次采集单</button>
      <label>选择千牛采集文件或已有的订单加赠回执（JSON）<input type="file" accept=".json" onChange={e=>setFile(e.target.files?.[0]??null)}/></label>
      <button disabled={!file} onClick={()=>void act(async signal=>{
        if(!file)return;const result=await sourceReport(task,signal,file);if(!signal.aborted)setReport(result);
      })}>提交回执并核对</button></fieldset>}
    <button disabled={busy} onClick={()=>void act(async signal=>{
      const result=await sourceReport(task,signal);
      if(!signal.aborted){setReport(result);if(!result)setMessage('这项任务还没有已保存的来源复核结果。');}
    })}>读取已保存结果</button>
    {message && <p role="status">{message}</p>}
    {report && <><p>千牛商家价格 · {receipts[report.sources.merchant]??'待核对'}　订单加赠 · {receipts[report.sources.oms]??'待核对'}</p>
      {Boolean(report.retained_originals?.length) && <p role="status">以下重采资料与已收原件不一致，工作台保留了原件：{report.retained_originals?.map(r=>r.source==='merchant'?'商品 '+r.item_id:'订单加赠').join('、')}。</p>}
      <p>下列数值来自员工提交的资料，正式复查仍待来源确认。</p>
      <ul>{[...report.report.results,...(report.report.gift_rule_results??[])].map((r,i)=><li key={i}>
        {r.item_id??'订单加赠'} {r.sku_id??''} · {r.module==='gift'?'固定赠品':r.module==='price'?'商家价格':'订单规则'} · {findings[r.status]??'待核对'}{r.reason?' — '+r.reason:''}
      </li>)}</ul><p>固定赠品、优惠券及券量仍需相应来源的回执。</p></>}
  </section>;
}
