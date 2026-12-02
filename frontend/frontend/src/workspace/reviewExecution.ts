export const executionStates = new Map<string, { label: string; step?: number; tone?: 'waiting' | 'interrupted' }>([
  ['AWAITING_UPLOAD', { label: '待保存原表', step: 1 }],
  ['AWAITING_CONFIRMATION', { label: '待核对并开始', step: 1 }],
  ['PREPARED', { label: '待绑定与派发', step: 1 }],
  ['DISPATCHING', { label: '正在确认派发', step: 2 }],
  ['QUEUED', { label: '排队中', step: 2 }],
  ['PENDING', { label: '待执行', step: 2 }],
  ['WAITING_LOGIN', { label: '等待登录', tone: 'waiting' }],
  ['RUNNING', { label: '执行中', step: 3 }],
  ['COMPLETED', { label: '执行完成', step: 4 }],
  ['SUCCEEDED', { label: '执行成功', step: 4 }],
  ['FAILED', { label: '执行失败', tone: 'interrupted' }],
  ['CANCELLED', { label: '已取消', tone: 'interrupted' }],
]);
