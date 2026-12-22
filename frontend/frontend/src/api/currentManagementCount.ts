export type CurrentCount = {count:number; asOf:string};
export function currentCount(value:unknown, field:'count'|'authorized_employee_count'):CurrentCount | null {
  if (!value || typeof value!=='object') return null;
  const row=value as Record<string,unknown>;
  const count=row[field], asOf=row.as_of;
  if (row.state!=='AVAILABLE' || typeof count!=='number' || !Number.isSafeInteger(count) || count<0 ||
      typeof asOf!=='string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(asOf) ||
      !Number.isFinite(Date.parse(asOf))) return null;
  return {count,asOf};
}
export function snapshotTime(value:CurrentCount) {
  return new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',dateStyle:'short',timeStyle:'short'}).format(new Date(value.asOf));
}
