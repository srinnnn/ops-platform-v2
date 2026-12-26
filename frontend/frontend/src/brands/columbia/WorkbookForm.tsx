import {useState} from 'react';
import {operations, roleNames, roles} from './constants';
import {reviewApi, ReviewError} from './api';
import type {Mode, Parameters, Preview, Submission} from './types';

interface Props {
  busy: boolean;
  run: (job: (signal: AbortSignal) => Promise<void>) => void;
  submit: (input: Submission) => void;
}

export default function WorkbookForm(props: Props) {
  const [mode, setMode] = useState<Mode>('legacy');
  return <fieldset disabled={props.busy}>
    <label>复核类型<select value={mode} onChange={event => setMode(event.target.value as Mode)}>
      {Object.entries(operations).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
    </select></label>
    <ReadWorkbooks key={mode} {...props} mode={mode}/>
  </fieldset>;
}

function ReadWorkbooks({mode, run, submit}: Props & {mode: Mode}) {
  const [files, setFiles] = useState<Submission['files']>({});
  const [year, setYear] = useState('');
  const [custom, setCustom] = useState(false);
  const [sheet, setSheet] = useState('');
  const [column, setColumn] = useState('');
  const [platform, setPlatform] = useState('');
  const [preview, setPreview] = useState<Preview>();
  const [ready, setReady] = useState<Submission>();
  const [confirmed, setConfirmed] = useState(false);
  const needSheet = custom || mode === 'membership' || mode === 'coupon';
  const validYear = mode !== 'web' || (/^\d{4}$/.test(year) && +year >= 2000 && +year <= 2100);
  const complete = roles[mode].every(role => files[role]) && validYear;
  const fieldsReady = !needSheet || !preview || (sheet && (!custom || (column && platform)));

  function invalidate(clearSheets = false) {
    setConfirmed(false);
    setReady(undefined);
    if (clearSheets) {
      setPreview(undefined);
      setSheet('');
      setColumn('');
      setPlatform('');
    } else if (preview) setPreview({workbooks: preview.workbooks});
  }

  function inspect() {
    run(async signal => {
      const parameters: Parameters = {};
      if (mode === 'web') parameters.year = Number(year);
      if (sheet) {
        if (custom) Object.assign(parameters, {brand_sheet: sheet, brand_column: column, platform_column: platform});
        else parameters.sheet = sheet;
        if (mode === 'coupon' && column) parameters.column = column;
      }
      const input: Submission = {operation: custom ? 'fixed-price-custom' : mode, parameters, files};
      const data = await reviewApi(signal).preview(input);
      signal.throwIfAborted();
      setPreview(data);
      if (needSheet && !sheet) {
        if (data.workbooks.brand?.length === 1) setSheet(data.workbooks.brand[0]);
        return;
      }
      if (mode === 'coupon' && !column && data.columns?.length) return;
      if (needSheet && (!data.selection || !Object.keys(data.selection).length)) {
        throw new ReviewError('未核实所选工作表和列，请检查文件后重新预览。');
      }
      if (mode === 'web' && !data.source_rows?.length) throw new ReviewError('未读取到排期，请核对年份和原表。');
      if (data.selection) parameters.selection = data.selection;
      setReady(input);
    });
  }

  return <>
    <p>每份文件仅支持非空的 .xlsx，最大 10 MiB。预览时不会归档原表。</p>
    {mode === 'web' && <label>排期年份<input required inputMode="numeric" placeholder="2000 至 2100" maxLength={4}
      value={year} onChange={e => {setYear(e.target.value); invalidate(true);}}/></label>}
    {mode === 'fixed-price' && <label className="columbia-check">
      <input type="checkbox" checked={custom} onChange={e => {setCustom(e.target.checked); invalidate(true);}}/>
      自定义价格列</label>}
    <div className="columbia-fields">
      {roles[mode].map(role => <label key={role}>{roleNames[role]}
        <input type="file" accept=".xlsx" required onChange={e => {
          setFiles({...files, [role]: e.target.files?.[0]});
          invalidate(true);
        }}/>
      </label>)}
    </div>
    {preview && <div className="columbia-preview">
      <strong>原表预览</strong>
      {roles[mode].map(role => <p key={role}>{roleNames[role]} · {files[role]?.name} · {preview.workbooks[role]?.join('、')}</p>)}
      {needSheet && <label>品牌工作表<select value={sheet} onChange={e => {
        setSheet(e.target.value); setColumn(''); invalidate();
      }}>
        <option value="">请选择工作表</option>
        {preview.workbooks.brand?.map(name => <option key={name}>{name}</option>)}
      </select></label>}
      {custom && <div className="columbia-fields">
        <label>原表价格列<input maxLength={3} placeholder="例如 D" value={column}
          onChange={e => {setColumn(e.target.value.trim().toUpperCase()); invalidate();}}/></label>
        <label>平台价格列<input maxLength={3} placeholder="例如 F" value={platform}
          onChange={e => {setPlatform(e.target.value.trim().toUpperCase()); invalidate();}}/></label>
      </div>}
      {mode === 'coupon' && sheet && <label>款号列（JDE Style）
        <input maxLength={3} placeholder="填写列字母，留空可预览候选列" value={column}
          onChange={e => {setColumn(e.target.value.trim().toUpperCase()); invalidate();}}/>
      </label>}
      {preview.columns?.map(item => <p key={item.column}>{item.column} 列 · {item.samples.join('、')}</p>)}
      {preview.selection && <Selection data={preview.selection}/>}
      {preview.source_rows && <div className="columbia-scroll">
        <table><caption>排期共 {preview.source_rows.length} 行</caption>
          <thead><tr><th>来源</th><th>日期</th><th>文案</th></tr></thead>
          <tbody>{preview.source_rows.map(row => <tr key={row.sheet + ':' + row.row}>
            <td>{row.sheet} 第 {row.row} 行</td><td>{row.day}</td><td>{row.speech} {row.errors?.join('、')}</td>
          </tr>)}</tbody>
        </table>
      </div>}
    </div>}
    {!ready ? <button type="button" className="dw-button" disabled={!complete || !fieldsReady} onClick={inspect}>
      {preview ? '预览所选范围' : '预览原表'}
    </button> : <>
      <label className="columbia-check"><input type="checkbox" checked={confirmed}
        onChange={e => setConfirmed(e.target.checked)}/>我已核对原表、复核范围及预览内容</label>
      <button type="button" className="dw-button primary" disabled={!confirmed} onClick={() => submit(ready)}>
        {mode === 'coupon' || mode === 'web' ? '确认并准备采集' : '确认并核验'}
      </button>
    </>}
  </>;
}

function Selection({data}: {data: Parameters}) {
  if (data.brand_selection && data.platform_selection) {
    return <><strong>品牌原表</strong><Selection data={data.brand_selection as Parameters}/>
      <strong>平台导出表</strong><Selection data={data.platform_selection as Parameters}/></>;
  }
  const labels = {sheet: '工作表', column: '列', header: '表头', header_row: '表头行', visible_rows: '可见行',
    hidden_rows_excluded: '已排除隐藏行', invalid_codes: '无效编码', brand_styles: '去重款号',
    invalid_prices: '无效金额', invalid_rows: '无效行', scope: '范围'};
  const fields = Object.entries(labels).filter(([key]) => data[key] != null);
  return <p>{fields.map(([key, label]) => label + ' ' + String(data[key])).join(' · ')}
    {Array.isArray(data.samples) && data.samples.length > 0 &&
      <span>　样例 {data.samples.map(row => row.value ?? row.style).join('、')}</span>}
  </p>;
}
