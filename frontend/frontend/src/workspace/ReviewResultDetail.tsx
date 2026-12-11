import React from 'react';
import type {ReviewResultStatus, ReviewDifference, ReviewProductSheet} from '../api/reviewCollections';
import './review-result.css';

const amount=(value:number|null)=>value===null?'未知':value.toLocaleString('zh-CN');
const productLabels={MATCH:'一致',MISMATCH:'存在差异',UNKNOWN:'待核实'};
const labelLabels={CLEAR:'未发现冲突',CONFLICT:'存在冲突',UNKNOWN:'待核实'};
const time=(value:string)=>new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',dateStyle:'short',timeStyle:'medium'}).format(new Date(value));

function Difference({title,value}:{title:string;value:ReviewDifference}) {
  return <div><h5>{title} · {amount(value.total)}</h5>
    {value.items.length>0&&<ul>{value.items.map(code=><li key={code}><code>{code}</code></li>)}</ul>}
    {value.total===null&&<p>完整数量尚未核实。</p>}
    {value.truncated&&<p>此处仅列出部分明细，完整清单保留在结果包中。</p>}
  </div>;
}
function Duplicates({title,value}:{title:string;value:ReviewProductSheet['file_duplicates']}) {
  return <div><h5>{title} · {amount(value.total)} 种编号</h5>
    {value.items.length>0&&<ul>{value.items.map(item=><li key={item.code}><code>{item.code}</code> · 出现 {amount(item.count)} 次</li>)}</ul>}
    {value.total===null&&<p>重复编号范围尚未核实。</p>}
    {value.truncated&&<p>此处仅列出部分重复编号，完整清单保留在结果包中。</p>}
  </div>;
}

export default function ReviewResultDetail({result}:{result:ReviewResultStatus|undefined}) {
  if(!result||result.source_state!=='AVAILABLE')return <section aria-label="复查结果"><h4>复查结果</h4>
    <p role="status">{result?.source_state==='UNAVAILABLE'?'复查结果暂时无法核实，请稍后重新读取。':'尚未收到可核实的商品和标签复查结果。'}</p></section>;
  const products=result.products,labels=result.labels;
  return <section className="review-result-detail" aria-label="复查结果">
    <h4>商品与标签复查</h4>
    {!result.complete&&<p role="status">本次复查尚不完整，以下为已取得的分项结果，不能作为最终通过结论。</p>}
    <section aria-label="商品清单差异"><h5>商品清单 · {productLabels[products.status]}</h5>
      <p>工作表 {amount(products.sheets_total)} 个 · {products.complete?'核对完整':'完整性待核实'}</p>
      {products.sheets.length>0&&<div className="station-table" role="region" aria-label="工作表核对明细" tabIndex={0}><table>
        <thead><tr>{['工作表','原表行数','原表独立商品','采集记录','采集独立商品','匹配商品','原表重复行','采集重复行','结论'].map(label=><th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>{products.sheets.map(sheet=><tr key={sheet.sheet_name}><th scope="row">{sheet.sheet_name}</th>
          <td>{amount(sheet.file_product_rows)}</td><td>{amount(sheet.file_unique_count)}</td><td>{amount(sheet.backend_record_count)}</td>
          <td>{amount(sheet.backend_unique_count)}</td><td>{amount(sheet.matched_count)}</td><td>{amount(sheet.file_duplicate_count)}</td>
          <td>{amount(sheet.backend_duplicate_count)}</td><td>{productLabels[sheet.status]}</td></tr>)}</tbody></table></div>}
      {products.sheets.map(sheet=><details key={sheet.sheet_name}><summary>{sheet.sheet_name} · 差异与重复明细</summary>
        {sheet.stage&&<p>累计基准：{sheet.stage.baseline_sheet} · 基准独立商品 {amount(sheet.stage.baseline_unique_count)} · 新增 {amount(sheet.stage.added_count)}</p>}
        <Difference title="原表有、活动无" value={sheet.missing_in_activity}/>
        <Difference title="活动有、原表无" value={sheet.extra_in_activity}/>
        <Duplicates title="原表重复" value={sheet.file_duplicates}/><Duplicates title="采集重复" value={sheet.backend_duplicates}/>
      </details>)}
      {products.truncated&&<p>此处仅显示部分工作表，完整结果请查看结果包。</p>}
    </section>
    <section aria-label="活动标签冲突"><h5>活动标签 · {labelLabels[labels.status]}</h5>
      <p>冲突 {amount(labels.conflicts_total)} 组 · {labels.complete?'核对完整':'完整性待核实'}</p>
      {labels.conflicts.length>0&&<div className="station-table" role="region" aria-label="标签冲突明细" tabIndex={0}><table>
        <thead><tr><th scope="col">标签</th><th scope="col">关联活动</th><th scope="col">重叠开始（北京时间）</th><th scope="col">重叠结束（北京时间）</th></tr></thead>
        <tbody>{labels.conflicts.map(conflict=><tr key={JSON.stringify(conflict.activity_ids)}><th scope="row">{conflict.label}</th>
          <td>{conflict.activities.map(activity=><div key={activity.activity_id}><code>{activity.activity_id}</code> · {activity.name}
            <small>{time(activity.start)} 至 {time(activity.end)}</small></div>)}</td>
          <td>{time(conflict.overlap_start)}</td><td>{time(conflict.overlap_end)}</td></tr>)}</tbody></table></div>}
      {!labels.complete&&labels.observed_conflicts>0&&<p>当前已观察到 {amount(labels.observed_conflicts)} 组冲突，完整数量尚未核实。</p>}
      {labels.truncated&&<p>此处仅显示部分冲突，完整明细保留在结果包中。</p>}
    </section>
  </section>;
}
