import {useEffect, useRef, useState} from 'react';
import type {WorkbenchLaunchContext} from '../../../workspace/appRegistry';
import {explain, ReviewError} from '../api';
import {AF_HCO_BRAND_CODE_BY_ID, isAfHcoBrandId} from '../constants';
import {archive, categories, grades, pastTasks, preview, StalePreview, type Confirmation, type Input, type Plan} from './api';
import {ArchivedPlan, notice, Result} from './AfHcoSortTaskDetailPanel';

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
    <summary>排序历史</summary>
    {busy && <p role="status">正在核对原单…</p>}
    {error && <p role="alert">{error}</p>}
    {!error && !busy && !items.length && <p>暂无排序记录。</p>}
    {!!items.length && <label>选择原单
      <select value={selected} onChange={e => setSelected(e.target.value)}>
        <option value="">请选择</option>
        {items.map(row => <option key={row.task_id} value={row.task_id}>
          {new Date(row.created_at!).toLocaleString()} · 上架 {row.listing_date} · {row.summary.new_products} 件
        </option>)}
      </select>
    </label>}
    {cursor && <button type="button" disabled={busy} onClick={() => load(cursor)}>加载更早的记录</button>}
    {selected && <ArchivedPlan brand={brand} employee={employee} id={selected} canDownload={canDownload}/>}
  </details>;
}

function lines(value: string) {
  return value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

function parseRow(line: string) {
  return /^([0-9]+)\s+(.+)$/.exec(line);
}

function Category({name}: {name: string}) {
  const [text, setText] = useState('');
  const rows = lines(text);
  return <details>
    <summary>{name}{rows.length > 0 && ' · ' + rows.length + ' 件'}</summary>
    <div className="af-sort-columns">
      <label>{name}新品（行号、货号）
        <textarea name={name} rows={3} placeholder={'2 A001\n5 A002'} value={text}
          onChange={e => setText(e.target.value)}/>
      </label>
      <label>{name}原顺序（每行一个货号）
        <textarea name={name + '-before'} rows={3} placeholder="无原商品时留空"/>
      </label>
    </div>
    {!!rows.length && <div className="af-sort-grades">
      {rows.map((line, i) => {
        const match = parseRow(line);
        return match ? <label key={i + line}>第 {match[1]} 行 · {match[2]}
          <select name={name + '-' + i} defaultValue="">
            <option value="">请确认图片级别</option>
            {Object.entries(grades).map(([grade, title]) => <option key={grade} value={grade}>{title}</option>)}
          </select>
        </label> : <p key={i} role="alert">第 {i + 1} 条请按“行号 空格 货号”填写。</p>;
      })}
    </div>}
  </details>;
}

function collect(form: HTMLFormElement): Input {
  const values = new FormData(form);
  const groups: Input['groups'] = [];
  for (const category of categories) {
    const rows = lines(String(values.get(category)));
    const snapshot = lines(String(values.get(category + '-before')));
    if (!rows.length && !snapshot.length) continue;
    if (!rows.length) throw new ReviewError(category + '缺少新品，请补充清单或清空原顺序。');
    const new_products = rows.map((line, i) => {
      const match = parseRow(line);
      if (!match) throw new ReviewError(category + '第 ' + (i + 1) + ' 条请填写清单行号和货号。');
      const grade = values.get(category + '-' + i);
      if (typeof grade !== 'string' || !Object.hasOwn(grades, grade))
        throw new ReviewError(category + '第 ' + match[1] + ' 行 ' + match[2] + ' 请确认图片级别。');
      return {source_row: Number(match[1]), code: match[2], grade: grade as keyof typeof grades};
    });
    groups.push({category, new_products, snapshot});
  }
  if (!groups.length) throw new ReviewError('请展开至少一个分类，填写新品并确认图片级别。');
  return {listing_date: String(values.get('listing_date')), groups};
}

export default function AfHcoSortLaunchPanel(context: WorkbenchLaunchContext) {
  const {brandId, employee} = context;
  if (!employee || !isAfHcoBrandId(brandId)) return <p role="alert">请重新登录并核对店铺。</p>;
  return <Launch key={employee + brandId} {...context} store={AF_HCO_BRAND_CODE_BY_ID[brandId]}/>;
}

function Launch({employee, brandId, application, store, plannedTime, notify, sensitive}:
  WorkbenchLaunchContext & {store: string}) {
  const [result, setResult] = useState<{plan: Plan; data: Input}>();
  const [pending, setPending] = useState<Confirmation>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const canDownload = application.actions.includes('file.download');
  const permitted = ['execute', 'file.upload'].every(action => application.actions.includes(action));
  const blocked = !!plannedTime || notify || sensitive;

  async function run(form?: HTMLFormElement) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      if (form && !pending) {
        const data = collect(form);
        setResult({plan: await preview(brandId, data, controller.signal), data});
      } else if (permitted && !blocked && result?.plan.status === 'PREVIEW_READY' && result.plan.preview_sha256) {
        const input = pending ?? {key: crypto.randomUUID(),
          data: {...result.data, preview_sha256: result.plan.preview_sha256}};
        setPending(input);
        const plan = await archive(brandId, employee, input, controller.signal);
        setResult({plan, data: result.data});
        setPending(undefined);
      }
    } catch (reason) {
      if (reason instanceof StalePreview) {
        setResult(undefined);
        setPending(undefined);
      }
      if (!controller.signal.aborted) setError(explain(reason));
    } finally {
      request.current = null;
      setBusy(false);
    }
  }

  return <section className="af-sort">
    <h3>{store} · 新品排序</h3>
    <p>{notice}确认归档后才保存结果。</p>
    {!result?.plan.task_id && <form onSubmit={e => {e.preventDefault(); if (!result) void run(e.currentTarget);}}
      onChange={() => {setResult(undefined); setError('');}}>
      <fieldset disabled={busy || !!pending}>
        <label>上架日期<input name="listing_date" type="date" required/></label>
        <p>展开有新品的分类，粘贴原清单行号和货号两列，每件一行，用空格或制表符分隔。行号从 2 开始，跨分类不重复。</p>
        <p>新品依次按场景模特图、模特图、白底图置顶。同级按清单行号升序，其余商品保留原顺序。</p>
        {categories.map(name => <Category key={name} name={name}/>)}
        {!result && <button type="submit">预览排序</button>}
      </fieldset>
    </form>}
    {result && <Result plan={result.plan} canDownload={canDownload}/>}
    {!result?.plan.task_id && <>
      {!permitted && <p role="status">当前可预览，归档需执行和文件上传权限。</p>}
      {blocked && <p role="alert">仅支持立即归档，请取消定时、提醒和敏感操作选项。</p>}
      {result?.plan.status === 'PREVIEW_READY' && permitted && !blocked &&
        <button type="button" disabled={busy} onClick={() => run()}>{pending ? '继续原单归档' : '确认方案并归档'}</button>}
    </>}
    {busy && <p role="status">{pending ? '正在归档排序表…' : '正在核对清单…'}</p>}
    {error && <p role="alert">{error}{pending && ' 请保留原单，继续时将沿用同一份预览和单号。'}</p>}
    <History key={result?.plan.task_id} brand={brandId} employee={employee} canDownload={canDownload}/>
  </section>;
}
