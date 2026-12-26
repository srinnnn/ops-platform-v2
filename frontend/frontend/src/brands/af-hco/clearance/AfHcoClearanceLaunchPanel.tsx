import {useEffect, useRef, useState} from 'react';
import type {WorkbenchLaunchContext} from '../../../workspace/appRegistry';
import {explain, ReviewError} from '../api';
import {AF_HCO_BRAND_CODE_BY_ID, isAfHcoBrandId} from '../constants';
import {clearance, modes, pastTasks, StalePreview, type Mode, type Plan} from './api';
import {ArchivedPlan, notice, Result} from './AfHcoClearanceTaskDetailPanel';

function History({brand, employee, canDownload}: {brand: string; employee: string; canDownload: boolean}) {
  const [items, setItems] = useState<Plan[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [selected, setSelected] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  async function load(next: string) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    if (next === '0') {
      setItems([]);
      setSelected('');
      setCursor(null);
    }
    try {
      const page = await pastTasks(brand, employee, next, controller.signal);
      setItems(old => old.concat(page.items));
      setCursor(page.next_cursor);
    } catch (reason) {
      if (!controller.signal.aborted) setError(explain(reason));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return <details onToggle={e => {if (e.currentTarget.open) void load('0');}}>
    <summary>清仓历史</summary>
    {busy && <p role="status">正在核对原单…</p>}
    {error && <p role="alert">{error}</p>}
    {!error && !busy && !items.length && <p>暂无清仓记录。</p>}
    {!!items.length && <label>选择原单
      <select value={selected} onChange={e => setSelected(e.target.value)}>
        <option value="">请选择</option>
        {items.map(row => <option key={row.task_id} value={row.task_id}>
          {new Date(row.created_at!).toLocaleString()} · {modes[row.mode]} · {row.target_category} · {row.member_count} 件
        </option>)}
      </select>
    </label>}
    {cursor && <button type="button" disabled={busy} onClick={() => load(cursor)}>加载更早的记录</button>}
    {selected && <ArchivedPlan brand={brand} id={selected} canDownload={canDownload}/>}
  </details>;
}

export default function AfHcoClearanceLaunchPanel(context: WorkbenchLaunchContext) {
  const {brandId, employee} = context;
  if (!employee || !isAfHcoBrandId(brandId)) return <p role="alert">请重新登录并核对店铺。</p>;
  return <Launch key={employee + brandId} {...context} store={AF_HCO_BRAND_CODE_BY_ID[brandId]}/>;
}

function Launch({employee, brandId, application, store, plannedTime, notify, sensitive}:
  WorkbenchLaunchContext & {store: string}) {
  const [mode, setMode] = useState<Mode>('new');
  const [plan, setPlan] = useState<Plan>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [pending, setPending] = useState<{key: string; form: FormData}>();
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const canDownload = application.actions.includes('file.download');
  const permitted = ['execute', 'file.upload'].every(action => application.actions.includes(action));
  const blocked = !!plannedTime || notify || sensitive;

  async function run(element: HTMLFormElement) {
    if (request.current || (plan && (!permitted || blocked))) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      let input = pending;
      if (!input) {
        const file = (element.elements.namedItem('file') as HTMLInputElement).files?.[0];
        if (!file?.size || file.size > 20 * 1024 ** 2 || !file.name.toLowerCase().endsWith('.xlsx'))
          throw new ReviewError('请上传非空 .xlsx 原表，大小不超过 20 MiB。');
        const form = new FormData(element);
        form.set('file', file);
        if (plan?.preview_sha256) {
          form.set('preview_sha256', plan.preview_sha256);
          input = {key: crypto.randomUUID(), form};
          setPending(input);
        } else {
          setPlan(await clearance(brandId, controller.signal, {form, employee}));
          return;
        }
      }
      const archived = await clearance(brandId, controller.signal, {...input, employee});
      setPlan(archived);
      setPending(undefined);
    } catch (reason) {
      if (reason instanceof StalePreview) {
        setPlan(undefined);
        setPending(undefined);
      }
      if (!controller.signal.aborted) setError(explain(reason));
    } finally {
      request.current = null;
      setBusy(false);
    }
  }

  return <section className="af-clearance">
    <h3>{store} · 清仓配置</h3>
    <p>{notice}预览不保存原表，确认后才归档。</p>
    {plan?.task_id ? <Result plan={plan} canDownload={canDownload}/> :
      <form onSubmit={e => {e.preventDefault(); void run(e.currentTarget);}}
        onChange={() => {setPlan(undefined); setError('');}}>
        <fieldset disabled={busy || !!pending}>
          <div className="af-clearance-actions">
            <label>模式<select name="mode" value={mode} onChange={e => setMode(e.target.value as Mode)}>
              {Object.entries(modes).map(([key, title]) => <option key={key} value={key}>{title}</option>)}
            </select></label>
            <label>性别<select name="gender"><option>女</option><option>男</option></select></label>
            <label>分类日期<input type="date" name="category_date" required/></label>
          </div>
          {mode === 'merge' ? <p>请在“分类明细”首行填写品牌、分类ID、分类名称、状态、同步状态、商品数、商品编号，每件商品一行。
            品牌填写 {store}，仅合并状态为 VALID、同步状态为 SYNCED 的“新增”和“全部整合”分类。</p> :
            <p>请上传含“资料表”的价格原表，第 3 行为表头。
              {mode === 'new' ? '仅选取 sale专区 标为 Y-新增 的合格 RL 商品。' : '纳入全部合格 RL 商品。'}</p>}
          <label>清仓原表（.xlsx，最多 20 MiB）<input type="file" name="file" accept=".xlsx" required/></label>
        </fieldset>
        {plan && <Result plan={plan} canDownload={false}/>}
        {!permitted && <p role="status">当前可预览，归档需执行和文件上传权限。</p>}
        {blocked && <p role="alert">清仓只支持立即归档，请取消定时、提醒和敏感操作选项。</p>}
        {error && <p role="alert">{error}{pending && ' 请保留原单，继续时将沿用相同文件和任务编号。'}</p>}
        <button className="dw-button" type="submit" disabled={busy || (!!plan && (!permitted || blocked))}>
          {busy ? '正在处理…' : pending ? '继续原单归档' : plan ? '确认方案并归档' : '校验并预览'}
        </button>
      </form>}
    <History key={plan?.task_id} employee={employee} brand={brandId} canDownload={canDownload}/>
  </section>;
}
