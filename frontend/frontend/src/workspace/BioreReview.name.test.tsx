import React from 'react';
import {webcrypto} from 'node:crypto';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {ApiError} from '../api/core';
import {getOperation} from '../api/operations';
import {TaskStepNotApplied} from '../api/taskStepFailure';
import {bioreApp,bioreBrand,bindAndDispatch,confirmReview,taskDetail,taskPage} from '../api/p4';
import {saveExecutionName} from '../api/executionNames';
import {saveTaskNotification} from '../api/taskNotifications';
import {bindLocalPreparation,saveLocalPreparation} from './reviewNavigation';
import BioreReview from './BioreReview';
vi.mock('../api/operations',async load=>({...await load<typeof import('../api/operations')>(),getOperation:vi.fn()}));
vi.mock('../api/p4',async load=>({...await load<typeof import('../api/p4')>(),bindAndDispatch:vi.fn(),confirmReview:vi.fn(),taskDetail:vi.fn(),taskPage:vi.fn()}));
vi.mock('../api/executionNames',async load=>({...await load<typeof import('../api/executionNames')>(),saveExecutionName:vi.fn()}));
vi.mock('../api/taskNotifications',async load=>({...await load<typeof import('../api/taskNotifications')>(),saveTaskNotification:vi.fn()}));
vi.mock('./ReviewArchive',()=>({default:()=>null}));
vi.mock('./BiorePreparation',()=>({default:({start}:{start:(id:string,preview:unknown)=>void})=>
  <button onClick={()=>start('review-1',{input_manifest_ref:'input-1'})}>确认测试任务</button>}));
const preference={enabled:true as const,kind:'person' as const,recipient_id:'80000000-0000-4000-8000-000000000003'};
const base={task_id:'review-1',brand_id:bioreBrand,application_id:bioreApp,employee_id:'owner',input_manifest_ref:'input-1'};
beforeEach(()=>{sessionStorage.clear();localStorage.clear();vi.stubEnv('MODE','local-biore');vi.stubGlobal('crypto',webcrypto);
  vi.mocked(taskPage).mockResolvedValue({items:[],next:null});
  vi.mocked(confirmReview).mockResolvedValue({...base,state:'PREPARED'});
});
afterEach(()=>{cleanup();vi.resetAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals();});
it('recovers the original name write before registering a notification, without a second dispatch',async()=>{
  const order:string[]=[];
  let dispatched=false;
  vi.mocked(bindAndDispatch).mockImplementation(async()=>{dispatched=true;order.push('dispatch');});
  vi.mocked(taskDetail).mockImplementation(async()=>({...base,state:dispatched?'QUEUED':'AWAITING_CONFIRMATION',...(dispatched?{execution_id:'ex-1'}:{})}));
  vi.mocked(saveExecutionName).mockImplementationOnce(async()=>{order.push('name-unknown');throw new ApiError(0,'NETWORK_UNAVAILABLE','','UNKNOWN');})
    .mockImplementationOnce(async()=>{order.push('name-recovered');return {execution_id:'ex-1',display_name:'原任务中文名称',revision:1};});
  vi.mocked(saveTaskNotification).mockImplementation(async()=>{order.push('notification');return {} as never;});
  const prep=saveLocalPreparation('owner',null,preference,'原任务中文名称');
  bindLocalPreparation('owner',prep,'review-1');
  render(<MemoryRouter initialEntries={[{pathname:'/workspace/create',search:'?task_entry=biore&task_id=review-1',state:{localPreparationId:prep}}]}>
    <BioreReview employee="owner" canCreate preparationId={prep} initialTaskName="原任务中文名称" initialNotification={preference} onDenied={vi.fn()}/>
  </MemoryRouter>);
  fireEvent.click(await screen.findByRole('button',{name:'确认测试任务'}));
  await screen.findByText('确认或派发尚未完成，系统将继续核对原任务。');
  expect(saveTaskNotification).not.toHaveBeenCalled();
  expect(screen.queryByRole('button',{name:'重新登记任务名称'})).toBeNull();
  const original=vi.mocked(saveExecutionName).mock.calls[0][2];
  fireEvent.click(screen.getByRole('button',{name:'查回原任务'}));
  await waitFor(()=>expect(saveTaskNotification).toHaveBeenCalledOnce());
  expect(vi.mocked(saveExecutionName).mock.calls[1][2]).toEqual(original);
  expect(bindAndDispatch).toHaveBeenCalledOnce();
  expect(confirmReview).toHaveBeenCalledOnce();
  expect(order).toEqual(['dispatch','name-unknown','name-recovered','notification']);
});

it.each([['name','NOT_APPLIED'],['notification','NOT_APPLIED'],['name','UNKNOWN'],['notification','PENDING']] as const)('re-registers %s only after a fresh authoritative %s receipt',async(step,readState)=>{
  let dispatched=false,failed=false;
  let originalId='';
  const key='portal:p4:create:'+JSON.stringify(['owner',bioreBrand,bioreApp])+':confirmation';
  vi.mocked(bindAndDispatch).mockImplementation(async()=>{dispatched=true;});
  vi.mocked(taskDetail).mockImplementation(async()=>({...base,state:dispatched?'QUEUED':'AWAITING_CONFIRMATION',...(dispatched?{execution_id:'ex-1'}:{})}));
  const persistCheck=(request:{operationId:string})=>{
    expect(JSON.parse(localStorage.getItem(key)!)[step].operationId).toBe(request.operationId);
    if(!failed){failed=true;originalId=request.operationId;throw new TaskStepNotApplied(step,request.operationId);}
    expect(request.operationId).not.toBe(originalId);
  };
  vi.mocked(saveExecutionName).mockImplementation(async(_actor,_execution,request)=>{
    if(step==='name')persistCheck(request);
    return {execution_id:'ex-1',display_name:'原任务中文名称',revision:1};
  });
  vi.mocked(saveTaskNotification).mockImplementation(async(_actor,_execution,request)=>{
    if(step==='notification')persistCheck(request);
    return {} as never;
  });
  vi.mocked(getOperation).mockImplementation(async(_actor,id)=>{
    expect(id).toBe(originalId);
    return {operation_id:id,state:readState} as never;
  });
  const prep=saveLocalPreparation('owner',null,preference,'原任务中文名称');
  bindLocalPreparation('owner',prep,'review-1');
  render(<MemoryRouter initialEntries={[{pathname:'/workspace/create',search:'?task_entry=biore&task_id=review-1',state:{localPreparationId:prep}}]}>
    <BioreReview employee="owner" canCreate preparationId={prep} initialTaskName="原任务中文名称" initialNotification={preference} onDenied={vi.fn()}/>
  </MemoryRouter>);
  fireEvent.click(await screen.findByRole('button',{name:'确认测试任务'}));
  const retry=await screen.findByRole('button',{name:step==='name'?'重新登记任务名称':'重新登记任务提醒'});
  fireEvent.click(retry);
  if(readState!=='NOT_APPLIED'){
    await screen.findByText('原操作尚未确认未应用，请先查回原任务。');
    expect(JSON.parse(localStorage.getItem(key)!)[step].operationId).toBe(originalId);
    expect(saveExecutionName).toHaveBeenCalledOnce();
    expect(saveTaskNotification).toHaveBeenCalledTimes(step==='name'?0:1);
    expect(bindAndDispatch).toHaveBeenCalledOnce();
    return;
  }
  await screen.findByText('已查回本次复查任务。');
  expect(getOperation).toHaveBeenCalledOnce();
  expect(bindAndDispatch).toHaveBeenCalledOnce();
  expect(confirmReview).toHaveBeenCalledOnce();
  expect(saveTaskNotification).toHaveBeenCalledTimes(step==='name'?1:2);
});
