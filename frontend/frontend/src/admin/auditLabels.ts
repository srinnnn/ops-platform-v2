type EventRow = Record<string, unknown>;

const managementActions = new Map([
  ['p1.combined.create', '创建 AF 与 HCO 合并日报'],
  ['p1.combined.source', '替换合并日报来源'],
  ['p1.combined.draft', '保存合并日报草稿'],
  ['p2.workbench.image.save', '保存工作台图片'],
  ['p3.sort.review.create', '创建排序图片复核批次'],
  ['p3.sort.review.update', '更新排序图片复核批次'],
  ['p3.sort.request', '登记排序采集任务'],
  ['p3.sort.capture', '保存排序采集结果'],
  ['p3.sort.queue', '排序任务排队'],
  ['p3.sort.execution', '记录排序执行状态'],
  ['biore.report_rules.publish', '发布碧柔日报规则'],
  ['automation.review_start.poll', '查询待领任务'],
  ['automation.execution.claim', '领取任务'],
  ['platform_dictionary.read', '查看平台数据字典'],
  ['field_dictionary.read', '查看品牌字段字典'],
  ['field_dictionary.import', '导入字段字典'],
  ['field_dictionary.publish', '发布字段字典'],
  ['employee-device.approve', '批准设备绑定'],
  ['employee-device.redeem', '完成设备绑定'],
  ['employee-device.refresh', '更新设备连接凭据'],
  ['employee-device.revoke', '解除设备登记'],
  ['automation.review_recovery.unlock', '解除复查店铺占用'],
  ['automation.review_recovery.cancel', '取消未领取的复查任务'],
  ['file.upload', '上传文件'],
  ['file.download', '请求下载文件'],
  ['task-notification.create', '设置任务提醒'],
  ['task-notification.cancel', '取消任务提醒'],
  ['task-notification.delivery', '记录提醒投递状态'],
  ['warehouse.dataset.register', '登记数仓数据集'],
  ['warehouse.dataset.grant', '变更数仓数据集权限'],
  ['warehouse.query', '查询数仓数据'],
  ['warehouse.write.accepted', '受理数仓写入'],
  ['warehouse.write.result', '核实数仓写入结果'],
  ['warehouse.write.readback', '回查确认数仓已写入'],
]);
const deliveryStates = new Map([
  ['ACCEPTED', '飞书已受理'],
  ['REJECTED', '飞书已拒绝'],
  ['PENDING', '等待投递'],
  ['SUPPRESSED', '已停止投递'],
  ['UNKNOWN', '投递结果待确认'],
]);

export function auditAction(row: EventRow) {
  if (typeof row.action !== 'string') return undefined;
  if (row.category === 'MANAGEMENT') return managementActions.get(row.action) ?? row.action;
  if (row.category === 'BUSINESS' && row.action === 'execute') {
    const details = row.details as EventRow | undefined;
    if (row.source_application === 'ops-p4-review' && details?.event_type === 'review.result.difference' && details.review_outcome === 'FAIL') {
      return '执行复查（发现业务差异）';
    }
    if (row.source_application === 'ops-p1-data' && details?.event_type === 'REPORT_COMPLETED') return '生成日报';
    return '执行业务';
  }
  if (row.category === 'AUTHENTICATION' && row.action === 'identity.login.success') return '登录成功';
  if (row.category === 'AUTHENTICATION' && row.action === 'identity.login.failed') return '登录失败';
  return row.action;
}

// A successful status update can still describe an unconfirmed delivery.
export function auditResult(row: EventRow) {
  if (row.category === 'BUSINESS' && row.source_application === 'ops-p4-review' &&
      row.action === 'execute' && row.status === 'partial' &&
      (row.details as EventRow | undefined)?.event_type === 'review.result') return '复查结果待确认';
  if (row.category !== 'MANAGEMENT') return undefined;
  if (row.action === 'task-notification.delivery' && row.status === 'success') {
    const status = (row.details as EventRow | undefined)?.delivery_status;
    return typeof status === 'string' ? deliveryStates.get(status) ?? '投递结果待确认' : '已记录状态';
  }
  if (row.action === 'warehouse.write.result' && row.status === 'partial') return '写入结果待确认';
  if (row.status === 'SUCCEEDED') return '成功';
}
