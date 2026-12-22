import React from 'react';
import type {ReviewCollection} from '../api/reviewCollections';

export default function ReviewInputDetail({task}:{task:ReviewCollection}) {
  const synthetic = task.collection_source_mode === 'SIT_SYNTHETIC_ACCEPTANCE';
  const browser=task.execution_device==='browser';
  const input=task.review_input,device=browser?undefined:task.execution_source;
  return <>
    {browser&&<dl><dt>执行设备</dt><dd>浏览器插件</dd></dl>}
    {input&&<details><summary>原始复查设置</summary>{input.source_state!=='AVAILABLE'
      ?<p>{input.source_state==='NOT_CONNECTED'?'此任务尚无可核实的原始设置。':'原始设置暂无法完整显示，请查看已归档原表与输入文件。'}</p>
      :<><dl><dt>活动编号</dt><dd>{input.parameters.activity_id}</dd><dt>工作表</dt><dd>{input.parameters.sheets.join('、')}</dd>
        <dt>累计基准</dt><dd>{input.parameters.baseline_sheet??'不使用累计基准'}</dd>
        {synthetic && <><dt>核准采集来源</dt><dd>SIT合成联调</dd></>}
        <dt>{synthetic || browser ? '设置的读取方式' : '采集来源'}</dt><dd>{input.parameters.product_source==='DATA_QUERY'?'业务系统查询':'业务页面读取'}</dd>
        <dt>原表摘要</dt><dd><code>{input.standard_sha256}</code></dd><dt>规则版本</dt><dd>{input.rule_version}</dd></dl>
        {input.parameters.filters.map(filter=><div key={filter.sheet_name}><h5>{filter.sheet_name} · 筛选条件</h5>
          <p>筛选标记：{filter.price_flags.join('、') || '不限'}</p>
          {filter.columns.map(column=><p key={column.column_index}>第 {column.column_index+1} 列：{column.values.map(value=>value==='null:'?'空单元格':value==='s:'?'空文本':value.slice(value.indexOf(':')+1)).join('、')}</p>)}</div>)}</>}
    </details>}
    {device?.source_state==='AVAILABLE'&&<details><summary>当前员工机登记</summary><dl><dt>设备编号</dt><dd>{device.resource_id}</dd>
      <dt>执行协议版本</dt><dd>{device.worker_protocol_version}</dd>
      {device.observed_at&&<><dt>最近心跳</dt><dd>{new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',dateStyle:'short',timeStyle:'medium'}).format(new Date(device.observed_at))}</dd></>}</dl></details>}
    {device?.source_state==='UNAVAILABLE'&&<p role="status">当前执行设备登记暂无法核实。</p>}
    {device?.source_state==='NOT_CONNECTED'&&<p role="status">尚无可核实的执行设备登记。</p>}
  </>;
}
