import {ApiError,coreRequest} from './core';

const states=['PENDING','CLAIMED','ACCEPTED','REJECTED','UNKNOWN','CANCELLED','SUPPRESSED','AWAITING','ADVANCE_PENDING'] as const;
export type Delivery={
  notification_id:string; trigger:string; recipient_name:string; status:typeof states[number];
  revision:number; updated_at:string; message_id?:string;
};

export function notificationPath(execution:string) {
  if(!/^[A-Za-z0-9_-]{1,128}$/.test(execution))throw new ApiError(422,'VALIDATION_ERROR');
  return '/me/executions/'+encodeURIComponent(execution)+'/notifications';
}

export async function readDeliveryHistory(execution:string,signal:AbortSignal) {
  const value=await coreRequest<{items:Delivery[]}>(notificationPath(execution)+'/history',{signal});
  if(!Array.isArray(value?.items) || !value.items.every(row=>row &&
    typeof row.notification_id==='string' && /^[a-f0-9]{32}$/.test(row.notification_id) &&
    typeof row.trigger==='string' && /^(REMINDER(:\d{2})?|REVIEW_ADVANCE|WAITING_FOR_USER|RESULT:\d{2}|UNCERTAIN:\d{2})$/.test(row.trigger) &&
    typeof row.recipient_name==='string' && states.includes(row.status) &&
    Number.isSafeInteger(row.revision) && row.revision>0 &&
    typeof row.updated_at==='string' && Number.isFinite(Date.parse(row.updated_at)) &&
    (row.message_id===undefined || typeof row.message_id==='string')) ||
    new Set(value.items.map(row=>row.notification_id)).size!==value.items.length)throw new ApiError(200,'INVALID_RESPONSE');
  return value.items;
}
