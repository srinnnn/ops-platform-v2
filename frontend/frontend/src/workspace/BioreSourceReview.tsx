import { useLayoutEffect, useRef, useState } from 'react';
import { ApiError } from '../api/core';
import { BioreSourceRejected, sourcePacket, sourceReport, type ReviewTask, type SourceReport } from '../api/p4';
import { checkSubmission, readSubmission, savedSubmission, submissionKey } from './bioreSourceSubmission';

const findings:Record<string,string>={PASS:'一致',FAIL:'不符',UNKNOWN:'待核对',NOT_APPLICABLE:'不适用'};
const receipts:Record<string,string>={RECEIVED:'已收到，来源未认证',PARTIAL:'已收到部分商品，来源未认证',INVALID:'回执未通过校验',NOT_RECEIVED:'待采集'};
const storageError = '无法核对本机提交记录，已暂停上传。请允许浏览器保存网站数据后重新打开任务。';

export default function BioreSourceReview({task,canWrite,onDenied}:{
  task:ReviewTask;canWrite:boolean;onDenied:(error:unknown)=>void;
}) {
  const key = submissionKey(task);
  const [report, setReport] = useState<SourceReport | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [collected, setCollected] = useState(false);
  const [pending, setPending] = useState(() => {
    try { return localStorage.getItem(key); } catch { return storageError; }
  });
  const input = useRef<HTMLInputElement>(null);
  const active = useRef<AbortController | null>(null);

  function clearFile() {
    setFile(null);
    if (input.current) input.current.value = '';
  }

  useLayoutEffect(() => {
    function sync() {
      try { setPending(localStorage.getItem(key)); } catch { setPending(storageError); }
    }
    sync();
    if (!canWrite) clearFile();
    setMessage('');
    setBusy(false);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener('storage', sync);
      active.current?.abort();
      active.current = null;
    };
  }, [key, canWrite]);

  function changePending(expected: string | null, next: string | null) {
    try {
      const current = localStorage.getItem(key);
      if (current !== expected) {
        setPending(current);
        return false;
      }
      if (next === null) localStorage.removeItem(key);
      else localStorage.setItem(key, next);
      setPending(next);
      return true;
    } catch {
      setPending(storageError);
      return false;
    }
  }

  async function act(progress: string, action: (signal: AbortSignal) => Promise<void>) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setMessage(progress);
    try {
      await action(controller.signal);
    } catch (error) {
      if (controller.signal.aborted) return;
      onDenied(error);
      setMessage(error instanceof ApiError || error instanceof TypeError || error instanceof DOMException ||
        error instanceof SyntaxError || !(error instanceof Error)
        ? '暂时无法核对资料，请稍后再读取已保存结果。' : error.message);
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
      }
    }
  }

  async function readSaved(signal: AbortSignal) {
    setReport(null);
    const saved = await sourceReport(task, signal);
    if (signal.aborted) return;
    setReport(saved);
    setMessage(saved ? '以下是本任务已保存的累计结果。' : '暂未查到已保存的来源复核结果。');
  }

  async function download(signal: AbortSignal) {
    const packet = await sourcePacket(task, signal);
    if (signal.aborted) return;
    // A cumulative report cannot identify a lost upload. A fresh list can only authorize disjoint work.
    if (pending !== null) {
      const { noneRequested } = await checkSubmission(key, packet, savedSubmission(pending));
      if (signal.aborted) return;
      if (!noneRequested) {
        setMessage('暂时无法排除重复提交，已暂停补交。请稍后重新下载采集单，仍无法核实时请联系管理员。');
        return;
      }
      if (!changePending(pending, null)) {
        setMessage('本机提交记录有变化，请重新核对采集单。');
        return;
      }
    }
    clearFile();
    const complete = packet.pending_sources?.length === 0;
    setCollected(complete);
    if (complete) {
      setMessage('本次采集单已无待补项目。请读取已保存结果核对资料。');
      return;
    }
    setMessage(!packet.entries.length ? '仅需补交订单加赠回执。' : '请按本次采集单提交仍缺少的项目。');
    const url = URL.createObjectURL(new Blob([JSON.stringify(packet)], {type:'application/json'}));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'biore-' + task.task_id + '.json';
    a.click();
    window.setTimeout(URL.revokeObjectURL.bind(URL, url), 1000);
  }

  async function submit(signal: AbortSignal) {
    if (!file || !canWrite || collected || pending !== null) return;
    const submission = await readSubmission(task, file);
    if (signal.aborted) return;
    const packet = await sourcePacket(task, signal);
    if (signal.aborted) return;
    const { allRequested } = await checkSubmission(key, packet, submission);
    if (signal.aborted) return;
    if (!allRequested) {
      clearFile();
      setMessage('回执包含不在待采集清单内的项目，未提交。请重新下载采集单。');
      return;
    }
    const marker = JSON.stringify(submission);
    if (!changePending(null, marker)) {
      setMessage('未上传回执，请先核对本机提交记录。');
      return;
    }
    clearFile();
    setReport(null);
    setMessage('正在提交回执并核对…');
    let result: SourceReport | null;
    try {
      result = await sourceReport(task, signal, file);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof BioreSourceRejected ||
          (error instanceof ApiError && error.status >= 400 && error.outcome === 'NOT_APPLIED')) {
        changePending(marker, null);
        if (error instanceof ApiError) {
          onDenied(error);
          setMessage('回执未提交，请核对任务权限和采集文件后重新选择。');
          return;
        }
        throw error;
      }
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
        onDenied(error);
        setMessage('暂时无法访问本任务，请核对账号和任务权限后读取已保存结果。');
        return;
      }
      setMessage('本次提交结果待确认，正在读取已保存结果…');
      await readSaved(signal);
      return;
    }
    if (signal.aborted) return;
    if (!result?.request_id) {
      setReport(result);
      setMessage('服务未返回采集批次，以下仅展示本任务已保存的累计结果。');
      return;
    }
    if (result.request_id !== submission.batch) {
      setMessage('返回的采集批次不符，正在读取已保存结果…');
      await readSaved(signal);
      return;
    }
    changePending(marker, null);
    setReport(result);
    setMessage('已收到本次核对结果，请查看各项资料的接收情况。');
  }

  const blocked = pending !== null || collected;
  return <section className="daily-result" aria-label="商家价格与订单加赠"><h4>商家价格与订单加赠</h4>
    {canWrite && <fieldset className="daily-inputs" disabled={busy}><legend>采集资料</legend>
      <button type="button" disabled={pending === storageError} onClick={() => void act('正在核对待采集项目…', download)}>下载本次采集单</button>
      <label>选择千牛采集文件或已有的订单加赠回执（JSON）
        <input disabled={blocked} ref={input} type="file" accept=".json" onChange={e=>setFile(e.target.files?.[0]??null)}/>
      </label>
      <button type="button" disabled={!file || blocked} onClick={() => void act('正在核对回执和采集单…', submit)}>提交回执并核对</button>
    </fieldset>}
    <button type="button" disabled={busy} onClick={() => void act('正在读取已保存结果…', readSaved)}>读取已保存结果</button>
    {pending !== null && !busy && <p role="alert">{pending === storageError ? storageError :
      '本次提交结果待确认。累计结果可能不含本次回执，请勿重复提交。' +
      (canWrite ? '请下载本次采集单核对可补交的项目。' : '请读取已保存结果。')}</p>}
    {message && <p role="status">{message}</p>}
    {report && <><p>千牛商家价格 · {receipts[report.sources.merchant]??'待核对'}　订单加赠 · {receipts[report.sources.oms]??'待核对'}</p>
      {Boolean(report.retained_originals?.length) && <p role="status">以下重采资料与已收原件不一致，工作台保留了原件：{report.retained_originals?.map(r=>r.source==='merchant'?'商品 '+r.item_id:'订单加赠').join('、')}。</p>}
      <p>下列数值来自员工提交的资料，正式复查仍待来源确认。</p>
      <ul>{[...report.report.results,...(report.report.gift_rule_results??[])].map((r,i)=><li key={i}>
        {r.item_id??'订单加赠'} {r.sku_id??''} · {r.module==='gift'?'固定赠品':r.module==='price'?'商家价格':'订单规则'} · {findings[r.status]??'待核对'}{r.reason?' — '+r.reason:''}
      </li>)}</ul><p>固定赠品、优惠券及券量仍需相应来源的回执。</p></>}
  </section>;
}
