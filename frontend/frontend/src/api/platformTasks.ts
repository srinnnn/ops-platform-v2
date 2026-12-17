import {validExecutionName} from './executionNames';
export const platformTasksChanged = 'portal-platform-tasks-changed';
export interface DispatchRow {
  execution_id: string;
  task_id: string;
  display_name?:string;
  brand_id: string;
  application_id: string;
  state: string;
  created_at: string;
  scheduled_for?: string;
  execution_device?: 'browser'|'employee';
  schedule_status?: 'BLOCKED';
}
export type TaskCounts = Record<'all'|'pending'|'running'|'waiting'|'failed',number>;
export interface DispatchPage {
  counts?:TaskCounts;
  source: 'core_executions';
  items: DispatchRow[];
  next_cursor: string | null;
}

export type DispatchModule = 'P1' | 'P2' | 'P3' | 'P4';
const dispatchModules: ReadonlySet<string> = new Set(['P1','P2','P3','P4']);
export const isDispatchModule = (value: unknown): value is DispatchModule =>
  typeof value === 'string' && dispatchModules.has(value);

export interface DispatchSummary {
  source: 'core_executions';
  from: string;
  to: string;
  total: number;
  items: {brand_id: string; application_id: string; module_id?: DispatchModule; state: string; count: number}[];
}
const labels: Record<string,string> = {
  SCHEDULED:'已排期', QUEUED:'排队中', CLAIMED:'已领取', RUNNING:'执行中',
  UPLOAD_PENDING:'待上传', VALIDATING:'核验中', WAITING_FOR_USER:'等待员工确认', AUTH_EXPIRED:'登录已过期',
  EXECUTION_COMPLETED:'执行完成', FAILED:'执行失败', CANCELLED:'已取消',
  CANCEL_REQUESTED:'正在取消', CLEANUP_PENDING:'等待清理', EXPIRED:'已过期', OUTCOME_UNKNOWN:'结果待核实'
};
export const dispatchLabel = (state:string) => labels[state] ?? state;
export const dispatchBlocked = (row: DispatchRow) => row.state==='CANCELLED' && row.schedule_status==='BLOCKED';
export function dispatchDates(range:string,start:string,end:string) {
  if(range==='custom') return {from:start,to:end};
  const to=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',dateStyle:'short'}).format(new Date());
  const days=range==='90d'?89:range==='30d'?29:range==='7d'?6:0;
  return {from:new Date(Date.parse(to)-days*86400000).toISOString().slice(0,10),to};
}

export function taskTitle(row:Pick<DispatchRow,'display_name'|'task_id'|'execution_id'>){
  return validExecutionName(row.display_name)?row.display_name:row.task_id || row.execution_id;
}
