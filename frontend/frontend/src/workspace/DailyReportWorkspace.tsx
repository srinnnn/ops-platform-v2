import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiError } from '../api/core';
import { checkedReport, dailyBrands, dailyRequest, reportSubmission, states } from './dailyReport';
import type { DailyReport } from './dailyReport';

function PeriodFiles({prior = false}: {prior?:boolean}) {
  const period = prior ? 'prior' : 'current';
  return <fieldset className="daily-period">
    <legend>{prior ? '去年同期原表' : '本期原表'}</legend>
    <label>流量原表<input name={period+'-traffic'} type="file" accept=".xlsx" multiple required/></label>
    <label>流量表的工作表名<input name={period+'-sheet'} defaultValue="流量" maxLength={31} required/></label>
    <label>订单原表<input name={period+'-orders'} type="file" accept=".xlsx" required/></label>
    <label>退款原表{prior && '（选填）'}<input name={period+'-refunds'} type="file" accept=".xlsx" multiple required={!prior}/></label>
    <label>退款导出时间（北京时间）<input name={period+'-cutoff'} type="datetime-local" required={!prior}/></label>
    {!prior && <small>当天无退款时，请上传保留表头的空退款表。</small>}
  </fieldset>;
}

export default function DailyReportWorkspace({brandId, actions, onDenied}: {brandId:string; actions:string[]; onDenied:(error:unknown)=>void}) {
  const brand = dailyBrands[brandId], store = brand + '微信小程序旗舰店';
  const canSubmit = actions.includes('execute') && actions.includes('file.upload');
  const canRead = actions.includes('view');
  const [compare,setCompare] = useState(false);
  const [revision,refresh] = useState(0);
  const [history,setHistory] = useState<DailyReport[] | null>(null);
  const [readError,setReadError] = useState('');
  const [result,setResult] = useState<DailyReport | null>(null);
  const [error,setError] = useState('');
  const [busy,setBusy] = useState('');
  const operation = useRef<AbortController | null>(null);
  const key = useRef('');
  useEffect(() => () => operation.current?.abort(), []);
  useEffect(() => {
    if (!canRead) return;
    const controller = new AbortController();
    setReadError(''); setHistory(null);
    dailyRequest(brandId,'',controller.signal).then(response => response.json()).then(data => {
      if (!Array.isArray(data?.items)) throw new Error('最近日报格式有误，请重新读取。');
      const reports = data.items.map((row:DailyReport) => checkedReport(row, brand));
      if (!controller.signal.aborted) setHistory(reports);
    }).catch(e => {
      if (!controller.signal.aborted) { onDenied(e); setReadError(e instanceof Error ? e.message : '暂时无法读取最近日报。'); }
    });
    return () => controller.abort();
  },[brand,brandId,canRead,revision,onDenied]);
  async function perform(label:string, action:(signal:AbortSignal)=>Promise<void>) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller; setBusy(label); setError('');
    try { await action(controller.signal); }
    catch(e) {
      if (!controller.signal.aborted) {
        if (e instanceof ApiError) onDenied(e);
        setError(e instanceof TypeError ? '连接中断。请先核对最近日报，原文件已保留。' : e instanceof Error ? e.message : '操作未完成。');
        if (canRead) refresh(n => n+1);
      }
    } finally { if (!controller.signal.aborted) { operation.current=null; setBusy(''); } }
  }
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    void perform('正在生成日报',async signal => {
      const body = reportSubmission(form,store);
      key.current ||= crypto.randomUUID();
      const response = await dailyRequest(brandId,'',signal,{form:body,key:key.current});
      const row = checkedReport(await response.json(),brand);
      if (signal.aborted) return;
      setResult(row); refresh(n => n+1);
    });
  }
  function resume(row:DailyReport) {
    void perform('正在恢复日报',async signal => {
      const response = await dailyRequest(brandId,'/'+encodeURIComponent(row.task_id)+'/resume',signal,{});
      const updated = checkedReport(await response.json(),brand);
      if (updated.task_id !== row.task_id) throw new Error('恢复结果与所选日报不符，请重新读取。');
      if (!signal.aborted) { setResult(updated); refresh(n => n+1); }
    });
  }
  function download(row:DailyReport) {
    void perform('正在获取日报文件',async signal => {
      const path = '/'+encodeURIComponent(row.task_id)+'/result';
      const auth = await dailyRequest(brandId,path+'/access-authorizations',signal,{});
      const {authorization_id:id} = await auth.json();
      if (typeof id !== 'string' || !/^[\w.-]{1,192}$/.test(id)) throw new Error('文件授权无效，请重新获取。');
      const response = await dailyRequest(brandId,path+'?'+new URLSearchParams({authorization_id:id}),signal);
      const content = await response.blob();
      if (signal.aborted) return;
      const url = URL.createObjectURL(content);
      const link = document.createElement('a');
      link.href = url; link.download = brand+'-'+row.report_date+'-日报.txt'; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  }
  return <section className="daily-workspace" aria-label="每日报数">
    <h3>每日报数</h3>
    {canSubmit && <form onSubmit={submit} onChange={()=>{key.current='';setError('');}}>
      <fieldset className="daily-inputs" disabled={!!busy}><legend>生成店铺日报</legend>
        <label>报数日期<input type="date" name="report_date" required/></label>
        <PeriodFiles/>
        <label className="daily-option"><input type="checkbox" name="compare" checked={compare} onChange={e=>setCompare(e.target.checked)}/>加入去年同期对照</label>
        {compare && <><label>同期对比日（选填）<input type="date" name="comparison_date"/></label><PeriodFiles prior/></>}
        <label className="daily-option"><input type="checkbox" name="confirmed" required/>确认原表属于{store}，订单和退款范围完整</label>
        <button className="daily-primary" type="submit">生成日报</button>
      </fieldset>
    </form>}
    {!canSubmit && canRead && <p>你可以查看这个店铺的日报记录。</p>}
    {!canSubmit && !canRead && <p>当前分配的操作不足以生成或查看日报。</p>}
    {busy && <p role="status">{busy}…</p>}
    {error && <p role="alert" className="portal-load-error">{error}</p>}
    {result && <section className="daily-result" aria-label="日报结果" aria-live="polite">
      <h4>{result.report_date} 日报 · {states[result.state]}</h4>
      {result.error && <p>{result.error}</p>}{result.prior_error && <p>{result.prior_error}</p>}
      {result.report_text && <pre>{result.report_text}</pre>}
      {result.archive_status === 'PENDING' && <p>文件待归档。{canSubmit && <button disabled={!!busy} onClick={()=>resume(result)}>恢复此日报</button>}</p>}
      {result.archive_status === 'ARCHIVED' && actions.includes('file.download') &&
        <button disabled={!!busy} onClick={()=>download(result)}>下载日报文本</button>}
    </section>}
    {canRead && <section className="daily-history" aria-label="最近日报">
      <header><h4>最近日报</h4><button type="button" onClick={()=>refresh(n=>n+1)}>重新读取</button></header>
      {readError ? <p role="alert">{readError}</p> : !history ? <p role="status">正在读取日报…</p>
        : !history.length ? <p>你在这个店铺还没有日报记录。</p> : <ul>{history.map(row=>
          <li key={row.task_id}><button type="button" disabled={!!busy} onClick={()=>setResult(row)}>{row.report_date} 日报 · {states[row.state]}</button></li>
        )}</ul>}
    </section>}
  </section>;
}
