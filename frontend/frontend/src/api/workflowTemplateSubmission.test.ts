import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {ApiError,coreRequest} from './core';
import {pendingWorkflowTemplate,submitWorkflowTemplate,pendingTemplateArchive,archiveWorkflowTemplate,type WorkflowTemplateBody} from './workflowTemplateSubmission';
vi.mock('./core',async original=>({...await original<typeof import('./core')>(),coreRequest:vi.fn()}));
const actor='fixture-owner',body:WorkflowTemplateBody={brand_id:'brand',application_id:'daily',name:'已确认配置',description:'',scope:'personal'};
const signal=()=>new AbortController().signal;
const result=()=>({template_id:'template-1',...body,module_id:'P1',archived:false,can_use:true,revision:1});
beforeEach(()=>{
  localStorage.clear();vi.mocked(coreRequest).mockReset();
  vi.stubGlobal('navigator',{locks:{request:async(_name:string,_options:unknown,run:(lock:object)=>unknown)=>run({})}});
});
afterEach(()=>{localStorage.clear();vi.unstubAllGlobals();vi.restoreAllMocks();});
it.each([null,{kind:'custom'}])('不写入带预设的模板，也不把旧提交降为普通模板 %j',async preset=>{
  const custom={...body,preset};
  await expect(submitWorkflowTemplate(actor,custom,signal())).rejects.toThrow('原模板');
  await expect(archiveWorkflowTemplate(actor,{...result(),preset},signal())).rejects.toThrow('原模板');
  expect(localStorage.length).toBe(0);
  const key='ops-workflow-template:create:'+actor;
  const row=JSON.stringify({actor,version:1,key:'existing',attempted:false,body:custom});
  localStorage.setItem(key,row);
  await expect(submitWorkflowTemplate(actor,body,signal())).rejects.toThrow('原模板');
  expect(localStorage.getItem(key)).toBe(row);
  expect(coreRequest).not.toHaveBeenCalled();
});
it('旧归档尚未写入时先读原对象，发现预设后保留原记录且拒绝写入',async()=>{
  const key='ops-workflow-template:archive:'+actor;
  const row=JSON.stringify({actor,version:1,key:'existing',attempted:false,template_id:'template-1',
    brand_id:body.brand_id,application_id:body.application_id,expected_revision:1});
  localStorage.setItem(key,row);
  vi.mocked(coreRequest).mockResolvedValue({...result(),preset:{kind:'custom'}});
  await expect(archiveWorkflowTemplate(actor,undefined,signal())).rejects.toThrow('原模板');
  expect(coreRequest).toHaveBeenCalledExactlyOnceWith('/me/workflow-templates/template-1',{signal:expect.any(AbortSignal)});
  expect(localStorage.getItem(key)).toBe(row);
});
it('首次写入前保全原键和参数，保存后按原键查询同对象并保存历史',async()=>{
  vi.mocked(coreRequest).mockImplementation(async(path,options)=>{
    const pending=pendingWorkflowTemplate(actor)!;expect(pending.attempted).toBe(true);expect(pending.body).toEqual(body);
    if(options?.method==='POST'){expect(options.idempotencyKey).toBe(pending.key);return result() as never;}
    expect(path).toBe('/me/workflow-template-submissions/'+pending.key);return {status:'FOUND',template:result()} as never;
  });
  expect((await submitWorkflowTemplate(actor,body,signal())).template_id).toBe('template-1');
  expect(pendingWorkflowTemplate(actor)).toBeNull();expect(coreRequest).toHaveBeenCalledTimes(2);
  const history=localStorage.getItem(localStorage.key(0)!)!;expect(JSON.parse(history).state).toBe('SAVED');expect(history).not.toContain('ACKNOWLEDGED');
});
it('丢响应或刷新后只查原提交，改参数不能换键产生第二个模板',async()=>{
  vi.mocked(coreRequest).mockRejectedValueOnce(new ApiError(0,'NETWORK_UNAVAILABLE','','UNKNOWN'));
  await expect(submitWorkflowTemplate(actor,body,signal())).rejects.toMatchObject({outcome:'UNKNOWN'});
  const original=pendingWorkflowTemplate(actor)!;
  await expect(submitWorkflowTemplate(actor,{...body,name:'另一个名称'},signal())).rejects.toThrow('待核实');expect(coreRequest).toHaveBeenCalledTimes(1);
  vi.mocked(coreRequest).mockResolvedValue({status:'FOUND',template:result()} as never);
  await submitWorkflowTemplate(actor,body,signal());
  expect(vi.mocked(coreRequest).mock.calls[1][0]).toBe('/me/workflow-template-submissions/'+original.key);
  expect(vi.mocked(coreRequest).mock.calls.filter(([,options])=>options?.method==='POST')).toHaveLength(1);
});
it('当前查无记录不证明原保存未生效，保留原键且不重发',async()=>{
  vi.mocked(coreRequest).mockRejectedValueOnce(new ApiError(0,'NETWORK_UNAVAILABLE','','UNKNOWN'));
  await expect(submitWorkflowTemplate(actor,body,signal())).rejects.toThrow();const original=pendingWorkflowTemplate(actor);
  vi.mocked(coreRequest).mockResolvedValue({status:'NOT_FOUND',template:null} as never);
  await expect(submitWorkflowTemplate(actor,body,signal())).rejects.toMatchObject({outcome:'UNKNOWN'});
  expect(pendingWorkflowTemplate(actor)).toEqual(original);
  expect(vi.mocked(coreRequest).mock.calls.filter(([,options])=>options?.method==='POST')).toHaveLength(1);
});
it('只有服务端明确未应用才保全失败记录并释放原提交，不拿404或解析失败代替',async()=>{
  vi.mocked(coreRequest).mockRejectedValueOnce(new ApiError(422,'VALIDATION_ERROR','','NOT_APPLIED'));
  await expect(submitWorkflowTemplate(actor,body,signal())).rejects.toMatchObject({outcome:'NOT_APPLIED'});
  expect(pendingWorkflowTemplate(actor)).toBeNull();expect(localStorage.key(0)).toContain(':not_applied:');
});
it.each([{brand_id:'other'},{application_id:'other'},{scope:'company'},{name:'other'},{preset:{sheet:'wrong'}},{revision:0}])('原键返回错对象不能报成功：%j',async delta=>{
  vi.mocked(coreRequest).mockResolvedValueOnce(result() as never).mockResolvedValueOnce({status:'FOUND',template:{...result(),...delta}} as never);
  await expect(submitWorkflowTemplate(actor,body,signal())).rejects.toThrow('原模板');expect(pendingWorkflowTemplate(actor)?.attempted).toBe(true);
});
it('原模板后来已归档仍只核对原对象，不创建替代模板',async()=>{
  vi.mocked(coreRequest).mockResolvedValueOnce(result() as never).mockResolvedValueOnce({status:'FOUND',template:{...result(),archived:true,can_use:false,revision:2}} as never);
  expect((await submitWorkflowTemplate(actor,body,signal())).archived).toBe(true);expect(pendingWorkflowTemplate(actor)).toBeNull();
});
it('存储失败或另一页面持锁时不发出任何写入',async()=>{
  const spy=vi.spyOn(Storage.prototype,'setItem').mockImplementation(()=>{throw Error('quota');});
  await expect(submitWorkflowTemplate(actor,body,signal())).rejects.toThrow();expect(coreRequest).not.toHaveBeenCalled();spy.mockRestore();
  vi.stubGlobal('navigator',{locks:{request:async(_name:string,_options:unknown,run:(lock:null)=>unknown)=>run(null)}});
  await expect(submitWorkflowTemplate(actor,body,signal())).rejects.toThrow('另一个页面');expect(coreRequest).not.toHaveBeenCalled();
});
it('归档也先保全原版本和键，响应丢失后只读同对象不重发',async()=>{
  vi.mocked(coreRequest).mockRejectedValueOnce(new ApiError(0,'NETWORK_UNAVAILABLE','','UNKNOWN'));
  await expect(archiveWorkflowTemplate(actor,result(),signal())).rejects.toThrow();const original=pendingTemplateArchive(actor);
  expect(original).toMatchObject({template_id:'template-1',expected_revision:1,attempted:true});
  vi.mocked(coreRequest).mockResolvedValue({...result(),archived:true,revision:2} as never);
  await archiveWorkflowTemplate(actor,undefined,signal());expect(pendingTemplateArchive(actor)).toBeNull();
  expect(vi.mocked(coreRequest).mock.calls[1][0]).toBe('/me/workflow-templates/template-1');
  expect(vi.mocked(coreRequest).mock.calls.filter(([,options])=>options?.method==='POST')).toHaveLength(1);
});
it('归档查无、还未归档或错对象都不能视为成功或换对象重发',async()=>{
  vi.mocked(coreRequest).mockRejectedValueOnce(new ApiError(0,'NETWORK_UNAVAILABLE','','UNKNOWN'));
  await expect(archiveWorkflowTemplate(actor,result(),signal())).rejects.toThrow();
  vi.mocked(coreRequest).mockResolvedValue(result() as never);
  await expect(archiveWorkflowTemplate(actor,undefined,signal())).rejects.toMatchObject({outcome:'UNKNOWN'});
  const before=vi.mocked(coreRequest).mock.calls.length;
  await expect(archiveWorkflowTemplate(actor,{...result(),template_id:'other'},signal())).rejects.toThrow();
  expect(coreRequest).toHaveBeenCalledTimes(before);expect(pendingTemplateArchive(actor)?.attempted).toBe(true);
  vi.mocked(coreRequest).mockRejectedValue(new ApiError(404,'NOT_FOUND'));
  await expect(archiveWorkflowTemplate(actor,undefined,signal())).rejects.toThrow();expect(pendingTemplateArchive(actor)).not.toBeNull();
});
