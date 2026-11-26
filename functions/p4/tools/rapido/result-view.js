export const RESULT_HEADERS=['货号 / SKU','复核字段','核查位置','实际填写 / 后台值','应为','具体类型','差异与核查说明','人工处理'];
const node=(tag,text,cls)=>{const n=document.createElement(tag);if(text!=null)n.textContent=String(text);if(cls)n.className=cls;return n;};
export function matchesResult(record,filter,query){
  const group=record.status==='一致'?'一致':'不一致';
  return (!filter||group===filter)&&(!query||[record.key,record.sku,record.field,record.kind,record.reason,record.actual,record.expected,record.target?.sheet,record.target?.cell,record.source?.sheet,record.source?.cell].join(' ').toLowerCase().includes(query));
}
function valueCell(value,other,highlight){
  const td=node('td',null,'result-value');
  if(value==null||value===''){td.append(node('span','（空白 / 未提供）','hint'));return td;}
  const text=String(value),reference=other==null?'':String(other);
  if(!highlight||text===reference){td.textContent=text;return td;}
  let start=0,end=0;
  while(start<text.length&&start<reference.length&&text[start]===reference[start])start++;
  while(end<text.length-start&&end<reference.length-start&&text[text.length-1-end]===reference[reference.length-1-end])end++;
  td.append(document.createTextNode(text.slice(0,start)),node('mark',text.slice(start,text.length-end)||'（此处缺少文字）'),document.createTextNode(end?text.slice(-end):''));return td;
}
function locationCell(target,source,targetName,sourceName){
  const cell=node('td',null,'result-location');
  for(const [label,position,name] of [['核查',target,targetName],['依据',source,sourceName]]){
    const line=node('div');line.append(node('strong',label+'：'),node('span',position?`${position.sheet} / ${position.cell||'第 '+position.row+' 行'}`:'未匹配 / 未提供'));
    if(name)line.append(node('span',name,'sub'));cell.append(line);
  }
  return cell;
}
export function appendResultCells(tr,r,{sourceName,targetName,handling}={}){
  const key=node('td',r.key);if(r.sku)key.append(node('span',r.sku,'sub'));
  const difference=r.status==='不一致',reason=r.reason||(r.status==='一致'?'已核对一致。':'请根据核查位置，比对应为值与实际填写值。');
  tr.className=r.status==='一致'?'result-match':['不一致','缺失','冲突'].includes(r.status)?'result-different':'result-unknown';
  tr.append(key,node('td',[r.kind,r.field].filter(Boolean).join(' / ')),locationCell(r.target,r.source,targetName,sourceName),valueCell(r.actual,r.expected,difference),valueCell(r.expected,r.actual,difference),node('td',r.status),node('td',reason,'result-reason'));
  const cell=node('td',null,'issue-handling-cell');
  if(r.status==='一致')cell.textContent='—';
  else if(handling){
    const saved=handling.get(r),label=node('label',null,'issue-handling-label'),input=node('input');input.type='checkbox';input.dataset.issueToggle='';input.checked=!!saved;input.disabled=handling.saving;input.setAttribute('aria-label',`已处理或特殊要求 ${r.key} ${r.sku||''} ${r.kind||''} ${r.field}`);input.onchange=()=>void handling.set(r,input.checked);
    label.append(input,node('span','已处理／特殊要求'));cell.append(label);
    if(saved){tr.className='result-handled';cell.append(node('span','已人工处理','handled-badge'),node('span',new Date(saved.time).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'}),'sub'));}
  }
  tr.append(cell);
}
