import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';

function area(){
  const data:Record<string,unknown>={};
  return {data,get:vi.fn(async(key:string|null)=>key===null?{...data}:({[key]:data[key]})),
    set:vi.fn(async(values:Record<string,unknown>)=>{Object.assign(data,values);}),
    remove:vi.fn(async(key:string)=>{delete data[key];})};
}
describe('P4 tab binding',()=>{
  let session:ReturnType<typeof area>,local:ReturnType<typeof area>;
  beforeEach(()=>{vi.resetModules();session=area();local=area();vi.stubGlobal('chrome',{storage:{session,local}});});
  afterEach(()=>vi.unstubAllGlobals());
  it('retains a binding across navigation and service worker restart',async()=>{
    const a=await import('./p4_tab_binding');
    const first=a.resolveP4Tab(15,'https://weisas-admin.baozun.com/?p4_task=task');
    const navigated=a.resolveP4Tab(15,'https://weisas-admin.baozun.com/newframe/');
    expect(await first).toBe('task');expect(await navigated).toBe('task');
    vi.resetModules();const restarted=await import('./p4_tab_binding');
    expect(await restarted.resolveP4Tab(15,'https://weisas-admin.baozun.com/newframe/')).toBe('task');
  });
  it('rejects lost or conflicting binding until the original task is explicitly reopened',async()=>{
    const a=await import('./p4_tab_binding');
    await a.resolveP4Tab(16,'https://weisas-admin.baozun.com/?p4_task=old');
    delete session.data['p4.bound.tab.16'];
    await expect(a.resolveP4Tab(16,'https://weisas-admin.baozun.com/newframe/')).rejects.toThrow('绑定丢失');
    expect(await a.resolveP4Tab(16,'https://weisas-admin.baozun.com/?p4_task=old')).toBe('old');
    await expect(a.resolveP4Tab(16,'https://weisas-admin.baozun.com/?p4_task=new')).rejects.toThrow();
  });
  it('does not silently drop a binding on storage failure',async()=>{
    const a=await import('./p4_tab_binding');
    session.set.mockRejectedValueOnce(new Error('storage failure'));
    await expect(a.resolveP4Tab(17,'https://weisas-admin.baozun.com/?p4_task=task')).rejects.toThrow();
    await expect(a.resolveP4Tab(17,'https://weisas-admin.baozun.com/newframe/')).rejects.toThrow();
  });
  it('rejects concurrent attempts to bind the same task to two tabs',async()=>{
    const a=await import('./p4_tab_binding');
    const one=a.resolveP4Tab(20,'https://weisas-admin.baozun.com/?p4_task=shared');
    const two=a.resolveP4Tab(21,'https://weisas-admin.baozun.com/?p4_task=shared');
    expect(await one).toBe('shared');
    await expect(two).rejects.toThrow('其他标签页');
  });
  it('rejects incomplete owner records',async()=>{
    const a=await import('./p4_tab_binding');
    await a.resolveP4Tab(22,'https://weisas-admin.baozun.com/?p4_task=task');
    delete local.data['p4.bound.owner.task'];
    await expect(a.resolveP4Tab(22,'https://weisas-admin.baozun.com/newframe/')).rejects.toThrow('不完整');
  });
  it('cleans both records on tab close without affecting an independent tab',async()=>{
    const a=await import('./p4_tab_binding');
    await a.resolveP4Tab(18,'https://weisas-admin.baozun.com/?p4_task=task');
    Object.assign(chrome,{runtime:{sendNativeMessage:(_host:string,msg:any,cb:Function)=>cb({ok:true,result:{task_id:msg.task_id,released:true}})}});
    expect(await a.resolveP4Tab(19,'https://weisas-admin.baozun.com/newframe/')).toBeNull();
    await a.forgetP4Tab(18);
    expect(await a.resolveP4Tab(18,'https://weisas-admin.baozun.com/newframe/')).toBeNull();
  });
  it('rejects an explicit P4 task with no tab id',async()=>{
    const a=await import('./p4_tab_binding');
    await expect(a.resolveP4Tab(undefined,'https://weisas-admin.baozun.com/?p4_task=task')).rejects.toThrow();
  });
  it('blocks a new tab after a browser restart until Core confirms completion',async()=>{
    const a=await import('./p4_tab_binding');
    await a.resolveP4Tab(30,'https://weisas-admin.baozun.com/?p4_task=task');
    session=area();vi.resetModules();
    let released=false;
    vi.stubGlobal('chrome',{storage:{session,local},runtime:{sendNativeMessage:(_host:string,msg:any,cb:Function)=>cb({ok:true,result:{task_id:msg.task_id,released}})}});
    const restarted=await import('./p4_tab_binding');
    await expect(restarted.resolveP4Tab(99,'https://weisas-admin.baozun.com/newframe/')).rejects.toThrow('未协调');
    released=true;
    expect(await restarted.resolveP4Tab(99,'https://weisas-admin.baozun.com/newframe/')).toBeNull();
  });
});
