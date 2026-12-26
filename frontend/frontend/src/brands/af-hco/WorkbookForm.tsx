import {useState} from 'react';
import {validExecutionName} from '../../api/executionNames';
import type {WorkbenchLaunchContext} from '../../workspace/appRegistry';
import {check, explain, ReviewError, type ReviewApi} from './api';
import type {Scope} from './constants';
import type {Submission} from './recovery';
import type {Filter, Inspection, Preview, Selection, Sheet} from './types';

interface Choices {
  scope: Scope;
  sheet_name: string;
  standard_sha256: string;
  column_index: number;
  header: string;
  values: {key: string; label: string; count: number}[];
}
function toggle(items: string[], value: string) {
  return items.includes(value) ? items.filter(item => item !== value) : [...items, value];
}
function initialFilter(sheet: Sheet): Filter {
  const flag = sheet.headers.find(header => header.index === sheet.fields.flag);
  const defaultRL = flag && flag.label !== '价格标' && sheet.price_flag_options.some(option => option.value === 'RL');
  return {sheet_name: sheet.name, price_flags: defaultRL ? ['RL'] : [], columns: []};
}
function validate(context: WorkbenchLaunchContext) {
  const {sensitive, taskName, notify, recipient, plannedTime, reminderTime} = context;
  if (sensitive) return '此应用暂不支持敏感操作，请核对任务设置。';
  if (!validExecutionName(taskName.trim())) return '请填写任务名称。';
  if (plannedTime !== null && !(Date.parse(plannedTime) > Date.now())) return '请选择未来的执行时间。';
  if (notify && !recipient) return '请选择提醒接收人，或取消飞书提醒。';
  if (notify && plannedTime && (!reminderTime || !(Date.parse(reminderTime) > Date.now() &&
    Date.parse(reminderTime) <= Date.parse(plannedTime)))) return '请核对提醒时间。';
  return '';
}

interface Props {
  api: ReviewApi;
  context: WorkbenchLaunchContext;
  disabled: boolean;
  submit: (input: Submission) => void;
}

export default function WorkbookForm({api, context, disabled, submit}: Props) {
  const [file, setFile] = useState<File>();
  const [header, setHeader] = useState('');
  const [book, setBook] = useState<Inspection>();
  const [names, setNames] = useState<string[]>([]);
  const [baseline, setBaseline] = useState('');
  const [rules, setRules] = useState<Filter[]>([]);
  const [choices, setChoices] = useState<Choices[]>([]);
  const [preview, setPreview] = useState<Preview>();
  const [activity, setActivity] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const headerRow = header === '' ? null : Number(header);
  const selected = rules.filter(rule => names.includes(rule.sheet_name) || rule.sheet_name === baseline);
  const selection: Selection = {sheets: names, baseline_sheet: baseline || null, filters: selected};
  const incomplete = selected.some(rule => rule.columns.some(column => !column.values.length));
  const problem = validate(context);
  const activityValid = /^P[0-9]{1,79}$/.test(activity);
  function invalidate() {
    setPreview(undefined);
    setError('');
  }
  function clearBook() {
    invalidate();
    setBook(undefined);
    setNames([]);
    setBaseline('');
    setChoices([]);
  }
  async function run(message: string, action: () => Promise<void>) {
    invalidate();
    setBusy(message);
    try { await action(); }
    catch (reason) { setError(explain(reason)); }
    finally { setBusy(''); }
  }
  function inspect() {
    if (!file) return;
    clearBook();
    void run('正在识别表头…', async () => {
      if (!/\.xlsx$/i.test(file.name) || !file.size || file.name.length > 180)
        throw new ReviewError('请选择非空的 .xlsx 原表，文件名不超过 180 个字符。');
      if (file.size > 20 * 1024 ** 2) throw new ReviewError('原表超过 20 MB，请拆分后上传。');
      if (headerRow !== null && (!Number.isInteger(headerRow) || headerRow < 1 || headerRow > 1048576))
        throw new ReviewError('表头行请填 1 至 1048576 的整数，或留空自动识别。');
      const data = await api.workbook<Inspection>('inspections', file, headerRow);
      const valid = data.sheets.filter(sheet => sheet.valid);
      setRules(valid.map(initialFilter));
      setNames(valid.length === 1 ? [valid[0].name] : []);
      setBook(data);
    });
  }
  function change(rule: Filter) {
    invalidate();
    setRules(rules.map(old => old.sheet_name === rule.sheet_name ? rule : old));
    // A later column's options depend on every preceding selection.
    setChoices(choices.filter(item => item.sheet_name !== rule.sheet_name ||
      rule.columns.some(column => column.column_index === item.column_index)));
  }
  function addColumn(rule: Filter, index: number) {
    if (!file || !book) return;
    void run('正在读取筛选值…', async () => {
      const data = await api.workbook<Choices>('filter-values', file, headerRow, {...rule, column_index: index});
      check(data.standard_sha256 === book.standard_sha256 && data.sheet_name === rule.sheet_name && data.column_index === index);
      if (!data.values.length) throw new ReviewError('没有可用的筛选值，请调整前面的筛选条件。');
      change({...rule, columns: [...rule.columns, {column_index: index, values: []}]});
      setChoices(old => [...old, data]);
    });
  }
  function loadPreview() {
    if (!book || !file) return;
    void run('正在核对原表…', async () => {
      const data = await api.workbook<Preview>('previews', file, headerRow, selection);
      check(data.standard_sha256 === book.standard_sha256 && /^[a-f0-9]{64}$/.test(data.preview_sha256) &&
        names.every(name => data.sheets.some(row => row.sheet_name === name && !row.is_baseline)));
      setPreview(data);
    });
  }
  function freeze() {
    if (!file || !preview || !activityValid || disabled) return;
    const problem = validate(context);
    if (problem) { setError(problem); return; }
    const {notify, recipient, reminderTime, plannedTime, taskName} = context;
    submit({file, fingerprint: preview.standard_sha256, plan: {
      parameters: {...selection, activity_id: activity, product_source: 'DATA_QUERY'},
      preview_sha256: preview.preview_sha256, execution_device: 'browser', header_row: headerRow,
      dispatch_issued_at: new Date().toISOString(),
      ...(plannedTime && {scheduled_for: new Date(plannedTime).toISOString()}),
    }, setup: {
      display_name: taskName.trim(),
      notification: notify && recipient ? {enabled: true, ...recipient,
        ...(plannedTime && reminderTime && {remind_at: new Date(reminderTime).toISOString()})} : null,
    }});
  }
  return <fieldset disabled={disabled || !!busy} className="af-form">
    <legend>原表与活动</legend>
    <div className="af-fields">
      <label>Excel 原表（.xlsx，最多 20 MB）<input type="file" accept=".xlsx" onChange={event => {
        clearBook(); setFile(event.target.files?.[0]);
      }}/></label>
      <label>表头行<input type="number" min="1" max="1048576" placeholder="留空自动识别" value={header}
        onChange={event => { clearBook(); setHeader(event.target.value); }}/></label>
      <button type="button" onClick={inspect} disabled={!file}>识别工作表</button>
    </div>
    <small>预览时仅在内存中解析，确认建单后才归档原表。</small>
    {book && <>
      <label>阶段累计基准<select value={baseline} onChange={e => {
        invalidate(); setBaseline(e.target.value); setNames(names.filter(name => name !== e.target.value));
      }}>
        <option value="">不使用累计基准</option>
        {book.sheets.filter(s => s.valid).map(s => <option key={s.name}>{s.name}</option>)}
      </select></label>
      {baseline && <small>当前阶段请在 sale专区 列用 Y-新增 标注新增商品。基准表单独参与累计核对。</small>}
      {book.sheets.map(sheet => {
        const name = sheet.name;
        if (!sheet.valid) return <p key={name} className="af-warning">{name} · {sheet.error} 请核对表头行。</p>;
        const rule = rules.find(item => item.sheet_name === name)!;
        const active = names.includes(name) || baseline === name;
        return <section className="af-sheet" key={name}>
          <label><input type="checkbox" checked={active} disabled={baseline === name}
            onChange={() => { invalidate(); setNames(toggle(names, name)); }}/>
            {name}{baseline === name && '（累计基准）'} · 表头第 {sheet.header_row} 行
          </label>
          {active && <>
            {!!sheet.price_flag_options.length && <div className="af-options">价格标（不选则不限）
              {sheet.price_flag_options.map(option => <label key={option.value}>
                <input type="checkbox" checked={rule.price_flags.includes(option.value)}
                  onChange={() => change({...rule, price_flags: toggle(rule.price_flags, option.value), columns: []})}/>
                {option.value}（{option.count}）
              </label>)}
            </div>}
            {rule.columns.map((column, i) => {
              const data = choices.find(item => item.sheet_name === name && item.column_index === column.column_index)!;
              const previous = rule.columns.slice(0, i);
              return <div key={column.column_index}>
                {data.header} <button type="button" onClick={() => change({...rule, columns: previous})}>移除此列及后续筛选</button>
                <div className="af-options">{data.values.map(option => <label key={option.key}>
                  <input type="checkbox" checked={column.values.includes(option.key)}
                    onChange={() => change({...rule, columns: [...previous, {...column, values: toggle(column.values, option.key)}]})}/>
                  {option.label}（{option.count}）
                </label>)}</div>
              </div>;
            })}
            <label>添加筛选列<select value="" disabled={rule.columns.length >= 30 || rule.columns.some(c => !c.values.length)}
              onChange={event => addColumn(rule, Number(event.target.value))}>
              <option value="" disabled>选择列以读取可选值</option>
              {sheet.headers.filter(h => h.index !== sheet.fields.flag && h.index !== sheet.fields.brand &&
                !rule.columns.some(c => c.column_index === h.index)).map(h =>
                <option key={h.index} value={h.index}>{h.letter} · {h.label}</option>)}
            </select></label>
          </>}
        </section>;
      })}
      {incomplete && <small>请为每个筛选列勾选至少一个值。</small>}
      <button type="button" disabled={!names.length || incomplete} onClick={loadPreview}>预览核对范围</button>
      {preview?.sheets.map(sheet => <div key={sheet.sheet_name} className="af-sheet">
        <strong>{sheet.sheet_name}{sheet.is_baseline && '（累计基准）'}</strong>
        <p>共 {sheet.data_rows} 行 · 当前品牌 {sheet.brand_rows} 行 · 筛选后 {sheet.matched_rows} 行 · 去重后 {sheet.unique_count} 个商品</p>
        原表预期促销生效时间 · {sheet.periods.map(item => (item.value || '未填写') + '（' + item.count + ' 个）').join(' / ') || '未提供'}
      </div>)}
      <label>活动编号<input value={activity} placeholder="P 开头，后接数字" maxLength={80}
        onChange={event => setActivity(event.target.value.trim().toUpperCase())}/></label>
      {activity && !activityValid && <small>请输入 P 开头的活动编号，例如 P12345。</small>}
    </>}
    {busy && <p role="status">{busy}</p>}
    {error && <p role="alert">{error}</p>}
    {preview && problem && <p className="af-warning">{problem}</p>}
    <button className="af-submit" type="button" onClick={freeze} disabled={!preview || !activityValid || !!problem}>
      冻结原表并创建任务
    </button>
  </fieldset>;
}
