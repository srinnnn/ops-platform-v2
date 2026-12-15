import {ApiError,coreRequest} from './core';

const statuses=['BOUND','NO_NUMBER','REVOKED','NO_PERMISSION','CONFLICT','UNBOUND','DISABLED','UNAVAILABLE'] as const;
export type FeishuIdentity={
  employee_id:string; employee_number:string; status:typeof statuses[number]; binding_id:string; revision:number;
};

export function identityPath(employee:string) {
  if(!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(employee))throw new ApiError(422,'VALIDATION_ERROR');
  return '/employees/'+encodeURIComponent(employee)+'/feishu-identity';
}

export function isIdentity(value:unknown,employee:string):value is FeishuIdentity {
  const row=value as FeishuIdentity|null;
  return !!row && row.employee_id===employee && typeof row.employee_number==='string' &&
    statuses.includes(row.status) && Number.isSafeInteger(row.revision) && row.revision>=1 &&
    typeof row.binding_id==='string' && (!row.binding_id || /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(row.binding_id)) &&
    (row.status!=='BOUND' || !!row.binding_id);
}

export async function readIdentity(employee:string,signal?:AbortSignal) {
  const row=await coreRequest<unknown>(identityPath(employee),{signal});
  if(!isIdentity(row,employee))throw new ApiError(200,'INVALID_RESPONSE');
  return row;
}
