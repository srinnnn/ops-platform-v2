import React from 'react';
import {afterEach, expect, it, vi} from 'vitest';
import {cleanup,fireEvent,render,screen} from '@testing-library/react';
import {coreRequest} from '../api/core';
import TaskNotificationFields,{TaskTiming} from './TaskNotificationFields';

vi.mock('../api/core',()=>({coreRequest:vi.fn()}));
afterEach(()=>{cleanup();vi.resetAllMocks();});
const props={brand:'alpha',app:'daily',allowed:true};

it('only a returned contact can supply the selected recipient id',async()=>{
  vi.mocked(coreRequest).mockResolvedValue({state:'AVAILABLE',items:[
    {recipient_id:'80000000-0000-4000-8000-000000000001',display_name:'联系人'},{recipient_id:'80000000-0000-4000-8000-000000000002',display_name:'联系人'}],has_more:false});
  const page=render(<TaskNotificationFields {...props}/>);
  const input=screen.getByLabelText('选择接收对象');
  fireEvent.change(input,{target:{value:'联系'}});
  expect(page.container.querySelector('[name="recipient_id"]')).toBeNull();
  fireEvent.click(await screen.findByRole('button',{name:'联系人 · 80000000-0000-4000-8000-000000000002'}));
  expect((page.container.querySelector('[name="recipient_id"]') as HTMLInputElement).value).toBe('80000000-0000-4000-8000-000000000002');
  fireEvent.change(screen.getByLabelText('飞书接收对象'),{target:{value:'group'}});
  expect(page.container.querySelector('[name="recipient_id"]')).toBeNull();
  expect((input as HTMLInputElement).value).toBe('');
  expect(coreRequest).toHaveBeenCalledTimes(1);
  const [path,options]=vi.mocked(coreRequest).mock.calls[0];
  expect(new URL(path,'https://localhost').searchParams.get('brand_id')).toBe('alpha');
  expect(options?.method ?? 'GET').toBe('GET');
});
it('removes the selected recipient before effects when authorization changes',async()=>{
  vi.mocked(coreRequest).mockResolvedValue({state:'AVAILABLE',items:[
    {recipient_id:'80000000-0000-4000-8000-000000000001',display_name:'联系人'}],has_more:false});
  const captured:string[]=[];
  const inputRef=React.createRef<HTMLDivElement>();
  function Directory({snapshot}:{snapshot:object}){
    React.useLayoutEffect(()=>{
      captured.push(inputRef.current?.querySelector<HTMLInputElement>('[name="recipient_id"]')?.value ?? '');
    },[snapshot]);
    return <div ref={inputRef}><TaskNotificationFields {...props} accessSnapshot={snapshot}/></div>;
  }
  const page=render(<Directory snapshot={{}}/>);
  fireEvent.change(screen.getByLabelText('选择接收对象'),{target:{value:'联系'}});
  fireEvent.click(await screen.findByRole('button',{name:'联系人'}));
  expect(inputRef.current?.querySelector<HTMLInputElement>('[name="recipient_id"]')?.value).toBe('80000000-0000-4000-8000-000000000001');
  page.rerender(<Directory snapshot={{}}/>);
  expect(captured).toEqual(['','']);
});

it.each([['NOT_CONNECTED','飞书接收对象目录尚未接入。'],['UNAVAILABLE','暂时无法读取接收对象。'],['AVAILABLE','没有匹配的接收对象。']])(
  'distinguishes directory state %s',async(state,message)=>{
    vi.mocked(coreRequest).mockResolvedValue({state,items:[],has_more:false});
    render(<TaskNotificationFields {...props}/>);
    fireEvent.change(screen.getByLabelText('选择接收对象'),{target:{value:'合成'}});
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
});
it('checks reminder ordering only when a notification is requested',()=>{
  const page=render(<TaskTiming notify/>);
  expect(screen.queryByLabelText('计划执行时间')).toBeNull();
  fireEvent.click(screen.getByLabelText('定时执行'));
  fireEvent.change(screen.getByLabelText('计划执行时间'),{target:{value:'2099-01-05T12:00'}});
  fireEvent.change(screen.getByLabelText('提醒时间（自定义）'),{target:{value:'2099-01-05T12:01'}});
  expect(screen.getByText('提醒时间须晚于当前时间，且不能晚于计划执行时间。')).toBeTruthy();
  page.rerender(<TaskTiming notify={false}/>);
  expect(screen.queryByText('提醒时间须晚于当前时间，且不能晚于计划执行时间。')).toBeNull();
});
