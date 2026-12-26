import {useEffect, useRef, useState} from 'react';
import type {WorkbenchDetailContext} from '../../../workspace/appRegistry';
import {explain, RetentionExpired} from '../api';
import {retentionNotice} from '../constants';
import {dailyReport, downloadDailyFile, type DailyFile, type Report} from './api';

export function DailyResult({report, canDownload}: {report: Report; canDownload: boolean}) {
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const {summary, report_text, task_id} = report;
  const pruned = expired || report.retention_state === 'DETAIL_PRUNED';
  async function download(file: DailyFile) {
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setMessage('');
    try {
      await downloadDailyFile(report.brand_id, file, controller.signal);
    } catch (reason) {
      if (reason instanceof RetentionExpired) setExpired(true);
      else setMessage(explain(reason));
    } finally { setBusy(false); }
  }
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setMessage('报数文本已复制。');
    } catch { setMessage('复制失败，请选中报数文本手动复制。'); }
  }
  return <section className="af-daily-result" aria-label="报数结果">
    <h4>{report.report_date} · {task_id ? '每日报数' : '预览，尚未归档'}</h4>
    {report.error && <p role="alert">本期校验失败，{report.error}</p>}
    {report.prior_error && <p role="status">{report.prior_error}，仅展示本期结果。</p>}
    {report.state === 'ARCHIVE_PENDING' && <p role="status">原任务归档待确认，请稍后查看原任务。</p>}
    {summary && <p>全店含运费，取消前 ¥{summary.gross_sales}，取消后 ¥{summary.net_sales}，有效买家 {summary.buyers} 人，共 {summary.units} 件。</p>}
    {pruned ? <p role="status">{retentionNotice}</p> : <>
      {report_text && <>
        <pre>{report_text}</pre>
        <button type="button" className="dw-button" onClick={() => copy(report_text)}>复制报数文本</button>
      </>}
      {task_id && <>
        <p>原表和完整明细保留 180 天，核心结论摘要永久保留。</p>
        {!canDownload && <small>如需下载，请联系管理员开通文件下载权限。</small>}
        {canDownload && <div className="af-daily-actions">
          {report.result_file && <button type="button" disabled={busy}
            onClick={() => download(report.result_file!)}>下载报数 TXT</button>}
          {report.original_files?.map(file => <button type="button" key={file.slot}
            disabled={busy} onClick={() => download(file)}>下载原表 · {file.name}</button>)}
        </div>}
      </>}
    </>}
    {message && <p role="status">{message}</p>}
  </section>;
}

export default function AfHcoDailyTaskDetailPanel({row, application}: WorkbenchDetailContext) {
  const {brand_id, task_id} = row;
  const [report, setReport] = useState<Report>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setReport(undefined);
    setError('');
    dailyReport(brand_id, controller.signal, {id: task_id})
      .then(data => { if (!controller.signal.aborted) setReport(data); })
      .catch(reason => { if (!controller.signal.aborted) setError(explain(reason)); });
    return () => controller.abort();
  }, [brand_id, task_id]);
  if (error) return <p role="alert">{error}</p>;
  if (!report || report.task_id !== task_id || report.brand_id !== brand_id)
    return <p role="status">正在核对日报任务…</p>;
  return <div className="af-daily"><DailyResult key={task_id} report={report}
    canDownload={application.actions.includes('file.download')}/></div>;
}
