"""One-shot local Agent execution; real device identity remains unavailable."""
from __future__ import annotations
import json,threading,uuid,time
from contextlib import closing, nullcontext
from queue import SimpleQueue
from pathlib import Path
from datetime import datetime,timezone
from urllib.parse import urlsplit
import httpx
from .platform import Store,CoreClient
from .agent import Agent
from .adapters import LocalHttpReview
from .audit import publish_result
from .archive_sources import ARCHIVE_ERRORS, read_saved_result
from .biore_archive import BioreArchive
from .biore_handoff import submit_biore_package
from .anf_archive import AnfArchive
from .external_archive import BrowserFileArchive
from .rituals_archive import RitualsFileArchive
from .core_files import CoreFiles, FileArchiveError, ServiceFileArchive
from .file_archive import PHASES, TaskFileArchive, error_code


from .collector_transport import CollectorSession

class LeasedClient:
    def __init__(self,client,resource,assignment,revision,on_failure=None):
        self.client,self.resource,self.assignment,self.revision=client,resource,assignment,revision
        self.lock=threading.Lock();self.start_lock=threading.RLock()
        self.failure=threading.Event();self.failed=False;self.on_failure=on_failure
    def _fail(self):
        # Publishing failure and issuing a bounded local handoff use the same
        # lock. The network request lock is not held while waiting here.
        with self.start_lock:
            self.failure.set()
            self.failed=True
        if self.on_failure:self.on_failure()
    def run_start(self,action):
        # The handoff must return promptly; never hold this lock while polling.
        with self.start_lock:
            if self.failure.is_set() or self.failed:raise RuntimeError('LEASE_NOT_CONFIRMED')
            return action()
    def announce_external(self,mailbox,info):
        # Only an in-process nonblocking mailbox is accepted inside the lock;
        # consuming an already enqueued URL is a separate operation.
        if type(mailbox) is not SimpleQueue:raise ValueError('EXTERNAL_LAUNCH_MAILBOX_REQUIRED')
        with self.start_lock:
            if self.failure.is_set() or self.failed:raise RuntimeError('LEASE_NOT_CONFIRMED')
            mailbox.put(info)
    def request(self,method,path,**kwargs):
        try:
            with self.lock:
                if self.failure.is_set():raise RuntimeError('LEASE_NOT_CONFIRMED')
                result=self.client.request(method,path,**kwargs)
                if 'execution_revision' in result:self.revision=result['execution_revision']
                return result
        except Exception:
            self._fail();raise
    def renew(self):
        try:
            with self.lock:
                if self.failure.is_set():raise RuntimeError('LEASE_NOT_CONFIRMED')
                a=self.assignment
                resource=self.client.request('GET','/automation/resources/'+self.resource)
                self.client.request('POST',f'/automation/resources/{self.resource}/heartbeats',json={'resource_generation':1,'expected_revision':resource['revision'],'event_id':uuid.uuid4().hex,'runtime_version':'1.0.0','observed_at':datetime.now(timezone.utc).isoformat(timespec='microseconds').replace('+00:00','Z')})
                result=self.client.request('POST',f"/automation/executions/{a['execution_id']}/lease-renewals",json={'resource_id':self.resource,'resource_generation':1,'lease_id':a['lease_id'],'fencing_token':a['fencing_token'],'expected_revision':self.revision,'idempotency_key':uuid.uuid4().hex})
                self.revision=result['revision']
        except Exception:
            self._fail();raise

class LocalRuntime:
    RENEW_INTERVAL=15
    def __init__(self,config,*,biore_file_service=None):
        if config['mode']!='local_synthetic':raise ValueError('REAL_DEVICE_IDENTITY_CONTRACT_PENDING')
        self.cfg=config;self.store=Store(config['root'])
        self.biore_file_service=biore_file_service
        self.completion_client=CoreClient(config['core_url'],config.get('service_identity','service'),mode=config['mode'])
        self.agent=Agent(self.store,self.completion_client)
        self.client=CoreClient(config['core_url'],config['resource_identity'],mode=config['mode'])
    def claim(self):
        rid=self.cfg['resource_id']
        resource=self.client.request('GET','/automation/resources/'+rid)
        heartbeat=self.client.request('POST',f'/automation/resources/{rid}/heartbeats',json={'resource_generation':1,'expected_revision':resource['revision'],'event_id':uuid.uuid4().hex,'runtime_version':'1.0.0','observed_at':datetime.now(timezone.utc).isoformat(timespec='microseconds').replace('+00:00','Z')})
        return self.client.request('POST',f'/automation/resources/{rid}/claims',json={'resource_generation':1,'expected_revision':heartbeat['revision'],'idempotency_key':uuid.uuid4().hex})
    def audit_result(self,tid):
        client=CoreClient(self.cfg['core_url'],self.cfg.get('service_identity','service'),mode=self.cfg['mode'])
        try:return publish_result(self.store,tid,client)
        finally:client.close()
    def local_tool(self, settings):
        parsed = urlsplit(settings['url'])
        if (parsed.scheme != 'http' or parsed.hostname != '127.0.0.1' or parsed.username
                or parsed.password or parsed.query or parsed.fragment):
            raise ValueError('LOOPBACK_TOOL_ENDPOINT_REQUIRED')
        return httpx.Client(base_url=settings['url'], headers=settings.get('headers', {}),
                            timeout=10, follow_redirects=False)
    def archive_client(self, settings):
        return CoreClient(self.cfg['core_url'], settings['file_archive_identity'], mode=self.cfg['mode'])
    def biore_handoff_client(self, settings):
        target = settings["archive_handoff"]
        parsed = urlsplit(target["url"])
        if (parsed.scheme != "http" or parsed.hostname != "127.0.0.1" or parsed.path not in ("", "/")
                or parsed.username or parsed.password or parsed.query or parsed.fragment):
            raise ValueError("LOOPBACK_HANDOFF_ENDPOINT_REQUIRED")
        return httpx.Client(base_url=target["url"], headers={"X-P4-Identity": target["identity"]},
                            timeout=30, follow_redirects=False, trust_env=False)
    def handoff_biore_archive(self, task, settings):
        def export():
            result = read_saved_result(self.store, task)
            with self.local_tool(settings) as local:
                archive = BioreArchive(self.store, local, None, settings["local_standard_id"])
                return archive.outputs(task, result["details"])[1][0].content

        try:
            with self.biore_handoff_client(settings) as client:
                return submit_biore_package(self.store, task, client, export)
        except ARCHIVE_ERRORS as error:
            return {"state": "PENDING", "error": error_code(error)}
    def archive_files(self, tool, client):
        reader = CoreFiles(client)
        if tool == 'biore' and self.biore_file_service is not None:
            return ServiceFileArchive(self.biore_file_service, reader)
        return reader
    def http_archive(self, tool, settings, local, files):
        if tool == 'anf':
            return AnfArchive(self.store, local, files, settings)
        return BioreArchive(self.store, local, files, settings['local_standard_id'])
    def external_archive(self, task, settings, files):
        ledger = TaskFileArchive(self.store)
        snapshot = ledger.snapshot(task['task_id'])
        if snapshot is None:
            raise FileArchiveError('ARCHIVE_NOT_CONFIGURED_FOR_TASK')
        if task.get('local_result') and any(snapshot[phase]['state'] == 'NOT_STAGED' for phase in ('inputs','output')):
            root = settings.get('archive_root')
            if root:
                archive = RitualsFileArchive if task['tool'] == 'rituals' else BrowserFileArchive
                archive(self.store, root).finalize(task)
            else:
                ledger.record_error(task['task_id'], 'output', FileArchiveError('ARCHIVE_ROOT_CONFIGURATION_INVALID'))
        return ledger.transfer(task, files)
    def retry_file_archive(self, tid):
        task = self.store.get(tid)
        tool = task['tool']
        settings = self.cfg['tools'].get(tool, {})
        if tool == 'biore' and settings.get('archive_handoff'):
            return self.handoff_biore_archive(task, settings)
        ledger = TaskFileArchive(self.store)
        if tool == 'biore' and self.biore_file_service is not None:
            existing = ledger.snapshot(tid)
            if existing is None or any(existing[phase]['state'] == 'NOT_STAGED' for phase in PHASES):
                raise FileArchiveError('ARCHIVE_HANDOFF_NOT_STAGED')
            if existing['inputs']['local_ref'] != settings.get('local_standard_id'):
                raise FileArchiveError('ARCHIVE_PLAN_BINDING_MISMATCH')
            return ledger.transfer(task, ServiceFileArchive(self.biore_file_service))
        if not settings.get('file_archive_identity'):
            raise FileArchiveError('ARCHIVE_NOT_CONFIGURED_FOR_TASK')
        with closing(self.archive_client(settings)) as client:
            files = self.archive_files(tool, client)
            files.require_owner(task)
            if tool not in ('anf', 'biore'):
                return self.external_archive(task, settings, files)
            existing = ledger.snapshot(tid)
            if existing is None or existing['inputs']['local_ref'] != settings['local_standard_id']:
                raise FileArchiveError('ARCHIVE_PLAN_BINDING_MISMATCH')
            if tool == 'biore' and all(existing[phase]['state'] != 'NOT_STAGED' for phase in PHASES):
                return ledger.transfer(task, files)
            with self.local_tool(settings) as local:
                archive = self.http_archive(tool, settings, local, files)
                if task['state'] in ('COMPLETED', 'UNKNOWN'):
                    archive.prepare(task)
                return archive.finalize(task)
    def run_http(self, task, settings, assignment, leased, stop):
        tool, tid = task['tool'], task['task_id']
        handoff = tool == 'biore' and settings.get('archive_handoff')
        opted_in = settings.get('file_archive_identity') and not handoff
        archive_client = closing(self.archive_client(settings)) if opted_in else nullcontext()
        with self.local_tool(settings) as local, archive_client as client:
            archive = None
            if opted_in:
                archive = self.http_archive(tool, settings, local, self.archive_files(tool, client))
            archive_options = {'before_start': archive.prepare} if archive else {}
            adapter = LocalHttpReview(tool, local, settings['local_standard_id'], settings['request'],
                                      start_guard=leased.run_start, failure_event=leased.failure, **archive_options)
            final = self.agent.execute_assignment(assignment, leased, adapter, adapter_guards_handoff=True)
            if handoff:
                stop.set()
                published = self.handoff_biore_archive(final, settings)
                return {**self.audit_result(tid), 'file_archive': published}
            if archive:
                stop.set()
                published = archive.finalize(final)
                return {**self.audit_result(tid), 'file_archive': published}
            return self.audit_result(tid)
    def run_once(self,external_timeout=600,launch_mailbox=None):
        claimed=self.claim();assignment=claimed['assignment']
        if assignment is None:return {'state':'IDLE'}
        tid=assignment['task_id'];task=self.store.get(tid)
        leased=LeasedClient(self.client,self.cfg['resource_id'],assignment,claimed['execution_revision'],on_failure=lambda:self.agent.interrupt(tid))
        stop=threading.Event();lease_error=[]
        def renew():
            while not stop.wait(self.RENEW_INTERVAL):
                try:leased.renew()
                except Exception as e:lease_error.append(e);self.agent.interrupt(tid);return
        thread=threading.Thread(target=renew,daemon=True);thread.start()
        try:
            tool=task['tool'];settings=self.cfg['tools'][tool]
            if tool in ('anf','biore'):
                return self.run_http(task, settings, assignment, leased, stop)
            if type(launch_mailbox) is not SimpleQueue:raise ValueError('EXTERNAL_LAUNCH_MAILBOX_REQUIRED')
            self.agent.begin_external(assignment,leased)
            archive_enabled = settings.get('file_archive_identity')
            if archive_enabled:
                TaskFileArchive(self.store).begin(tid)
            template=settings['launch_url']
            allowed={'rapido':'chrome-extension://','columbia':'chrome-extension://','rituals':'https://weisas-admin.baozun.com/'}
            if not template.startswith(allowed[tool]):raise ValueError('UNSUPPORTED_TOOL_LAUNCH_URL')
            # Opening is explicit in the CLI; no login state or browser profile is moved.
            launch=template+('&' if '?' in template else '?')+'p4_task='+tid
            leased.announce_external(launch_mailbox,{'task_id':tid,'tool':tool,'url':launch})
            deadline=time.monotonic()+external_timeout
            while time.monotonic()<deadline:
                if lease_error:raise RuntimeError('LEASE_OUTCOME_UNKNOWN')
                current=self.store.get(tid)
                if current.get('local_result') and current['state'] in ('RESULT_SAVED','UNKNOWN'):
                    final=self.agent.finalize_external(tid,leased)
                    if archive_enabled:
                        stop.set()
                        with closing(self.archive_client(settings)) as client:
                            published = self.external_archive(final,settings,self.archive_files(tool,client))
                        return {**self.audit_result(tid), 'file_archive':published}
                    return self.audit_result(final['task_id'])
                if current['state']=='UNKNOWN':raise RuntimeError('LOCAL_TASK_OUTCOME_UNKNOWN')
                time.sleep(.1)
            self.agent.interrupt(tid);raise TimeoutError('EXTERNAL_TASK_OUTCOME_UNKNOWN')
        except Exception:
            current=self.store.get(tid)
            if current['state'] in ('QUEUED','RUNNING','RESULT_SAVED'):
                self.store.update({**current,'state':'UNKNOWN','observed_outcome':current.get('review_outcome'),'review_outcome':'UNKNOWN'},current['revision'])
            raise
        finally:stop.set();thread.join(timeout=12)
    def close(self):
        self.client.close()
        self.completion_client.close()

def main():
    import argparse
    p=argparse.ArgumentParser();p.add_argument('--config',required=True);p.add_argument('--retry-file-archive');args=p.parse_args()
    runtime=LocalRuntime(json.loads(Path(args.config).read_text(encoding='utf-8')))
    if args.retry_file_archive:
        try:
            print(json.dumps(runtime.retry_file_archive(args.retry_file_archive), ensure_ascii=False))
        finally:
            runtime.close()
        return
    mailbox=SimpleQueue()
    def print_launches():
        while True:
            info=mailbox.get()
            if info is None:return
            print(json.dumps(info),flush=True)
    printer=threading.Thread(target=print_launches,daemon=True);printer.start()
    try:
        result=runtime.run_once(launch_mailbox=mailbox)
    finally:
        mailbox.put(None);printer.join(timeout=2);runtime.close()
    print(json.dumps(result,ensure_ascii=False))
if __name__=='__main__':main()
