import {useEffect, useRef, useState} from 'react';
import {platformTasksChanged} from '../../../api/platformTasks';
import type {WorkbenchLaunchContext} from '../../../workspace/appRegistry';
import {InvalidPreview, promoApi, PromoError, type Preview, type Task} from './api';
import {Comparison, PromoDetail, PromoResult} from './AapePromoTaskDetailPanel';

export default function AapePromoLaunchPanel(context: WorkbenchLaunchContext) {
  return <Launch key={JSON.stringify([context.employee, context.brandId])} {...context}/>;
}

function Launch({brandId, employee, plannedTime, sensitive}: WorkbenchLaunchContext) {
  const [upload, setUpload] = useState<{file: File; plan: Preview}>();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState<PromoError>();
  const [history, setHistory] = useState<Task[]>([]);
  const [historyError, setHistoryError] = useState('');
  const [selected, select] = useState('');
  const [result, setResult] = useState<Task>();
  const [pending, setPending] = useState('');
  const running = useRef<AbortController | null>(null);
  const blocked = !!plannedTime || sensitive;

  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    promoApi(brandId, signal).history().then(rows => {
      if (!signal.aborted) setHistory(rows);
    }).catch(() => {
      if (!signal.aborted) setHistoryError('暂时无法读取历史记录，请稍后重新查看。');
    });
    return () => { controller.abort(); running.current?.abort(); };
  }, [brandId]);

  async function inspect(file?: File) {
    setUpload(undefined);
    setResult(undefined);
    setError(undefined);
    select('');
    if (!file || running.current || pending) return;
    const controller = new AbortController();
    running.current = controller;
    setBusy('正在校验原表…');
    try {
      const plan = await promoApi(brandId, controller.signal).preview(file);
      if (!controller.signal.aborted) setUpload({file, plan});
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof PromoError ? err : new PromoError('读取失败，请重新选择原表。'));
    } finally {
      running.current = null;
      if (!controller.signal.aborted) setBusy('');
    }
  }

  async function confirm() {
    if (!upload || running.current || blocked) return;
    const controller = new AbortController();
    const api = promoApi(brandId, controller.signal);
    const key = pending || crypto.randomUUID();
    running.current = controller;
    setPending(key);
    setError(undefined);
    setBusy(pending ? '正在核对原单…' : '正在归档原表并生成导入包…');
    try {
      let row: Task;
      if (pending) {
        const rows = await api.history(key);
        if (rows.length !== 1) throw new PromoError('尚未确认归档结果，请联系管理员核对原单，勿重复提交。');
        row = await api.detail(rows[0].task_id);
      } else {
        row = await api.confirm(upload.file, upload.plan, key);
      }
      controller.signal.throwIfAborted();
      if (row.employee_id !== employee || row.preview_sha256 !== upload.plan.preview_sha256)
        throw new PromoError('原单与当前预览不符，请联系管理员核对。');
      setResult(row);
      if (row.state === 'COMPLETED') {
        setPending('');
        setUpload(undefined);
        setHistory(rows => [row, ...rows.filter(r => r.task_id !== row.task_id)]);
        window.dispatchEvent(new Event(platformTasksChanged));
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        const problem = err instanceof PromoError ? err : new PromoError('归档结果尚未确认，请核对原单，勿重复提交。');
        setError(problem);
        if (!pending && problem instanceof InvalidPreview) {
          setPending('');
          setUpload(undefined);
        }
      }
    } finally {
      running.current = null;
      if (!controller.signal.aborted) setBusy('');
    }
  }

  return <section className="aape-review">
    <h3>AAPE 促销与调价预览</h3>
    <p>只读核对券、折扣专区和调价直降。确认后归档原表并生成导入包，商城数据不会改变。</p>
    {blocked && <p role="alert">请使用立即执行并取消敏感操作选项，仅生成待核对文件。</p>}
    <div className="aape-card">
      <label>选择活动原表（.xlsx，最多 10 MiB、10,000 行）
        <input type="file" accept=".xlsx" disabled={blocked || !!busy || !!pending} onChange={event => {
          const file = event.target.files?.[0];
          event.target.value = '';
          void inspect(file);
        }}/>
      </label>
      <p>请在「活动设置」核对品牌、中台范围（{brandId}）、活动类型、活动名称和资料核对时间。商品编码请用文本，价格请粘贴数值。</p>
      <p>普通券和阶梯券需填写档位、参活商品和原清单。折扣专区需补齐分区小类、标签对照及新旧导航。调价直降在参活商品中填写商品编码、原售价和目标售价。</p>
      {busy && <p role="status">{busy}</p>}
      {error && <div role="alert"><p>{error.message}</p>
        {!!error.issues.length && <ol>{error.issues.map((issue, i) => <li key={i}>{issue}</li>)}</ol>}
      </div>}
      {upload && <>
        {!result && <><p>{upload.file.name}</p><Comparison plan={upload.plan}/></>}
        <button type="button" className="dw-button" disabled={!!busy || blocked} onClick={confirm}>
          {pending ? '核对原单' : '确认预览并生成导入包'}
        </button>
      </>}
    </div>
    {result && <PromoResult key={result.task_id} row={result}/>}
    {historyError && <p role="alert">{historyError}</p>}
    {!!history.length && <details><summary>归档记录（{history.length}）</summary>
      <ul>{history.map(row => <li key={row.task_id}>
        <button type="button" className="dw-button" aria-pressed={selected === row.task_id}
          onClick={() => select(row.task_id)}>{row.result.name} · {row.result.kind} · {row.task_id}</button>
      </li>)}</ul>
      {selected && <PromoDetail key={selected} brand={brandId} taskId={selected}/>}
    </details>}
  </section>;
}
