import {useEffect, useRef, useState} from 'react';
import type {WorkbenchLaunchContext} from '../../../workspace/appRegistry';
import {confirm, history, kinds, message, preview, type Kind, type Preview, type Task} from './api';
import {Archive, PromoDetail} from './BapePromoTaskDetailPanel';
import PreviewView from './PreviewView';

function Launch() {
  const [kind, setKind] = useState<Kind>('COUPON');
  const [pending, setPending] = useState<{file: File; result: Preview}>();
  const [saved, setSaved] = useState<Task>();
  const [tasks, setTasks] = useState<Task[]>([]);
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [listError, setListError] = useState('');
  const request = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    history(signal).then(rows => {
      if (!signal.aborted) setTasks(rows);
    }).catch(reason => {
      if (!signal.aborted) setListError(message(reason));
    });
    return () => { controller.abort(); request.current?.abort(); };
  }, [saved]);

  function reset() {
    setPending(undefined);
    setSaved(undefined);
    setSelected('');
    setError('');
  }

  async function process(file?: File) {
    if (request.current) return;
    const controller = new AbortController();
    const {signal} = controller;
    request.current = controller;
    setBusy(file ? '正在校验原表…' : '正在归档原表和核对包…');
    setError('');
    try {
      if (file) {
        reset();
        const result = await preview(kind, file, signal);
        if (!signal.aborted) setPending({file, result});
      } else if (pending) {
        const task = await confirm(pending.result, pending.file, signal);
        if (!signal.aborted) {
          setSaved(task);
          setPending(undefined);
        }
      }
    } catch (reason) {
      if (!signal.aborted) setError(message(reason));
    } finally {
      request.current = null;
      if (!signal.aborted) setBusy('');
    }
  }

  return <section className="bape-review">
    <h3>BAPE 促销与调价预览 · 店铺 22</h3>
    <p>只读核对，不会修改店铺。确认后归档原表和核对包，保留 180 天。</p>
    <div className="bape-card">
      <div className="bape-grid">
        <label>活动类型
          <select value={kind} disabled={!!busy} onChange={e => { reset(); setKind(e.target.value as Kind); }}>
            {Object.entries(kinds).map(([code, label]) => <option key={code} value={code}>{label}</option>)}
          </select>
        </label>
        <label>活动原表（.xlsx）
          <input type="file" accept=".xlsx" disabled={!!busy} onChange={e => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) void process(file);
          }}/>
        </label>
      </div>
      <p>每张表最多 10,000 行，文件不超过 1.5 MB。编码和价格请使用文本，去掉公式。</p>
      {kind === 'PRICE' ? <details><summary>调价直降原表格式</summary>
        <p>「活动设置」列为项目、填写内容、填写说明。逐行填写品牌（BAPE）、中台范围（22）、活动类型（调价直降）、活动名称、资料核对时间（北京时间，示例 2026-12-26 09:00）、调价粒度（PLU 或 SKU）。</p>
        <p>「调价清单」列为商品编码、SKU编码、目标售价。整款调价请留空 SKU编码。</p>
        <p>「原价快照」列为商品编码、SKU编码、商品ID、SKU ID、销售价、吊牌价、SKU状态、价格类型。仅核对启用中的标准价格。</p>
      </details> : <p>{kind === 'SALE'
        ? '请使用含分区小类、标签对照和新旧导航的专区原表。标签和售价分表导出，只包含有变化的商品。'
        : '请使用含活动设置、档位、参活商品和原清单的券原表。整款参加，SKU 编码留空。'}</p>}
      {busy && <p role="status">{busy}</p>}
      {error && <p role="alert">{error}</p>}
      {pending && <>
        <p>{pending.file.name}</p>
        <PreviewView key={pending.result.preview_sha256} result={pending.result}/>
        {pending.result.status === 'PREVIEW_READY' && !pending.result.issues.length &&
          <button type="button" className="dw-button" disabled={!!busy} onClick={() => void process()}>
            {kind === 'PRICE' ? '确认并归档直降预览' : '确认并生成导入包'}
          </button>}
      </>}
    </div>
    {saved && <Archive task={saved}/>}
    {listError && <p role="alert">读取归档记录失败。{listError}</p>}
    {!!tasks.length && <details>
      <summary>归档记录（{tasks.length}）</summary>
      <ul>{tasks.map(task => <li key={task.task_id}>
        <button type="button" className="dw-button" aria-pressed={selected === task.task_id}
          onClick={() => setSelected(task.task_id)}>
          {task.name} · {kinds[task.kind]} · {task.state === 'COMPLETED' ? '已归档' : '待确认'} · {task.task_id}
        </button>
      </li>)}</ul>
      {selected && <PromoDetail key={selected} taskId={selected}/>}
    </details>}
  </section>;
}

export default function BapePromoLaunchPanel({employee}: WorkbenchLaunchContext) {
  return <Launch key={employee}/>;
}
