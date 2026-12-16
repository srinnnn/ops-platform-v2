import React from 'react';
import {afterEach,expect,it,vi} from 'vitest';
import {act,cleanup,render,screen,waitFor} from '@testing-library/react';
import AnfTaskRunner from './AnfTaskRunner';
import {jobRequest,type Job} from '../api/anfBrowserJobs';
vi.mock('../api/anfBrowserJobs',()=>({jobRequest:vi.fn()}));
vi.mock('../layout/DigitalWorkspaceShell',()=>({DeskPageHeading:()=>null}));
const binding={activityId:'P33659',preparation_id:'p1',preview_sha256:'a'.repeat(64),brand:'HCO'};
const job: Job={...binding,brand:'HCO',activity_id:binding.activityId,task_name:'核对测试',status:'QUEUED',stage:'QUEUED',read:0,total:0};
const send=(data:unknown,extensionId?:string)=>act(async()=>{window.dispatchEvent(new MessageEvent('message',{source:window,origin:location.origin,data:{type:'OPS_ANF_WORKER_REPLY',data,extensionId}}));});
afterEach(()=>{cleanup();vi.useRealTimers();vi.restoreAllMocks();vi.clearAllMocks();});
it.each([true,false])('领取确认丢失 %s 时仅原领取人可开始并回传',async lost=>{
  const post=vi.spyOn(window,'postMessage');
  let claim='',done=false;
  vi.mocked(jobRequest).mockImplementation(async(_brand,op,body)=>{
    if(op==='get'&&!claim)return job;
    if(op==='claim'){
      claim=String(body.claim_id);
      if(lost)throw Error();
    }
    if(!done)expect(body.claim_id).toBe(claim);
    if(op==='finish'){done=true;throw Error();}
    if(done)return {...job,status:'COMPLETED',stage:'COMPLETED',read:137,total:137};
    return {...job,claim_id:claim,status:'RUNNING',stage:'CHECK_LOGIN'};
  });
  render(<React.StrictMode><AnfTaskRunner/></React.StrictMode>);
  await waitFor(()=>expect(post).toHaveBeenCalledWith(expect.objectContaining({kind:'identify'}),location.origin));
  await send({kind:'binding',...binding});
  expect(claim).toMatch(/^[a-f0-9]{32}$/);
  expect(post).toHaveBeenCalledWith(expect.objectContaining({kind:'start',claim_id:claim}),location.origin);
  await send({kind:'progress',message:'已读取商品 100 / 137 条。第 1 / 2 页。'});
  expect(screen.getByRole('progressbar').getAttribute('value')).toBe('100');
  await send({kind:'result',ok:true,capture:{total:137}});
  expect(screen.getByText(/核对结果已保存在/)).toBeTruthy();
  expect(vi.mocked(jobRequest).mock.calls.filter(c=>c[1]==='finish')).toHaveLength(1);
});
it('撤销登录后清除任务并拒绝迟到的商品',async()=>{
  vi.mocked(jobRequest).mockImplementation(async(_brand,op,body)=>op==='get'?job:
    {...job,status:'RUNNING',stage:'CHECK_LOGIN',claim_id:String(body.claim_id)});
  render(<AnfTaskRunner/>);
  await send({kind:'binding',...binding});
  act(()=>{window.dispatchEvent(new Event('portal-auth-expired'));});
  await send({kind:'result',ok:true,capture:{}});
  expect(screen.queryByText(/P33659/)).toBeNull();
  expect(jobRequest).toHaveBeenCalledTimes(2);
});

it.each([true,false])('任务进度页只接收对应版本和已绑定实例的消息，统一版 %s',async unified=>{
  const post=vi.spyOn(window,'postMessage');
  const extensionId=unified?'a'.repeat(32):undefined;
  vi.mocked(jobRequest).mockImplementation(async(_brand,op,body)=>op==='get'?job:
    {...job,status:'RUNNING',stage:'CHECK_LOGIN',claim_id:String(body.claim_id)});
  render(<AnfTaskRunner unified={unified}/>);
  await waitFor(()=>expect(post).toHaveBeenCalledWith({type:'OPS_ANF_WORKER',kind:'identify'},location.origin));
  await send({kind:'binding',...binding},unified?undefined:'a'.repeat(32));
  await send({kind:'binding',...binding},'bad-id');
  expect(jobRequest).not.toHaveBeenCalled();
  await send({kind:'binding',...binding},extensionId);
  expect(jobRequest).toHaveBeenCalledTimes(2);
  const target=extensionId?{extensionId}:{};
  expect(post).toHaveBeenCalledWith({type:'OPS_ANF_WORKER',kind:'start',claim_id:expect.any(String),...target},location.origin);
  await send({kind:'result',ok:false,message:'其他插件失败'},'b'.repeat(32));
  expect(screen.queryByText('其他插件失败')).toBeNull();
  expect(jobRequest).toHaveBeenCalledTimes(2);
  act(()=>{window.dispatchEvent(new Event('portal-auth-expired'));});
  expect(post).toHaveBeenLastCalledWith({type:'OPS_ANF_WORKER',kind:'stop',...target},location.origin);
});

const extensionId='a'.repeat(32);
const advance=(ms:number)=>act(async()=>{await vi.advanceTimersByTimeAsync(ms);});
it('统一插件晚加载时每秒重发识别，核实绑定后即使接单跨过原期限也只领取一次',async()=>{
  vi.useFakeTimers();
  const post=vi.spyOn(window,'postMessage').mockImplementation(()=>{});
  let resolve!: (job:Job)=>void;
  const queued=new Promise<Job>(done=>{resolve=done;});
  vi.mocked(jobRequest).mockImplementation(async(_brand,op,body)=>op==='get'?queued:
    {...job,status:'RUNNING',stage:'CHECK_LOGIN',claim_id:String(body.claim_id)});
  const view=render(<React.StrictMode><AnfTaskRunner unified/></React.StrictMode>);
  await advance(999);
  expect(post).toHaveBeenCalledTimes(1);
  await send({kind:'binding',...binding,preparation_id:undefined},extensionId);
  await advance(28001);
  expect(post).toHaveBeenCalledTimes(30);
  expect(post.mock.calls.every(([m])=>m.kind==='identify' && !m.extensionId)).toBe(true);
  await send({kind:'binding',...binding},extensionId);
  await send({kind:'binding',...binding},extensionId);
  await advance(2000);
  expect(post).toHaveBeenCalledTimes(30);
  expect(jobRequest).toHaveBeenCalledTimes(1);
  await act(async()=>{resolve(job);});
  await send({kind:'binding',...binding},extensionId);
  expect(vi.mocked(jobRequest).mock.calls.map(([,op])=>op)).toEqual(['get','claim']);
  expect(post).toHaveBeenLastCalledWith(expect.objectContaining({kind:'start',extensionId}),location.origin);
  view.unmount();
  expect(post).toHaveBeenLastCalledWith({type:'OPS_ANF_WORKER',kind:'stop',extensionId},location.origin);
  expect(vi.getTimerCount()).toBe(0);
});
it.each(['timeout','pagehide','portal-auth-expired','unmount'])('未绑定的统一进度页停止识别且不广播停止消息 %s',async reason=>{
  vi.useFakeTimers();
  const post=vi.spyOn(window,'postMessage').mockImplementation(()=>{});
  const view=render(<AnfTaskRunner unified/>);
  await advance(1200);
  if (reason==='unmount') view.unmount();
  else if (reason!=='timeout') act(()=>{window.dispatchEvent(new Event(reason));});
  await advance(60000);
  if (reason==='timeout') expect(screen.getByText(/连接超时/)).toBeTruthy();
  await send({kind:'binding',...binding},extensionId);
  expect(jobRequest).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledTimes(reason==='timeout'?30:2);
  expect(post.mock.calls.every(([m])=>m.kind==='identify')).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});
