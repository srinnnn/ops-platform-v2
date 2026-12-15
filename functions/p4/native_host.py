"""Additional Native Messaging host: com.ops.p4.agent. Existing brand hosts stay in use."""
import json,struct,sys,argparse
from pathlib import Path
MAX=1024*1024
COLLECTOR_OPS = {'collector_abort', 'collector_plan', 'collector_context', 'collector_capture', 'collector_coupon_review', 'collector_finish',
                 'collector_upload_start', 'collector_upload_chunk', 'collector_upload_commit',
                 'collector_download_chunk'}


class DeviceCollectorProxy:
    """Origin-scoped native endpoint; never creates a device assignment itself."""
    def __init__(self, channel, tool):
        self.channel, self.tool = Path(channel), tool

    def handle(self, message):
        import httpx
        if not isinstance(message, dict) or message.get('op') not in COLLECTOR_OPS:
            raise ValueError('UNSUPPORTED_OPERATION')
        if ((message['op'] in ('collector_plan', 'collector_abort') and self.tool != 'rituals')
                or (message['op'] == 'collector_coupon_review' and self.tool == 'rituals')):
            raise ValueError('UNSUPPORTED_OPERATION')
        entry = json.loads(self.channel.read_text(encoding='utf-8'))
        if entry.get('tool') != self.tool or message.get('task_id') != entry.get('task_id'):
            raise ValueError('COLLECTOR_TASK_MISMATCH')
        if type(entry.get('port')) is not int or not 0 < entry['port'] < 65536 or not entry.get('token'):
            raise ValueError('COLLECTOR_CHANNEL_INVALID')
        with httpx.Client(trust_env=False, timeout=120) as client:
            response = client.post(f"http://127.0.0.1:{entry['port']}/collector",
                                   headers={'Authorization': 'Bearer ' + entry['token']}, json=message)
            response.raise_for_status()
            if len(response.content) > MAX:
                raise ValueError('FRAME_TOO_LARGE')
            reply = response.json()
        if reply.get('ok') is not True:
            raise ValueError(reply.get('error', 'COLLECTOR_UNAVAILABLE'))
        return reply['result']


def handle(agent,message,allowed_tool=None,archive_roots=None):
    if isinstance(agent, DeviceCollectorProxy):
        return agent.handle(message)
    from .external_archive import BrowserFileArchive
    from .rituals_archive import RitualsFileArchive
    from .file_archive import TaskFileArchive
    if not isinstance(message,dict) or message.get('op') not in ('health','context','result','binding_status','archive_inputs'):raise ValueError('UNSUPPORTED_OPERATION')
    if message['op']=='health':return {'protocol':1,'scope':'LOCAL_SYNTHETIC_ONLY'}
    task=agent.store.get(message.get('task_id',''))
    if allowed_tool and task['tool']!=allowed_tool:raise ValueError('TOOL_ORIGIN_MISMATCH')
    if message['op']=='binding_status':
        if set(message)!={'op','task_id'}:raise ValueError('INVALID_MESSAGE')
        if task['state']!='COMPLETED':return {'task_id':task['task_id'],'released':False}
        if not task.get('execution_id') or agent.completion_client is None:raise ValueError('CORE_COMPLETION_NOT_CONFIRMED')
        current=agent.completion_client.request('GET',f"/automation/executions/{task['execution_id']}",params={'brand_id':task['brand_id']})
        ex=current.get('execution') or {}
        released=(ex.get('execution_id')==task['execution_id'] and ex.get('task_id')==task['task_id'] and
                  ex.get('source_application')=='ops-p4-review' and ex.get('dispatch_state')=='EXECUTION_COMPLETED' and current.get('result_ref')==task['task_id'])
        return {'task_id':task['task_id'],'released':released}
    if message['op']=='archive_inputs':
        if set(message)!={'op','task_id','local_ref'}:raise ValueError('INVALID_MESSAGE')
        proof=handle(agent,{'op':'context','task_id':task['task_id']},allowed_tool,archive_roots)
        if not proof.get('archive_enabled'):raise ValueError('ARCHIVE_NOT_CONFIGURED_FOR_TASK')
        archive = RitualsFileArchive if task['tool'] == 'rituals' else BrowserFileArchive
        archive(agent.store,archive_roots[task['tool']]).prepare(task,message['local_ref'])
        phase = TaskFileArchive(agent.store).snapshot(task['task_id'])['inputs']
        return {'registered':bool(phase['files']), 'error':phase['error']}
    if message['op']=='context':
        if set(message)!={'op','task_id'} or task['state']!='RUNNING':raise ValueError('TASK_NOT_RUNNING')
        if task.get('execution_id'):
            assignment=task.get('assignment')
            try:
                if not isinstance(assignment,dict) or assignment.get('task_id')!=task['task_id'] or assignment.get('execution_id')!=task['execution_id'] or not assignment.get('lease_id'):
                    raise ValueError('ASSIGNMENT_BINDING_MISMATCH')
                agent.confirm_start(task,assignment)
            except Exception:
                # On an unconfirmed execution do not hand out task context.
                agent.interrupt(task['task_id'])
                raise
            current=agent.store.get(task['task_id'])
            if current['state']!='RUNNING' or current.get('execution_id')!=task['execution_id'] or current.get('assignment')!=assignment:
                raise ValueError('TASK_NOT_RUNNING')
            task=current
        proof={k:task[k] for k in ('task_id','tool','standard_sha256')}
        if (archive_roots and task['tool'] in archive_roots and
                TaskFileArchive(agent.store).snapshot(task['task_id']) is not None):
            proof['archive_enabled']=True
        return proof
    if set(message)!={'op','task_id','result'}:raise ValueError('INVALID_MESSAGE')
    # A delayed renewal failure must not let a stale execution's first result
    # be accepted merely because the local row has not been interrupted yet.
    # Existing saved results retain Agent.accept's idempotent readback behavior.
    if task['state']=='RUNNING' and task.get('execution_id'):
        handle(agent,{'op':'context','task_id':task['task_id']},allowed_tool)
    task=agent.accept(message['task_id'],message['result'])
    return {'persisted':True,'task_id':task['task_id'],'revision':task['revision'],'state':task['state']}
def serve(agent,stdin,stdout,allowed_tool=None,archive_roots=None):
    while True:
        header=stdin.read(4)
        if not header:return
        if len(header)!=4:raise ValueError('TRUNCATED_FRAME')
        size=struct.unpack('<I',header)[0]
        if size<1 or size>MAX:raise ValueError('FRAME_TOO_LARGE')
        raw=stdin.read(size)
        if len(raw)!=size:raise ValueError('TRUNCATED_FRAME')
        try:reply={'ok':True,'result':handle(agent,json.loads(raw),allowed_tool,archive_roots)}
        except Exception as e:reply={'ok':False,'error':str(e) if isinstance(e,ValueError) else 'LOCAL_DEPENDENCY_FAILURE'}
        data=json.dumps(reply).encode()
        if len(data)>MAX:data=json.dumps({'ok':False,'error':'FRAME_TOO_LARGE'}).encode()
        stdout.write(struct.pack('<I',len(data))+data);stdout.flush()

def main():
    parser=argparse.ArgumentParser();parser.add_argument('--config',required=True);parser.add_argument('origin')
    # Chromium on Windows supplies this even when the host has no UI.
    parser.add_argument('--parent-window',type=int,default=0);args=parser.parse_args()
    if args.parent_window<0:parser.error('INVALID_PARENT_WINDOW')
    cfg=json.loads(Path(args.config).read_text(encoding='utf-8'))
    if cfg.get('mode') not in ('local_synthetic','device_collector') or args.origin not in cfg.get('origins',{}):raise SystemExit('UNAPPROVED_EXTENSION_ORIGIN')
    tool=cfg['origins'][args.origin]
    if tool not in ('rapido','rituals','columbia'):raise SystemExit('INVALID_TOOL')
    if sys.platform=='win32':
        import msvcrt,os
        msvcrt.setmode(sys.stdin.fileno(),os.O_BINARY);msvcrt.setmode(sys.stdout.fileno(),os.O_BINARY)
    if cfg['mode']=='device_collector':
        if tool == 'rituals':
            from .rituals_device import EXTENSION_ID
            if args.origin != f'chrome-extension://{EXTENSION_ID}/':raise SystemExit('UNAPPROVED_EXTENSION_ORIGIN')
        serve(DeviceCollectorProxy(cfg['collector_channels'][tool],tool),sys.stdin.buffer,sys.stdout.buffer)
        return
    from .agent import Agent
    from .platform import Store,CoreClient
    client=CoreClient(cfg['core_url'],cfg.get('service_identity','service'),mode=cfg['mode']) if cfg.get('core_url') else None
    try:serve(Agent(Store(cfg['root']),client),sys.stdin.buffer,sys.stdout.buffer,tool,cfg.get('archive_roots'))
    finally:
        if client:client.close()

if __name__=='__main__':main()
