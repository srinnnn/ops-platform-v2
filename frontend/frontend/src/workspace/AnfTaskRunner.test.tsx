import React from 'react';
import {afterEach,expect,it,vi} from 'vitest';
import {act,cleanup,render,screen,waitFor} from '@testing-library/react';
import AnfTaskRunner from './AnfTaskRunner';
import {jobRequest,type Job} from '../api/anfBrowserJobs';
vi.mock('../api/anfBrowserJobs',()=>({jobRequest:vi.fn()}));
vi.mock('../layout/DigitalWorkspaceShell',()=>({DeskPageHeading:()=>null}));
const binding={activityId:'P33659',preparation_id:'p1',preview_sha256:'a'.repeat(64),brand:'HCO'};
const job: Job={...binding,brand:'HCO',activity_id:binding.activityId,task_name:'核对测试',status:'QUEUED',stage:'QUEUED',read:0,total:0};
const send=(data:unknown)=>act(async()=>{window.dispatchEvent(new MessageEvent('message',{source:window,origin:location.origin,data:{type:'OPS_ANF_WORKER_REPLY',data}}));});
afterEach(()=>{cleanup();vi.restoreAllMocks();vi.clearAllMocks();});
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
