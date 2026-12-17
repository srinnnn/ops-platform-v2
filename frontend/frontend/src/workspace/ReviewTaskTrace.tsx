import React from 'react';
import type {ReviewAuditTrace} from '../api/reviewAuditTrace';

const receiptStates={PENDING:'处理中',UNKNOWN:'待核实',COMMITTED:'已生效',NOT_APPLIED:'未生效'};
const outcomes={success:'记录成功',failed:'失败',cancelled:'已取消',partial:'部分完成'};
const actions:Record<string,string>={
  'automation.review_start.approve':'确认复查任务','automation.review_start.poll':'员工机查询待领任务',
  'automation.review_session.approve':'批准复查会话','automation.review_session.redeem':'员工机接收授权',
  'automation.schedule.cancel':'取消定时计划','automation.schedule.dispatch':'定时任务已派发','automation.schedule.block':'定时任务受阻',
  'automation.execution.claim':'领取执行任务',
  'execute':'记录复查操作','file.upload':'上传文件','file.download':'下载文件','execution.display-name.update':'修改任务名称',
  'task-notification.ack':'核对飞书回执','task-notification.create':'设置任务提醒','task-notification.cancel':'取消任务提醒','task-notification.delivery':'发送任务提醒',
  'task-notification.retry':'重试发送任务提醒',
  'automation.expiry':'记录任务到期','automation.execution.submit':'提交任务','automation.execution.cancel':'取消任务',
  'automation.execution.reconciled':'核对任务状态','automation.lease.renew':'延长任务领取有效期',
  'automation.execution.event':'更新任务执行状态','automation.execution.closure':'记录执行结束',
  'automation.review_closure.register':'登记采集停止证明','automation.review_closure.release':'确认采集结束',
  'automation.review_recovery.unlock':'解除复查店铺占用','automation.review_recovery.cancel':'取消未领取的复查任务',
  'automation.review_recovery.release':'核实采集已停止并释放占用',
};
export function reviewActionLabel(action:string):string {
  return Object.hasOwn(actions,action) ? actions[action] : '其他操作';
}
export default function ReviewTaskTrace({trace}:{trace?:ReviewAuditTrace}){
  const receipts=trace?.operation_receipts,audit=trace?.audit_events;
  return <details><summary>关联回执与审计</summary>
    <p>以下仅列出能够确认关联的在线记录，不代表完整历史。</p>
    <h5>操作回执</h5>
    {receipts?.source_state==='AVAILABLE'?<><ul>{receipts.items.map(row=><li key={row.operation_id}><code>{row.operation_id}</code> · {reviewActionLabel(row.operation_type)} · {receiptStates[row.state]} · {row.acknowledgement_state==='ACKNOWLEDGED'?'已确认':'待确认'}</li>)}</ul>
      {receipts.truncated&&<p>此处显示最近 20 条已核实关联的回执。</p>}</>:<p>{receipts?.source_state==='UNAVAILABLE'?'关联回执暂时无法核实。':'尚无可核实的关联回执，不能据此认定没有历史回执。'}</p>}
    <h5>安全审计</h5>
    {audit?.source_state==='AVAILABLE'?<><ul>{audit.items.map(row=><li key={row.event_id}><code>{row.event_id}</code> · {reviewActionLabel(row.action)} · {outcomes[row.outcome]} · {new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',dateStyle:'short',timeStyle:'medium'}).format(new Date(row.occurred_at))}</li>)}</ul>
      {audit.truncated&&<p>此处显示最近 20 条已核实关联的审计。</p>}</>:<p>{audit?.source_state==='UNAVAILABLE'?'关联审计暂时无法核实。':'尚无可核实的关联审计，不能据此认定没有历史记录。'}</p>}
  </details>;
}
