"""Local task binding and durable result acceptance; no arbitrary command execution."""
import json, os
from datetime import datetime, timezone
from pathlib import Path
from .platform import Store,TOOLS,digest,canonical,CoreClient

class Agent:
    def __init__(self,store:Store,completion_client=None):
        self.store=store
        self.completion_client=completion_client

    def confirm_start(self,task,assignment):
        if self.completion_client is None:raise ValueError('CORE_START_NOT_CONFIRMED')
        current=self.completion_client.request('GET',f"/automation/executions/{task['execution_id']}",params={'brand_id':task['brand_id']})
        execution=current.get('execution') or {}
        try:
            expires=datetime.fromisoformat(current['lease_expires_at'].replace('Z','+00:00'))
            valid=expires.tzinfo is not None and expires>datetime.now(timezone.utc)
        except (KeyError,TypeError,ValueError,AttributeError):valid=False
        if (execution.get('execution_id')!=task['execution_id'] or execution.get('task_id')!=task['task_id'] or
            execution.get('source_application')!='ops-p4-review' or execution.get('dispatch_state')!='RUNNING' or
            current.get('lease_id')!=assignment['lease_id'] or not valid):
            raise ValueError('CORE_START_NOT_CONFIRMED')

    def confirm_completion(self,task):
        # An event receipt proves durable receipt, including for an expired lease.
        # Only the P4 service owner can read the authoritative execution projection.
        if self.completion_client is None:
            raise ValueError('CORE_COMPLETION_NOT_CONFIRMED')
        current=self.completion_client.request('GET',f"/automation/executions/{task['execution_id']}",params={'brand_id':task['brand_id']})
        execution=current.get('execution',{})
        if (execution.get('execution_id')!=task['execution_id'] or
            execution.get('task_id')!=task['task_id'] or
            execution.get('source_application')!='ops-p4-review' or
            execution.get('dispatch_state')!='EXECUTION_COMPLETED' or
            current.get('result_ref')!=task['task_id']):
            raise ValueError('CORE_COMPLETION_NOT_CONFIRMED')
        return self.store.update({**task,'state':'COMPLETED'},task['revision'])
    def start(self,tid,adapter):
        task=self.store.get(tid)
        if task['state']!='PREPARED':raise ValueError('TASK_ALREADY_STARTED_OR_UNKNOWN')
        task=self.store.update({**task,'state':'RUNNING'},task['revision'])
        try:
            result=adapter(task)
            return self.accept(tid,result)
        except Exception:
            task=self.store.get(tid)
            if task['state']=='RUNNING':self.store.update({**task,'state':'UNKNOWN'},task['revision'])
            raise
    def accept(self,tid,result):
        task=self.store.get(tid)
        required={'task_id','tool','standard_sha256','complete','outcome','details'}
        if set(result)!=required or any(result[k]!=task[k] for k in ('task_id','tool','standard_sha256')):raise ValueError('RESULT_BINDING_MISMATCH')
        if type(result['complete']) is not bool or result['outcome'] not in ('PASS','FAIL','UNKNOWN'):raise ValueError('INVALID_RESULT')
        if task.get('result_sha256')==digest(result):
            saved=json.loads((self.store.root/task['local_result']).read_bytes())
            if digest(saved)!=task['result_sha256']:raise ValueError('LOCAL_RESULT_CHANGED')
            return task
        if task['state']!='RUNNING':raise ValueError('RESULT_NOT_EXPECTED')
        outcome=result['outcome'] if result['complete'] else 'UNKNOWN'
        raw=canonical(result);path=self.store.root/(tid+'.result.json')
        # A completed historical result is never overwritten.
        with path.open('xb') as f:f.write(raw);f.flush();os.fsync(f.fileno())
        state=('RESULT_SAVED' if task.get('execution_id') else 'COMPLETED') if result['complete'] else 'UNKNOWN'
        return self.store.update({**task,'state':state,'review_outcome':outcome,'result_sha256':digest(result),'local_result':path.name},task['revision'])
    def interrupt(self,tid):
        task=self.store.get(tid)
        if task['state']=='RUNNING':return self.store.update({**task,'state':'UNKNOWN'},task['revision'])
        return task

    def execute_assignment(self,assignment,resource_client,adapter,*,adapter_guards_handoff=False):
        tid=assignment['task_id'];task=self.store.get(tid)
        if task['state']!='QUEUED' or task.get('execution_id')!=assignment['execution_id'] or assignment['payload_ref']!=tid or assignment['brand_id']!=task['brand_id'] or assignment['application_id']!=task['application_id']:
            raise ValueError('ASSIGNMENT_BINDING_MISMATCH')
        task=self.store.update({**task,'state':'RUNNING'},task['revision'])
        report={**assignment,'message_type':'EXECUTION_REPORT','progress':0,'result_ref':None,'error_code':None}
        try:
            def send(state,index):
                resource_client.request('POST',f"/automation/executions/{assignment['execution_id']}/events",json={**report,'status':state,'event_id':tid+'-'+str(index),'event_revision':index,'progress':100 if index==4 else 1,'result_ref':tid if index>=3 else None,'error_code':'LOCAL_REVIEW_INCOMPLETE' if state=='OUTCOME_UNKNOWN' else None})
            send('RUNNING',1)
            self.confirm_start(task,assignment)
            # Runtime rejects an observed lease failure at startup admission.
            result=(adapter(task) if adapter_guards_handoff or not hasattr(resource_client,'run_start')
                    else resource_client.run_start(lambda:adapter(task)))
            final=self.accept(tid,result)
            if final['state']=='UNKNOWN':
                send('OUTCOME_UNKNOWN',2)
            else:
                send('UPLOAD_PENDING',2);send('VALIDATING',3);send('EXECUTION_COMPLETED',4)
                final=self.confirm_completion(final)
            return final
        except Exception:
            current=self.store.get(tid)
            if current['state'] in ('RUNNING','RESULT_SAVED'):
                self.store.update({**current,'state':'UNKNOWN','observed_outcome':current.get('review_outcome'),'review_outcome':'UNKNOWN'},current['revision'])
            raise

    def begin_external(self,assignment,resource_client):
        tid=assignment['task_id'];task=self.store.get(tid)
        if task['state']!='QUEUED' or task.get('execution_id')!=assignment['execution_id'] or assignment['payload_ref']!=tid or assignment['brand_id']!=task['brand_id'] or assignment['application_id']!=task['application_id']:
            raise ValueError('ASSIGNMENT_BINDING_MISMATCH')
        report={**assignment,'message_type':'EXECUTION_REPORT','status':'RUNNING','event_id':tid+'-1','event_revision':1,'progress':1,'result_ref':None,'error_code':None}
        try:
            resource_client.request('POST',f"/automation/executions/{assignment['execution_id']}/events",json=report)
            self.confirm_start(task,assignment)
            return self.store.update({**task,'state':'RUNNING','assignment':assignment},task['revision'])
        except Exception:
            current=self.store.get(tid)
            if current['state']=='QUEUED':self.store.update({**current,'state':'UNKNOWN','review_outcome':'UNKNOWN'},current['revision'])
            raise

    def finalize_external(self,tid,resource_client):
        task=self.store.get(tid)
        if task['state'] not in ('RESULT_SAVED','UNKNOWN') or not task.get('assignment') or not task.get('local_result'):
            raise ValueError('LOCAL_RESULT_NOT_READY')
        saved=json.loads((self.store.root/task['local_result']).read_bytes())
        if digest(saved)!=task['result_sha256']:raise ValueError('LOCAL_RESULT_CHANGED')
        if task['state']=='UNKNOWN' and saved['complete']:
            raise ValueError('CORE_RECONCILIATION_REQUIRED')
        assignment=task['assignment']
        statuses=[(2,'OUTCOME_UNKNOWN')] if task['state']=='UNKNOWN' else [(2,'UPLOAD_PENDING'),(3,'VALIDATING'),(4,'EXECUTION_COMPLETED')]
        try:
            for index,status in statuses:
                resource_client.request('POST',f"/automation/executions/{assignment['execution_id']}/events",json={**assignment,'message_type':'EXECUTION_REPORT','status':status,'event_id':tid+'-'+str(index),'event_revision':index,'progress':100 if index==4 else 1,'result_ref':tid if index>=3 else None,'error_code':'LOCAL_REVIEW_INCOMPLETE' if status=='OUTCOME_UNKNOWN' else None})
            return self.confirm_completion(task) if saved['complete'] else task
        except Exception:
            self.store.update({**task,'state':'UNKNOWN','observed_outcome':task.get('review_outcome'),'review_outcome':'UNKNOWN'},task['revision'])
            raise

class HttpRunAdapter:
    """Explicit endpoint allowlist for the two existing HTTP tools."""
    def __init__(self,tool,client):
        if tool not in ('anf','biore'):raise ValueError('HTTP_TOOL_REQUIRED')
        self.tool,self.client=tool,client
    def create_run(self,payload):
        return self.client.post('/api/reviews' if self.tool=='anf' else '/api/v1/runs',json=payload)
    def read_run(self,run_id):
        if not run_id or any(x not in 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_' for x in run_id):raise ValueError('INVALID_RUN_ID')
        return self.client.get(('/api/reviews/' if self.tool=='anf' else '/api/v1/runs/')+run_id)
