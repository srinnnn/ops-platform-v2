import {useEffect, useRef, useState} from 'react';
import type {WorkbenchDetailContext} from '../../../workspace/appRegistry';
import {detail, download, kinds, message, type Task} from './api';
import PreviewView from './PreviewView';

export function Archive({task}: {task: Task}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  async function save() {
    const request = new AbortController();
    controller.current = request;
    setBusy(true);
    setError('');
    try {
      await download(task, request.signal);
    } catch (reason) {
      if (!request.signal.aborted) setError(message(reason));
    } finally {
      if (!request.signal.aborted) setBusy(false);
    }
  }
  const {summary} = task;
  return <section className="bape-card">
    <h4>{task.name} · {kinds[task.kind]}</h4>
    <p>任务编号 {task.task_id} · 原表 {summary.input_rows} 行</p>
    {task.retention_state === 'DETAIL_PRUNED' ? <>
      <p>原表和明细已过 180 天保留期，以下为永久摘要。</p>
      <p>{task.kind === 'PRICE' ? `变更 ${summary.changed_skus} 个 SKU` : task.kind === 'SALE'
        ? `变更 ${summary.changed_products} 款` : `新增 ${summary.added} 款，保留 ${summary.unchanged} 款，移除 ${summary.removed} 款`}</p>
    </> : task.state === 'COMPLETED' ? <>
      <p>已归档，未提交店铺。请在 180 天内下载核对。</p>
      <button type="button" className="dw-button" disabled={busy} onClick={() => void save()}>
        {busy ? '正在校验文件…' : task.kind === 'PRICE' ? '下载直降核对包' : '下载导入包'}
      </button>
      {error && <p role="alert">{error}</p>}
      {task.preview && <PreviewView result={task.preview}/>}
    </> : <p>归档结果待确认。请使用同一份原表继续原单。</p>}
  </section>;
}

export function PromoDetail({taskId}: {taskId: string}) {
  const [task, setTask] = useState<Task>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    detail(taskId, signal).then(value => {
      if (!signal.aborted) setTask(value);
    }).catch(reason => {
      if (!signal.aborted) setError(message(reason));
    });
    return () => controller.abort();
  }, [taskId]);
  if (error) return <p role="alert">{error}</p>;
  if (!task || task.task_id !== taskId) return <p role="status">正在读取归档…</p>;
  return <Archive task={task}/>;
}

export default function BapePromoTaskDetailPanel({row}: WorkbenchDetailContext) {
  return <div className="bape-review"><PromoDetail key={row.task_id} taskId={row.task_id}/></div>;
}
