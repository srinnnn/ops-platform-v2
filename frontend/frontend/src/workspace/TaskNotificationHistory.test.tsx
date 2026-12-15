import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {ApiError,coreRequest} from '../api/core';
import TaskNotificationHistory from './TaskNotificationHistory';

vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreRequest:vi.fn()}));
const request=vi.mocked(coreRequest);
const base='/me/executions/execution-1/notifications';
const result={notification_id:'1'.repeat(32),trigger:'RESULT:01',recipient_name:'测试乙',revision:1,status:'REJECTED',updated_at:'2026-12-01T10:10:10Z'};
const open=()=>render(<TaskNotificationHistory actor="owner" execution="execution-1"/>);
const writes=()=>request.mock.calls.filter(([,options])=>options?.method==='POST');
beforeEach(()=>localStorage.clear());
afterEach(()=>{cleanup();vi.resetAllMocks();});

it('结果待确认只查记录，不再次发送',async()=>{
  request.mockResolvedValueOnce({items:[{...result,status:'UNKNOWN'}]}).mockResolvedValueOnce({items:[{...result,status:'ACCEPTED'}]});
  open();
  await screen.findByText(/发送结果待确认/);
  expect(screen.queryByText('重试发送')).toBeNull();
  fireEvent.click(screen.getByText('核对发送记录'));
  await screen.findByText(/飞书已接收/);
  expect(request.mock.calls.map(([path])=>path)).toEqual([base+'/history',base+'/history']);
  expect(writes()).toHaveLength(0);
});

it('只按原通知版本重试一次，读回该条发送记录后确认回执',async()=>{
  let operation='',confirmed=false;
  request.mockImplementation(async(path,options)=>{
    if(path===base+'/history')return {items:[
      {...result,notification_id:'2'.repeat(32),status:'ACCEPTED',trigger:'REMINDER'},
      operation?{...result,revision:2,status:'PENDING'}:result,
    ]};
    if(path===base+'/retry'){operation=options?.operationId||'';return {};}
    if(path==='/operations/'+operation+'/acknowledgement')confirmed=true;
    return {operation_id:operation,operation_type:'task-notification.retry',state:'COMMITTED',
      created_at:result.updated_at,updated_at:result.updated_at,
      result_ref:{type:'task-notification',id:result.notification_id,execution_id:'execution-1',employee_id:'owner',revision:2},
      acknowledgement_state:confirmed?'ACKNOWLEDGED':'UNACKNOWLEDGED',available_acknowledgement_mode:confirmed?null:'OBJECT_VERIFIED',
      acknowledged_at:confirmed?result.updated_at:null,acknowledged_by:confirmed?'owner':null,
      acknowledgement_reason:confirmed?'verified':null,acknowledgement_mode:confirmed?'OBJECT_VERIFIED':null};
  });
  open();
  fireEvent.click(await screen.findByRole('button',{name:'重试发送给测试乙的任务结果'}));
  expect(writes()).toHaveLength(0);
  fireEvent.click(screen.getByText('确认重发'));
  await screen.findByText(/已接收重试请求/);
  expect(confirmed).toBe(true);
  expect(writes()).toHaveLength(1);
  expect(writes()[0]).toEqual([base+'/retry',expect.objectContaining({
    body:{expected_revision:1,notification_id:result.notification_id},operationId:operation,idempotencyKey:expect.any(String),
  })]);
  expect(localStorage.length).toBe(0);
});

it('重试断线后关闭再打开只核对原操作，不能再次提交',async()=>{
  request.mockImplementation(async path=>{
    if(path===base+'/history')return {items:[result]};
    throw new ApiError(0,'NETWORK_UNAVAILABLE','','UNKNOWN');
  });
  const view=open();
  fireEvent.click(await screen.findByText('重试发送'));
  fireEvent.click(screen.getByText('确认重发'));
  await screen.findByText(/重试结果待确认/);
  view.unmount();open();
  await screen.findByText(/重试结果待确认/);
  expect(screen.queryByText('重试发送')).toBeNull();
  expect(writes()).toHaveLength(1);
  await waitFor(()=>expect(request.mock.calls.filter(([path])=>path==='/operations/'+writes()[0][1]?.operationId)).toHaveLength(2));
});

it('不可把重复记录显示为可重试或空数据',async()=>{
  request.mockResolvedValue({items:[result,result]});
  open();
  await screen.findByRole('alert');
  expect(screen.queryByText('重试发送')).toBeNull();
  expect(screen.queryByText('暂无发送记录。')).toBeNull();
});
