export interface DispatchRow {
  execution_id: string;
  task_id: string;
  brand_id: string;
  application_id: string;
  state: string;
  created_at: string;
}
export interface DispatchPage {
  source: 'core_executions';
  items: DispatchRow[];
  next_cursor: string | null;
}
export interface DispatchSummary {
  source: 'core_executions';
  from: string;
  to: string;
  total: number;
  items: {brand_id: string; application_id: string; state: string; count: number}[];
}
const labels: Record<string,string> = {
  SCHEDULED:'已排期', QUEUED:'排队中', CLAIMED:'已领取', RUNNING:'执行中',
  EXECUTION_COMPLETED:'执行完成', FAILED:'执行失败', CANCELLED:'已取消',
  CANCEL_REQUESTED:'正在取消', EXPIRED:'已过期', OUTCOME_UNKNOWN:'结果待核实'
};
export const dispatchLabel = (state:string) => labels[state] ?? state;
export function dispatchDates(range:string,start:string,end:string) {
  if(range==='custom') return {from:start,to:end};
  const to=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',dateStyle:'short'}).format(new Date());
  const days=range==='30d'?29:range==='7d'?6:0;
  return {from:new Date(Date.parse(to)-days*86400000).toISOString().slice(0,10),to};
}
