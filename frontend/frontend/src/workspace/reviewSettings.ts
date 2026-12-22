import type {OperationReceipt} from '../api/operations';
import type {NotificationPreference,TaskNotification} from '../api/taskNotifications';

// Core creates one immutable reminder per execution. Claim and delivery each
// advance its revision. A not-sent retry returns to PENDING after both steps.
// Cancelling disables the reminder and requires its own exact receipt.
export function confirmsReviewNotice(receipt:OperationReceipt,notice:TaskNotification,execution:string){
  const ref=receipt.result_ref;
  if(receipt.state!=='COMMITTED'||receipt.acknowledgement_state!=='ACKNOWLEDGED'||
    receipt.acknowledgement_mode!=='OBJECT_VERIFIED'||!ref||ref.type!=='task-notification'||ref.id!==notice.notification_id||
    ref.execution_id!==execution||notice.execution_id!==execution||notice.status==='UNKNOWN')return false;
  if(receipt.operation_type==='task-notification.cancel')
    return notice.enabled===false&&ref.revision===notice.revision;
  if(receipt.operation_type!=='task-notification.create'||ref.revision!==1||notice.enabled!==true)return false;
  switch(notice.status){
    case 'CLAIMED':return notice.revision%2===0;
    case 'ACCEPTED':
    case 'REJECTED':return notice.revision>=3&&notice.revision%2===1;
    case 'PENDING':
    case 'SUPPRESSED':return notice.revision%2===1;
    default:return false;
  }
}

export function sameReviewNotice(notice:TaskNotification,preference:NotificationPreference){
  return notice.recipient_id===preference.recipient_id&&notice.include_result===preference.include_result&&
    JSON.stringify(notice.additional_recipient_ids)===JSON.stringify(preference.additional_recipient_ids)&&
    notice.immediate===(preference.remind_at===undefined)&&
    (!preference.remind_at||Date.parse(notice.remind_at)===Date.parse(preference.remind_at));
}
