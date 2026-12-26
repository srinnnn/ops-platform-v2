import {useState} from 'react';
import {columnLetters, suggestInitialChoices, validateMappingChoices, type Choices} from './mapping';
import type {Inspection, Mapping} from './types';

export default function BapeMappingForm({inspection, disabled, onConfirm}: {
  inspection: Inspection; disabled: boolean; onConfirm: (mapping: Mapping) => void;
}) {
  const [choices, set] = useState(() => suggestInitialChoices(inspection));
  const {sheet, header, grain, confirmed} = choices;
  const {error, mapping} = validateMappingChoices(inspection, choices);
  const current = inspection.sheets.find(item => item.name === sheet)!;
  const columns = Array.from({length: Math.min(40, Math.max(0, ...current.rows.map(row => row.values.length)))},
    (_, i) => columnLetters(i + 1));
  const change = (patch: Partial<Choices>) => set({...choices, ...patch, confirmed: false});
  const column = (field: 'price' | 'code' | 'product', label: string) =>
    <label>{label}<input value={choices[field]} placeholder="列字母或列号"
      onChange={e => change({[field]: e.target.value})}/></label>;
  return <fieldset className="bape-fields" disabled={disabled}>
    <legend>核对原表字段</legend>
    <div className="bape-grid">
      <label>工作表<select value={sheet} onChange={e => set(suggestInitialChoices({...inspection,
        sheets: inspection.sheets.filter(s => s.name === e.target.value)}))}>
        {inspection.sheets.map(s => <option key={s.name}>{s.name}</option>)}</select></label>
      <label>表头行<input type="number" min="1" max="100" value={header} onChange={e => change({header: e.target.value})}/></label>
      <label>核价粒度<select value={grain} onChange={e => change({grain: e.target.value, code: '', product: ''})}>
        <option value="">请选择</option><option value="PLU">商品（PLU）</option><option value="SKU">规格（SKU）</option>
      </select></label>
      {column('code', '编码列')}{column('price', '目标价列')}
      {grain === 'SKU' && column('product', '商品编码辅助列（可选）')}
    </div>
    <p>预览前 8 行、前 40 列。超出范围请核对原表，填写列字母（A 至 XFD）或列号（1 至 16384）。</p>
    <div className="bape-scroll" tabIndex={0}>
      <table aria-label="原表预览"><thead><tr><th>行</th>{columns.map(c => <th key={c}>{c}</th>)}</tr></thead>
        <tbody>{current.rows.slice(0, 8).map(row => <tr key={row.number} className={row.number === +header ? 'bape-selected' : ''}>
          <th>{row.number}</th>{columns.map((c, i) => <td key={c}>{String(row.values[i] ?? '')}</td>)}
        </tr>)}</tbody></table>
    </div>
    {error && <p role="status">{error}</p>}
    <label className="bape-check"><input type="checkbox" checked={!!confirmed}
      onChange={e => set({...choices, confirmed: e.target.checked})}/>我已对照原表确认工作表、表头行、核价粒度和所有列</label>
    <button className="dw-button" type="button" disabled={!confirmed || !mapping}
      onClick={() => mapping && onConfirm(mapping)}>开始核价</button>
  </fieldset>;
}
