"""Adapters for existing localhost APIs. Never retry a task creation after timeout."""
import time
from .agent import HttpRunAdapter

def normalize_http(tool,raw):
    if tool=='anf':
        complete=raw.get('state')=='COMPLETED' and not raw.get('errors') and not raw.get('log_failed') and raw.get('archive_status')!='FAILED'
        product=raw.get('product_check',{}).get('status');conflict=raw.get('conflict_check',{}).get('status')
        complete=bool(complete and product in ('MATCH','MISMATCH') and conflict in ('CLEAR','CONFLICT'))
        outcome='UNKNOWN' if not complete else 'FAIL' if product=='MISMATCH' or conflict=='CONFLICT' else 'PASS'
    else:
        run=raw.get('run',{});report=run.get('report',{})
        complete=bool(run.get('status')=='COMPLETED' and run.get('finalization',{}).get('stage')=='complete' and not report.get('counts',{}).get('UNKNOWN') and not report.get('gift_rule_counts',{}).get('UNKNOWN') and not report.get('connection_gap') and report.get('checked',0)>0 and report.get('checked')==report.get('expected'))
        outcome=report.get('conclusion') if complete and report.get('conclusion') in ('PASS','FAIL') else 'UNKNOWN'
        complete=complete and outcome!='UNKNOWN'
    return {'complete':complete,'outcome':outcome,'details':raw}

class LocalHttpReview:
    def __init__(self,tool,client,local_input,request,timeout=900,start_guard=None,failure_event=None,before_start=None):
        self.tool,self.client,self.local_input,self.request,self.timeout=tool,client,local_input,request,timeout
        self.adapter=HttpRunAdapter(tool,client)
        self.start_guard=start_guard or (lambda action:action())
        self.failure_event=failure_event
        self.before_start=before_start
    def ensure_lease(self):
        if self.failure_event is not None and self.failure_event.is_set():raise RuntimeError('LEASE_OUTCOME_UNKNOWN')
    def standard(self):
        path=('/api/p4-standards/' if self.tool=='anf' else '/api/v1/p4-standards/')+self.local_input
        r=self.client.get(path);r.raise_for_status();return r.json()['standard_sha256']
    def __call__(self,task):
        key='workbook_id' if self.tool=='anf' else 'plan_id'
        if self.request.get(key)!=self.local_input:raise ValueError('LOCAL_INPUT_BINDING_MISMATCH')
        if task['tool']!=self.tool or self.standard()!=task['standard_sha256']:raise ValueError('LOCAL_STANDARD_MISMATCH')
        if self.before_start is not None:
            self.ensure_lease()
            self.before_start(task, self.ensure_lease)
            self.ensure_lease()
        created=self.start_guard(lambda:self.adapter.create_run(self.request));created.raise_for_status();run=created.json()
        rid=run['review_id'] if self.tool=='anf' else run['id']
        deadline=time.monotonic()+self.timeout
        while True:
            self.ensure_lease()
            reply=self.adapter.read_run(rid);reply.raise_for_status();raw=reply.json()
            self.ensure_lease()
            state=raw.get('state') if self.tool=='anf' else raw.get('run',{}).get('status')
            active=state in ('PREPARED','PENDING','QUEUED','RUNNING') or (self.tool=='biore' and state=='COMPLETED' and raw.get('run',{}).get('finalization',{}).get('stage')!='complete')
            if not active:
                returned_id=raw.get('review_id') if self.tool=='anf' else raw.get('run',{}).get('id')
                if returned_id!=rid:raise ValueError('LOCAL_RUN_BINDING_MISMATCH')
                if self.standard()!=task['standard_sha256']:raise ValueError('LOCAL_STANDARD_CHANGED')
                self.ensure_lease()
                return {**normalize_http(self.tool,raw),**{k:task[k] for k in ('task_id','tool','standard_sha256')}}
            if time.monotonic()>=deadline:raise TimeoutError('LOCAL_TASK_OUTCOME_UNKNOWN')
            if self.failure_event is not None:self.failure_event.wait(.1)
            else:time.sleep(.1)
