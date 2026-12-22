import {describe,expect,it} from 'vitest';
import {readReviewAuditTrace} from './reviewAuditTrace';

const missing=()=>({source_state:'NOT_CONNECTED',items:[],truncated:false});
const receipt=()=>({operation_id:'550e8400-e29b-41d4-a716-446655440001',operation_type:'execution.display-name.update',state:'UNKNOWN',acknowledgement_state:'UNACKNOWLEDGED'});
const audit=()=>({event_id:'audit-1',action:'automation.review-scheduled',occurred_at:'2026-12-07T10:00:00Z',outcome:'success'});
const trace=()=>({coverage:'CONFIRMED_ONLINE_LINKS_ONLY',operation_receipts:{source_state:'AVAILABLE',items:[receipt()],truncated:false},audit_events:{source_state:'AVAILABLE',items:[audit()],truncated:false}});
const time=(v:unknown)=>v==='2026-12-07T10:00:00Z';
describe('同任务的最小在线追溯',()=>{
  it('回执未知和审计成功分别保留，不冒充复查通过或全历史',()=>{
    expect(readReviewAuditTrace(trace(),time)).toEqual(trace());
    expect(readReviewAuditTrace({coverage:'CONFIRMED_ONLINE_LINKS_ONLY',operation_receipts:missing(),audit_events:missing()},time).operation_receipts.source_state).toBe('NOT_CONNECTED');
  });
  it.each([{coverage:'FULL_HISTORY'}, {operation_receipts:{source_state:'NOT_CONNECTED',items:[receipt()],truncated:false}},
    {operation_receipts:{source_state:'AVAILABLE',items:[],truncated:false}},
    {operation_receipts:{source_state:'AVAILABLE',items:[receipt(),receipt()],truncated:false}},
    {operation_receipts:{source_state:'AVAILABLE',items:[{...receipt(),token:'secret'}],truncated:false}},
    {audit_events:{source_state:'AVAILABLE',items:[{...audit(),outcome:'PASS'}],truncated:false}},
    {audit_events:{source_state:'AVAILABLE',items:[{...audit(),occurred_at:'invalid'}],truncated:false}},
    {audit_events:{source_state:'AVAILABLE',items:[{...audit(),details:{private:'not-public'}}],truncated:false}},
    {audit_events:{source_state:'AVAILABLE',items:[audit()],truncated:true}}])('拒绝超出覆盖或最小字段的投影：%j',change=>{
    expect(()=>readReviewAuditTrace({...trace(),...change},time)).toThrow();
  });
});
