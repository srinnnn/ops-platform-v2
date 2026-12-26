import {useState} from 'react';
import {columnLetter, columnNames, columns, declarations, mappingDraft, rowNames, validateMapping, type Draft} from './mapping';
import type {Inspection, Mapping, Sheet} from './types';

function Sample({sheet}: {sheet: Sheet}) {
  const rows = sheet.sample_rows.slice(0, 3);
  const width = Math.max(0, ...rows.map(row => row.length));
  if (!width) return <p>前三行没有数据，请核对工作表和列号。</p>;
  const missing = columns.filter(key => sheet.missing.includes(key.replace('_column', '')));
  return <>
    <div className="biore-scroll" tabIndex={0}>
      <table><caption>{sheet.name} · 前三行预览</caption>
        <thead><tr><th>行号</th>{Array.from({length: width}, (_, i) => <th key={i}>{columnLetter(i + 1)}</th>)}</tr></thead>
        <tbody>{rows.map((row, i) => <tr key={i}><th scope="row">{i + 1}</th>
          {Array.from({length: width}, (_, j) => <td key={j}>{row[j]}</td>)}</tr>)}</tbody>
      </table>
    </div>
    {!!missing.length && <p>未自动识别 {missing.map(key => columnNames[key]).join('、')}，请核对下方设置。</p>}
  </>;
}

interface Props {
  inspection: Inspection;
  disabled: boolean;
  onConfirm: (mapping: Mapping) => void;
}

export default function BioreMappingForm({inspection: {sheets}, disabled, onConfirm}: Props) {
  const [sheet, setSheet] = useState(sheets[0]);
  const [draft, setDraft] = useState(() => mappingDraft(sheet));
  const [confirmed, setConfirmed] = useState(false);
  function edit(change: Partial<Draft>) {
    setConfirmed(false);
    setDraft(previous => ({...previous, ...change}));
  }
  const mapping = validateMapping(sheet, draft);
  return <fieldset disabled={disabled}>
    <legend>核对工作表和列映射</legend>
    <label>机制工作表
      <select value={sheet.name} onChange={event => {
        const next = sheets[event.target.selectedIndex];
        setSheet(next);
        edit(mappingDraft(next));
      }}>{sheets.map(item => <option key={item.name}>{item.name}</option>)}</select>
    </label>
    <Sample sheet={sheet}/>
    <div className="biore-fields">
      {(Object.keys(rowNames) as (keyof typeof rowNames)[]).map(key => <label key={key}>{rowNames[key]}
        <input type="number" min="1" value={draft[key]} onChange={event => edit({[key]: event.target.value})}/>
      </label>)}
    </div>
    <p>按预览填写列字母。没有对应内容时，请勾选声明。</p>
    <div className="biore-fields">{columns.map(key => {
      const flag = declarations[key as keyof typeof declarations];
      return <div key={key}>
        <label>{columnNames[key]}列
          <input value={draft[key]} maxLength={3} disabled={flag && draft[flag]}
            onChange={event => edit({[key]: event.target.value.toUpperCase()})}/>
        </label>
        {flag && <label className="biore-check"><input type="checkbox" checked={draft[flag]}
          onChange={event => edit({[flag]: event.target.checked, [key]: ''})}/>无{columnNames[key]}</label>}
      </div>;
    })}</div>
    <label>加赠规则工作表（可选）
      <select disabled={draft.no_order_gift} value={draft.order_gift_sheet}
        onChange={event => edit({order_gift_sheet: event.target.value})}>
        <option value="">不补选</option>
        {sheets.map(item => <option key={item.name}>{item.name}</option>)}
      </select>
    </label>
    <label className="biore-check"><input type="checkbox" checked={draft.no_order_gift}
      onChange={event => edit({no_order_gift: event.target.checked, order_gift_sheet: ''})}/>无订单加赠</label>
    {typeof mapping === 'string' && <p role="status">{mapping}</p>}
    <label className="biore-check"><input type="checkbox" disabled={typeof mapping === 'string'}
      checked={confirmed} onChange={event => setConfirmed(event.target.checked)}/>已确认工作表、行范围和列映射</label>
    <button className="dw-button" type="button" disabled={!confirmed || typeof mapping === 'string'}
      onClick={() => { if (confirmed && typeof mapping !== 'string') onConfirm(mapping); }}>开始复查</button>
  </fieldset>;
}
