import {beforeEach,afterEach,describe,expect,it,vi} from 'vitest';
describe('audit receipts and retry',()=>{
  let send:ReturnType<typeof vi.fn>;
  beforeEach(()=>{vi.resetModules();send=vi.fn().mockResolvedValue({ok:true,result:{persisted:true}});
    vi.stubGlobal('chrome',{runtime:{sendMessage:send}});});
  afterEach(()=>vi.unstubAllGlobals());
  it('blocks confirmation after an unpersisted change and retries the same event id and context',async()=>{
    const audit=await import('./audit');const protocol=await import('./protocol');
    protocol.setAuditContext({session_id:'session-a',batch_id:'batch-a'});
    send.mockResolvedValueOnce({ok:true,result:{persisted:false}});
    await expect(audit.auditEvent('row.changed',{before:290,after:291})).rejects.toThrow('落盘回执');
    const first=send.mock.calls[0][0];
    await expect(audit.flushAudit()).rejects.toThrow('尚未保存');
    const work=vi.fn();await expect(audit.audited('page.confirm',work)).rejects.toThrow();expect(work).not.toHaveBeenCalled();
    await audit.retryAudit();
    const retried=send.mock.calls.find((call,index)=>index>0&&call[0].payload?.event_id===first.payload.event_id)![0];
    expect(retried.payload.event_id).toBe(first.payload.event_id);
    expect(retried.context).toEqual(first.context);
    await expect(audit.flushAudit()).resolves.toBeUndefined();
  });
  it('waits for all changes before allowing confirmation and reports failed actions distinctly',async()=>{
    const audit=await import('./audit');let finish:(reply:unknown)=>void=()=>{};
    send.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
    const write=audit.auditEvent('row.changed',{before:'1',after:'2'});
    const task=vi.fn().mockRejectedValue(new Error('validation failed'));
    const confirm=audit.audited('row.confirm',task);
    await Promise.resolve();expect(task).not.toHaveBeenCalled();
    finish({ok:true,result:{persisted:true}});await write;
    await expect(confirm).rejects.toThrow('validation failed');
    expect(send.mock.calls.some(call=>call[0].payload?.event_type==='ui.failed'&&call[0].payload.phase==='failed')).toBe(true);
  });
});
