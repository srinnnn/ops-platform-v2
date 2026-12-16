import {useState} from 'react';

const statuses = ['草稿','待审核','审核中','审核通过（初审通过）','排期待确认','已排期待发布（终审通过）','异常','已发布设定','活动中'];
type Column = {index:number;letter:string;label:string;hidden:boolean};
type Suggestion = {headerRow:number;nameColumn?:number;priceColumn?:number;idColumn?:number;fallbackNameColumn?:number};
type Sheet = {name:string;rowCount:number;suggestion:Suggestion};
export type NespressoPreview = {
  name:string;headerRow:number;columns:Column[];sha256:string;
  preview:{row:number;cells:unknown[]}[];
};
export type Inspection = {sha256:string;sheets:Sheet[];selected:NespressoPreview};

export function parameters(fields:FormData, inspection:Inspection) {
  const view=inspection.selected;
  const column=(key:string)=>Number(fields.get(key))||null;
  const mapping={sheet:view.name,headerRow:view.headerRow,nameColumn:column('nameColumn'),
    priceColumn:column('priceColumn'),idColumn:column('idColumn'),fallbackNameColumn:column('fallbackNameColumn')};
  const chosen=[mapping.nameColumn,mapping.priceColumn,mapping.idColumn,mapping.fallbackNameColumn].filter(Boolean);
  if(fields.get('sheet')!==view.name||Number(fields.get('headerRow'))!==view.headerRow)throw Error('请先更新表头预览，再确认列。');
  if(!mapping.nameColumn||!mapping.priceColumn||new Set(chosen).size!==chosen.length||
    chosen.some(id=>!view.columns.some(c=>c.index===id)))throw Error('请为每个字段选择不同的列。');
  const selected=fields.getAll('statuses').map(String);
  const start_date=String(fields.get('start_date')||''),end_date=String(fields.get('end_date')||'');
  if(!selected.length||!start_date||!end_date||start_date>end_date)throw Error('请核对报名起止日期，并至少选择一种状态。');
  return {mapping,source_sha256:inspection.sha256,statuses:selected,start_date,end_date};
}

export function NespressoMapping({inspection,busy,refresh}:{
  inspection:Inspection;busy:boolean;refresh:(sheet:string,row:number)=>void;
}) {
  const view=inspection.selected;
  const [sheet,setSheet]=useState(view.name);
  const [header,setHeader]=useState(String(view.headerRow));
  const info=inspection.sheets.find(s=>s.name===sheet)!;
  const current=view.name===sheet&&Number(header)===view.headerRow;
  const suggested=info.suggestion.headerRow===view.headerRow?info.suggestion:undefined;
  function picker(key:keyof Suggestion,label:string,required=false){
    return <label>{label}<select name={key} required={required} defaultValue={suggested?.[key]||''}>
      <option value="">{required?'请选择':'不使用'}</option>
      {view.columns.map(c=><option key={c.index} value={c.index}>{c.letter} · {c.label||'无标题'}{c.hidden?'（隐藏列）':''}</option>)}
    </select></label>;
  }
  return <fieldset disabled={busy}>
    <legend>淘宝直播报名范围</legend>
    <label>报名开始日期<input type="date" name="start_date" required/></label>
    <label>报名结束日期<input type="date" name="end_date" required/></label>
    <div role="group" aria-label="报名状态">{statuses.map(s=><label key={s}><input type="checkbox" name="statuses" value={s} defaultChecked/>{s}</label>)}</div>
    <label>工作表<select name="sheet" value={sheet} onChange={event=>{
      const next=inspection.sheets.find(s=>s.name===event.target.value)!;
      setSheet(next.name);setHeader(String(next.suggestion.headerRow));
    }}>{inspection.sheets.map(s=><option key={s.name}>{s.name}</option>)}</select></label>
    <label>表头行<input type="number" name="headerRow" value={header} min={1} max={info.rowCount} required onChange={e=>setHeader(e.target.value)}/></label>
    {!current?<button className="dw-button" type="button" disabled={!Number.isInteger(Number(header))||Number(header)<1||Number(header)>info.rowCount}
      onClick={()=>refresh(sheet,Number(header))}>更新表头预览</button>:
      <div key={JSON.stringify([sheet,header])}>
        <div style={{overflowX:'auto',maxWidth:'100%'}}><table><caption>报名价原表预览</caption>
          <tbody>{view.preview.map(row=><tr key={row.row}><th scope="row">{row.row}</th>
            {row.cells.map((v,i)=><td key={i}>{String(v??'')}</td>)}</tr>)}</tbody></table></div>
        {picker('nameColumn','商品名称或规格',true)}{picker('priceColumn','报名价',true)}
        {picker('idColumn','商品 ID')}{picker('fallbackNameColumn','备用规格')}
        <p>商品 ID 缺失时，该行需要人工确认。员工机只读取闪降活动价，不提交报名。</p>
      </div>}
  </fieldset>;
}
