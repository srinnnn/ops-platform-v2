"""Durable summary-only audit delivery. Original evidence stays in the tool."""
from datetime import datetime,timezone

def publish_result(store,tid,client):
    task=store.get(tid)
    if task.get('audit_receipt'):return task
    if task['state'] not in ('COMPLETED','UNKNOWN'):raise ValueError('RESULT_AUDIT_NOT_READY')
    if client.request('GET','/me')['employee_id']!=task['employee_id']:
        raise ValueError('SERVICE_DELEGATION_MISMATCH')
    if not task.get('audit_pending'):
        event={'event_id':tid+'.result','event_type':'review.result','occurred_at':datetime.now(timezone.utc).isoformat(timespec='microseconds').replace('+00:00','Z'),
               'actor_id':task['employee_id'],'brand_id':task['brand_id'],'module_id':'P4','application_id':task['application_id'],
               'action':'execute','resource_type':'review','resource_id':tid,'task_id':tid,'correlation_id':tid,
               'status':'partial' if task['state']=='UNKNOWN' or task['review_outcome']=='UNKNOWN' else 'failed' if task['review_outcome']=='FAIL' else 'success',
               'duration_ms':0,'error_code':None,'error_summary':None,'source_application':'ops-p4-review','event_schema_version':1}
        task=store.update({**task,'audit_pending':event},task['revision'])
    receipt=client.request('POST','/audit-events',json=task['audit_pending'])
    # Keep the exact event for idempotent replay after an uncertain response.
    return store.update({**task,'audit_receipt':receipt},task['revision'])
