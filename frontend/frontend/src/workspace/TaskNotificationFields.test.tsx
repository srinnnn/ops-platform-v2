import React from 'react';
import {afterEach, expect, it, vi} from 'vitest';
import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {coreRequest} from '../api/core';
import TaskNotificationFields,{TaskTiming} from './TaskNotificationFields';

vi.mock('../api/core',()=>({coreRequest:vi.fn()}));
afterEach(()=>{cleanup();vi.resetAllMocks();});
const props={employee:'owner',brand:'alpha',app:'daily',allowed:true};
const recipientID='80000000-0000-4000-8000-000000000001';
const self={state:'AVAILABLE',items:[{recipient_id:recipientID,display_name:'合成本人'}],has_more:false};
function pending(){
  let resolve!:(value:typeof self)=>void;
  const promise=new Promise<typeof self>(done=>{resolve=done;});
  return {promise,resolve};
}
function selected(container:HTMLElement){return container.querySelector<HTMLInputElement>('[name="recipient_id"]')?.value;}

it('自动读取当前员工并选择唯一的本人绑定，不提供收件人搜索或群选择',async()=>{
  const request=pending();
  vi.mocked(coreRequest).mockReturnValue(request.promise);
  const onSelection=vi.fn();
  const page=render(<TaskNotificationFields {...props} onSelection={onSelection}/>);
  expect(screen.getByText('正在核对你的飞书账号…')).toBeTruthy();
  expect(selected(page.container)).toBeUndefined();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
  await act(async()=>{request.resolve(self);});
  await waitFor(()=>expect(onSelection).toHaveBeenLastCalledWith({kind:'person',recipient_id:recipientID}));
  expect(selected(page.container)).toBe(recipientID);
  expect(screen.queryByRole('status')).toBeNull();
  expect(coreRequest).toHaveBeenCalledTimes(1);
  const [path,options]=vi.mocked(coreRequest).mock.calls[0];
  const url=new URL(path,'https://localhost');
  expect(url.pathname).toBe('/me/task-notification-self');
  expect([...url.searchParams.entries()]).toEqual([['brand_id','alpha'],['application_id','daily']]);
  expect(options?.method ?? 'GET').toBe('GET');
});

it.each([
  {employee:'owner',allowed:false,brand:'alpha',app:'daily'},
  {employee:'owner',allowed:true,brand:'',app:'daily'},
  {employee:'owner',allowed:true,brand:'alpha',app:''},
  {employee:'',allowed:true,brand:'alpha',app:'daily'},
])('无授权或缺少品牌应用时不请求且不选中本人：%j',async scope=>{
  const onSelection=vi.fn();
  const page=render(<TaskNotificationFields {...scope} onSelection={onSelection}/>);
  expect(coreRequest).not.toHaveBeenCalled();
  expect(selected(page.container)).toBeUndefined();
  expect(onSelection.mock.calls.every(([choice])=>choice===undefined)).toBe(true);
});

it.each([
  ['NOT_CONNECTED','你的飞书账号尚未绑定。'],
  ['UNAVAILABLE','暂时无法读取你的飞书账号。'],
])('区分未绑定和不可用：%s',async(state,message)=>{
  vi.mocked(coreRequest).mockResolvedValue({state,items:[],has_more:false});
  const onSelection=vi.fn();
  const page=render(<TaskNotificationFields {...props} onSelection={onSelection}/>);
  expect(await screen.findByText(message)).toBeTruthy();
  expect(selected(page.container)).toBeUndefined();
  expect(onSelection.mock.calls.every(([choice])=>choice===undefined)).toBe(true);
});

it.each([
  {...self,items:[...self.items,{recipient_id:'80000000-0000-4000-8000-000000000002',display_name:'其他人'}]},
  {...self,has_more:true},
  {...self,items:[]},
  {...self,items:[{recipient_id:'external-user-id',display_name:'合成本人'}]},
  {...self,items:[{recipient_id:recipientID,display_name:'  '}]},
  {...self,state:'NOT_CONNECTED'},
  {...self,state:'UNKNOWN'},
  null,
])('拒绝歧义或无效的本人绑定响应：%j',async response=>{
  vi.mocked(coreRequest).mockResolvedValue(response);
  const onSelection=vi.fn();
  const page=render(<TaskNotificationFields {...props} onSelection={onSelection}/>);
  expect(await screen.findByText('暂时无法读取你的飞书账号。')).toBeTruthy();
  expect(selected(page.container)).toBeUndefined();
  expect(onSelection.mock.calls.every(([choice])=>choice===undefined)).toBe(true);
});

it('请求失败时不使用旧绑定或推测收件人',async()=>{
  vi.mocked(coreRequest).mockRejectedValue(new Error('合成网络故障'));
  const page=render(<TaskNotificationFields {...props}/>);
  expect(await screen.findByText('暂时无法读取你的飞书账号。')).toBeTruthy();
  expect(selected(page.container)).toBeUndefined();
});

it.each(['employee','brand','app','accessSnapshot'] as const)('改变%s时在布局阶段即清除旧绑定并重新核对',async field=>{
  const request=pending();
  vi.mocked(coreRequest).mockResolvedValueOnce(self).mockReturnValueOnce(request.promise);
  const captured:(string|undefined)[]=[];
  const inputRef=React.createRef<HTMLDivElement>();
  const onSelection=vi.fn();
  const initial={...props,accessSnapshot:{}};
  function Directory({scope}:{scope:typeof initial}){
    React.useLayoutEffect(()=>{captured.push(inputRef.current?selected(inputRef.current):undefined);},[scope]);
    return <div ref={inputRef}><TaskNotificationFields {...scope} onSelection={onSelection}/></div>;
  }
  const page=render(<Directory scope={initial}/>);
  await waitFor(()=>expect(selected(page.container)).toBe(recipientID));
  const updated={...initial,[field]:field==='accessSnapshot'?{}:'changed'};
  page.rerender(<Directory scope={updated}/>);
  expect(captured).toEqual([undefined,undefined]);
  expect(selected(page.container)).toBeUndefined();
  expect(onSelection).toHaveBeenLastCalledWith(undefined);
  expect(coreRequest).toHaveBeenCalledTimes(2);
  expect(screen.getByText('正在核对你的飞书账号…')).toBeTruthy();
  await act(async()=>{request.resolve(self);});
  await waitFor(()=>expect(selected(page.container)).toBe(recipientID));
});

it('授权撤销立即清除绑定并中止旧请求，不再请求本人',async()=>{
  vi.mocked(coreRequest).mockResolvedValue(self);
  const onSelection=vi.fn();
  const page=render(<TaskNotificationFields {...props} onSelection={onSelection}/>);
  await waitFor(()=>expect(selected(page.container)).toBe(recipientID));
  const signal=vi.mocked(coreRequest).mock.calls[0][1]?.signal;
  page.rerender(<TaskNotificationFields {...props} allowed={false} onSelection={onSelection}/>);
  expect(selected(page.container)).toBeUndefined();
  expect(signal?.aborted).toBe(true);
  expect(coreRequest).toHaveBeenCalledTimes(1);
  expect(onSelection).toHaveBeenLastCalledWith(undefined);
});

it.each(['employee','brand','app','accessSnapshot'] as const)('旧请求晚到不能污染新的%s范围',async field=>{
  const previous=pending(),current=pending();
  vi.mocked(coreRequest).mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise);
  const onSelection=vi.fn();
  const initial={...props,accessSnapshot:{}};
  const page=render(<TaskNotificationFields {...initial} onSelection={onSelection}/>);
  const oldSignal=vi.mocked(coreRequest).mock.calls[0][1]?.signal;
  const updated={...initial,[field]:field==='accessSnapshot'?{}:'changed'};
  page.rerender(<TaskNotificationFields {...updated} onSelection={onSelection}/>);
  expect(oldSignal?.aborted).toBe(true);
  const currentID='80000000-0000-4000-8000-000000000002';
  await act(async()=>{current.resolve({...self,items:[{recipient_id:currentID,display_name:'新的合成本人'}]});});
  await waitFor(()=>expect(selected(page.container)).toBe(currentID));
  await act(async()=>{previous.resolve(self);});
  expect(selected(page.container)).toBe(currentID);
  expect(onSelection).toHaveBeenLastCalledWith({kind:'person',recipient_id:currentID});
  expect(onSelection.mock.calls.some(([choice])=>choice?.recipient_id===recipientID)).toBe(false);
});

it('超管必须搜索并点击返回员工，输入文字不能成为通知收件人',async()=>{
  const onSelection=vi.fn();
  vi.mocked(coreRequest).mockResolvedValue({...self,items:[
    {recipient_id:recipientID,display_name:'合成员工'},
    {recipient_id:'80000000-0000-4000-8000-000000000002',display_name:'其他员工'},
  ]});
  const page=render(<TaskNotificationFields {...props} isSuperadmin onSelection={onSelection}/>);
  expect(coreRequest).not.toHaveBeenCalled();
  const input=screen.getByLabelText('选择接收员工');
  fireEvent.change(input,{target:{value:'合'}});
  expect(coreRequest).not.toHaveBeenCalled();
  expect(selected(page.container)).toBeUndefined();
  fireEvent.change(input,{target:{value:'合成'}});
  fireEvent.click(await screen.findByRole('button',{name:'合成员工'}));
  expect(selected(page.container)).toBe(recipientID);
  expect((input as HTMLInputElement).value).toBe('合成员工');
  expect(onSelection).toHaveBeenLastCalledWith({kind:'person',recipient_id:recipientID});
  expect(screen.queryByRole('combobox')).toBeNull();
  const [path]=vi.mocked(coreRequest).mock.calls[0];
  const url=new URL(path,'https://localhost');
  expect(url.pathname).toBe('/me/task-notification-employees');
  expect(url.searchParams.get('brand_id')).toBe(props.brand);
  expect(url.searchParams.get('application_id')).toBe(props.app);
  expect(url.searchParams.get('q')).toBe('合成');
  fireEvent.change(input,{target:{value:'其他'}});
  expect(selected(page.container)).toBeUndefined();
  expect(onSelection).toHaveBeenLastCalledWith(undefined);
});

it('切换为超管时立即清除本人绑定，必须重新选择接收员工',async()=>{
  vi.mocked(coreRequest).mockResolvedValue(self);
  const onSelection=vi.fn();
  const captured:(string|undefined)[]=[];
  const ref=React.createRef<HTMLDivElement>();
  function Directory({admin}:{admin:boolean}){
    React.useLayoutEffect(()=>{captured.push(ref.current?selected(ref.current):undefined);},[admin]);
    return <div ref={ref}><TaskNotificationFields {...props} isSuperadmin={admin} onSelection={onSelection}/></div>;
  }
  const page=render(<Directory admin={false}/>);
  await waitFor(()=>expect(selected(page.container)).toBe(recipientID));
  page.rerender(<Directory admin/>);
  expect(captured).toEqual([undefined,undefined]);
  expect(selected(page.container)).toBeUndefined();
  expect(onSelection).toHaveBeenLastCalledWith(undefined);
  expect(screen.getByLabelText('选择接收员工')).toBeTruthy();
  expect(coreRequest).toHaveBeenCalledTimes(1);
});

it('超管已有选择时降为普通员工，在布局阶段清除他人绑定',async()=>{
  const own=pending();
  const otherID='80000000-0000-4000-8000-000000000002';
  vi.mocked(coreRequest).mockResolvedValueOnce({...self,items:[{recipient_id:otherID,display_name:'其他员工'}]}).mockReturnValueOnce(own.promise);
  const captured:(string|undefined)[]=[];
  const ref=React.createRef<HTMLDivElement>();
  const onSelection=vi.fn();
  function Directory({admin}:{admin:boolean}){
    React.useLayoutEffect(()=>{captured.push(ref.current?selected(ref.current):undefined);},[admin]);
    return <div ref={ref}><TaskNotificationFields {...props} isSuperadmin={admin} onSelection={onSelection}/></div>;
  }
  const page=render(<Directory admin/>);
  fireEvent.change(screen.getByLabelText('选择接收员工'),{target:{value:'其他'}});
  fireEvent.click(await screen.findByRole('button',{name:'其他员工'}));
  expect(selected(page.container)).toBe(otherID);
  page.rerender(<Directory admin={false}/>);
  expect(captured).toEqual([undefined,undefined]);
  expect(onSelection).toHaveBeenLastCalledWith(undefined);
  await act(async()=>{own.resolve(self);});
  await waitFor(()=>expect(selected(page.container)).toBe(recipientID));
});

it('切回普通员工时立即清除超管选择，并忽略未完成的超管搜索',async()=>{
  const stale=pending(),own=pending();
  const otherID='80000000-0000-4000-8000-000000000002';
  vi.mocked(coreRequest)
    .mockResolvedValueOnce({...self,items:[{recipient_id:otherID,display_name:'其他员工'}]})
    .mockReturnValueOnce(stale.promise)
    .mockReturnValueOnce(own.promise);
  const onSelection=vi.fn();
  const page=render(<TaskNotificationFields {...props} isSuperadmin onSelection={onSelection}/>);
  const input=screen.getByLabelText('选择接收员工');
  fireEvent.change(input,{target:{value:'其他'}});
  fireEvent.click(await screen.findByRole('button',{name:'其他员工'}));
  expect(selected(page.container)).toBe(otherID);
  fireEvent.change(input,{target:{value:'员工'}});
  await waitFor(()=>expect(coreRequest).toHaveBeenCalledTimes(2));
  const staleSignal=vi.mocked(coreRequest).mock.calls[1][1]?.signal;
  page.rerender(<TaskNotificationFields {...props} isSuperadmin={false} onSelection={onSelection}/>);
  expect(selected(page.container)).toBeUndefined();
  expect(staleSignal?.aborted).toBe(true);
  expect(screen.queryByLabelText('选择接收员工')).toBeNull();
  expect(screen.getByText('正在核对你的飞书账号…')).toBeTruthy();
  await act(async()=>{own.resolve(self);});
  await waitFor(()=>expect(selected(page.container)).toBe(recipientID));
  await act(async()=>{stale.resolve({...self,items:[{recipient_id:otherID,display_name:'其他员工'}]});});
  expect(selected(page.container)).toBe(recipientID);
  expect(onSelection).toHaveBeenLastCalledWith({kind:'person',recipient_id:recipientID});
});

it('切为超管后晚到的本人请求不能自动选择任何员工',async()=>{
  const own=pending();
  vi.mocked(coreRequest).mockReturnValue(own.promise);
  const onSelection=vi.fn();
  const page=render(<TaskNotificationFields {...props} onSelection={onSelection}/>);
  const signal=vi.mocked(coreRequest).mock.calls[0][1]?.signal;
  page.rerender(<TaskNotificationFields {...props} isSuperadmin onSelection={onSelection}/>);
  expect(signal?.aborted).toBe(true);
  await act(async()=>{own.resolve(self);});
  expect(selected(page.container)).toBeUndefined();
  expect(onSelection.mock.calls.every(([choice])=>choice===undefined)).toBe(true);
});

it.each(['role','accessSnapshot'] as const)('超管%s更新后重新返回同一员工目录，必须重新手选',async change=>{
  vi.mocked(coreRequest).mockResolvedValue(self);
  const onSelection=vi.fn();
  const snapshot={};
  function page(admin:boolean,accessSnapshot:object){
    return <TaskNotificationFields {...props} isSuperadmin={admin} accessSnapshot={accessSnapshot} onSelection={onSelection}/>;
  }
  const view=render(page(true,snapshot));
  fireEvent.change(screen.getByLabelText('选择接收员工'),{target:{value:'合成'}});
  fireEvent.click(await screen.findByRole('button',{name:'合成本人'}));
  expect(selected(view.container)).toBe(recipientID);
  expect((screen.getByLabelText('选择接收员工') as HTMLInputElement).value).toBe('合成本人');
  if(change==='role'){
    view.rerender(page(false,snapshot));
    await waitFor(()=>expect(selected(view.container)).toBe(recipientID));
    view.rerender(page(true,snapshot));
  }else{
    view.rerender(page(true,{}));
  }
  expect(selected(view.container)).toBeUndefined();
  expect(onSelection).toHaveBeenLastCalledWith(undefined);
  const employee=await screen.findByRole('button',{name:'合成本人'});
  expect(selected(view.container)).toBeUndefined();
  expect(onSelection).toHaveBeenLastCalledWith(undefined);
  fireEvent.click(employee);
  expect(selected(view.container)).toBe(recipientID);
  expect((screen.getByLabelText('选择接收员工') as HTMLInputElement).value).toBe('合成本人');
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

it.each([false,true])('AF 默认本人，授权搜索可跨关键词多选和移除，权限刷新后逐人核对并保留选择 admin=%s',async(isSuperadmin)=>{
  const select=vi.fn(), second=crypto.randomUUID(),third=crypto.randomUUID();
  vi.mocked(coreRequest).mockImplementation(async path=>{
    if(path.includes('notification-self'))return self as never;
    const first=new URL(path,'https://example.invalid').searchParams.get('q')==='同事甲';
    return {...self,items:[{display_name:first?'同事甲':'同事乙',recipient_id:first?second:third}]} as never;
  });
  const view=(accessSnapshot:object)=><TaskNotificationFields {...props} brand="e4df136a99874a164cf5910e8f8921c9"
    app="p4-anf-hco-review" isSuperadmin={isSuperadmin} accessSnapshot={accessSnapshot} onSelection={select}/>;
  const result=render(view({}));
  const me=await screen.findByRole('checkbox',{name:/本人/});
  expect((me as HTMLInputElement).checked).toBe(true);
  for(const name of ['同事甲','同事乙']){
    fireEvent.change(screen.getByRole('searchbox'),{target:{value:name}});
    fireEvent.click(await screen.findByRole('checkbox',{name}));
  }
  expect(select).toHaveBeenLastCalledWith({kind:'person',recipient_id:recipientID,include_result:true,additional_recipient_ids:[second,third]});
  fireEvent.click(me);
  expect(select).toHaveBeenLastCalledWith({kind:'person',recipient_id:second,include_result:true,additional_recipient_ids:[third]});
  select.mockClear();
  result.rerender(view({}));
  expect(select).toHaveBeenLastCalledWith(undefined);
  await waitFor(()=>expect(select).toHaveBeenLastCalledWith({kind:'person',recipient_id:second,include_result:true,additional_recipient_ids:[third]}));
  expect(select.mock.calls.some(([choice])=>choice?.recipient_id===recipientID)).toBe(false);
  expect(screen.getByRole('checkbox',{name:/本人/,checked:false})).toBeTruthy();
});

const pilotScopes=[
  ['b3fcfcc319ba669fae2a92780cc62601','p4-bape-price-verification'],
  ['842552234f8c9496f6c55ba2359ae221','p4-rapido-review'],
  ['44fb5b8cf9f4700a8ca57bd06605377e','p4-columbia-review'],
];
it.each(pilotScopes.flatMap(([brand,app])=>[true,false].map(admin=>({brand,app,admin}))))('本人固定，目录仅供选择，刷新后重核同事，切换角色不沿用他人：$app admin=$admin',async({brand,app,admin})=>{
  const select=vi.fn(),scope={},extra=crypto.randomUUID();
  const onlySelf={kind:'person',recipient_id:recipientID,include_result:true};
  vi.mocked(coreRequest).mockImplementation(async path=>path.includes('notification-self')?self as never:
    {...self,items:[self.items[0],{display_name:'同事甲',recipient_id:extra}]} as never);
  const view=(isSuperadmin:boolean,accessSnapshot:object)=><TaskNotificationFields {...props} brand={brand} app={app}
    isSuperadmin={isSuperadmin} accessSnapshot={accessSnapshot} onSelection={select}/>;
  const page=render(view(admin,scope));
  const owner=await screen.findByRole('checkbox',{name:/本人/}) as HTMLInputElement;
  expect(owner.disabled&&owner.checked).toBe(true);
  const input=screen.getByRole('searchbox');
  fireEvent.change(input,{target:{value:'同'}});
  expect(coreRequest).toHaveBeenCalledTimes(1);
  fireEvent.change(input,{target:{value:'同事'}});
  const peer=await screen.findByRole('checkbox',{name:'同事甲'}) as HTMLInputElement;
  expect(peer.checked).toBe(false);
  expect(select).toHaveBeenLastCalledWith(onlySelf);
  expect(vi.mocked(coreRequest).mock.calls[1][0]).toBe('/me/task-notification-employees?'+new URLSearchParams({brand_id:brand,application_id:app,q:'同事'}));
  fireEvent.click(peer);
  expect(select).toHaveBeenLastCalledWith({...onlySelf,additional_recipient_ids:[extra]});
  fireEvent.click(peer);
  expect(select).toHaveBeenLastCalledWith(onlySelf);
  fireEvent.click(peer);
  page.rerender(view(admin,{}));
  expect(select).toHaveBeenLastCalledWith(undefined);
  await waitFor(()=>expect(select).toHaveBeenLastCalledWith({...onlySelf,additional_recipient_ids:[extra]}));
  expect(screen.getByRole('checkbox',{name:'同事甲',checked:true})).toBeTruthy();
  expect(screen.getByRole('checkbox',{name:/本人/,checked:true}).hasAttribute('disabled')).toBe(true);
  page.rerender(view(!admin,scope));
  expect(screen.queryByRole('checkbox',{name:'同事甲'})).toBeNull();
  await waitFor(()=>expect(select).toHaveBeenLastCalledWith(onlySelf));
});
it('三品牌未绑定本人时不能仅选择其他同事',async()=>{
  const [brand,app]=pilotScopes[0],select=vi.fn();
  vi.mocked(coreRequest).mockResolvedValue({state:'NOT_CONNECTED',items:[],has_more:false});
  render(<TaskNotificationFields {...props} brand={brand} app={app} isSuperadmin onSelection={select}/>);
  await screen.findByText(/尚未绑定/);
  expect((screen.getByRole('searchbox') as HTMLInputElement).disabled).toBe(true);
  expect(select).toHaveBeenLastCalledWith(undefined);
});
it('普通员工只可另选19人，撤权立即清除附加名单',async()=>{
  const [brand,app]=pilotScopes[1],select=vi.fn();
  const items=Array.from({length:20},(_,n)=>({display_name:'同事'+n,recipient_id:crypto.randomUUID()}));
  vi.mocked(coreRequest).mockImplementation(async path=>path.includes('notification-self')?self as never:{...self,items} as never);
  const view=(allowed:boolean)=><TaskNotificationFields {...props} brand={brand} app={app} allowed={allowed} onSelection={select}/>;
  const page=render(view(true));
  await screen.findByText(/本人 · /);
  fireEvent.change(screen.getByRole('searchbox'),{target:{value:'同事'}});
  await screen.findByText('同事0');
  const peers=screen.getAllByRole('checkbox',{name:/同事/}) as HTMLInputElement[];
  peers.slice(0,19).forEach(box=>fireEvent.click(box));
  expect(peers[19].disabled).toBe(true);
  expect(select).toHaveBeenLastCalledWith(expect.objectContaining({recipient_id:recipientID,additional_recipient_ids:items.slice(0,19).map(i=>i.recipient_id)}));
  page.rerender(view(false));
  expect(select).toHaveBeenLastCalledWith(undefined);
  expect(screen.queryByText('同事0')).toBeNull();
});

const review={...props,brand:'e4df136a99874a164cf5910e8f8921c9',app:'p4-anf-hco-review'};
it('按工号搜索，未关联和冲突员工只显示原因，不提交姓名或工号',async()=>{
  const select=vi.fn(),id=crypto.randomUUID();
  vi.mocked(coreRequest).mockResolvedValueOnce({state:'NOT_CONNECTED',reason:'NO_PERMISSION',items:[],has_more:false})
    .mockResolvedValueOnce({...self,items:[
      {display_name:'同事',employee_number:'0011',recipient_id:'',reason:'UNBOUND'},
      {display_name:'同事',employee_number:'0012',recipient_id:'',reason:'CONFLICT'},
      {display_name:'同事',employee_number:'0013',recipient_id:id},
    ]});
  render(<TaskNotificationFields {...review} onSelection={select}/>);
  await screen.findByText(/飞书通讯录权限不足/);
  fireEvent.change(screen.getByRole('searchbox'),{target:{value:'001'}});
  expect((await screen.findByRole('checkbox',{name:/0011.*尚未关联/})).hasAttribute('disabled')).toBe(true);
  expect(screen.getByRole('checkbox',{name:/0012.*身份冲突/}).hasAttribute('disabled')).toBe(true);
  expect(vi.mocked(coreRequest).mock.calls[1][0]).toBe('/me/task-notification-employees?brand_id='+review.brand+'&application_id='+review.app+'&q=001');
  expect(select).toHaveBeenLastCalledWith(undefined);
  fireEvent.click(screen.getByRole('checkbox',{name:/0013/}));
  expect(select).toHaveBeenLastCalledWith({kind:'person',recipient_id:id,include_result:true});
});
it('复用名单须显式请求当前范围，只提交本次核权通过的名单，空名单或无效响应保留当前选择',async()=>{
  const select=vi.fn(),id=crypto.randomUUID(),last=pending();
  vi.mocked(coreRequest).mockResolvedValueOnce(self).mockReturnValueOnce(last.promise)
    .mockResolvedValueOnce({...self,items:[]}).mockResolvedValueOnce({...self,has_more:true});
  render(<TaskNotificationFields {...review} onSelection={select}/>);
  const owner=await screen.findByRole('checkbox',{name:/本人/});
  expect(coreRequest).toHaveBeenCalledTimes(1);
  const reuse=screen.getByRole('button',{name:'使用上次接收人'});
  fireEvent.click(reuse);
  expect(vi.mocked(coreRequest).mock.calls[1][0]).toBe('/me/task-notification-last?brand_id='+review.brand+'&application_id='+review.app);
  expect(owner.hasAttribute('disabled')).toBe(true);
  expect(select).toHaveBeenLastCalledWith(undefined);
  await act(async()=>last.resolve({...self,items:[{recipient_id:id,display_name:'合成同事'}]}));
  expect((owner as HTMLInputElement).checked).toBe(false);
  expect(select).toHaveBeenLastCalledWith({kind:'person',recipient_id:id,include_result:true});
  for(const notice of [/没有可复用/,/暂时无法核对上次/]){
    fireEvent.click(reuse);
    await screen.findByText(notice);
    expect(select).toHaveBeenLastCalledWith({kind:'person',recipient_id:id,include_result:true});
  }
});
it('授权刷新后晚到的上次名单不可生效',async()=>{
  const select=vi.fn(),last=pending(),stale=crypto.randomUUID();
  vi.mocked(coreRequest).mockResolvedValueOnce(self).mockReturnValueOnce(last.promise).mockResolvedValueOnce(self);
  const view=(snapshot:object)=><TaskNotificationFields {...review} accessSnapshot={snapshot} onSelection={select}/>;
  const page=render(view({}));
  await screen.findByRole('checkbox',{name:/本人/});
  fireEvent.click(screen.getByRole('button',{name:'使用上次接收人'}));
  page.rerender(view({}));
  expect(vi.mocked(coreRequest).mock.calls[1][1]?.signal?.aborted).toBe(true);
  await act(async()=>last.resolve({...self,items:[{recipient_id:stale,display_name:'旧同事'}]}));
  expect(screen.queryByText('旧同事')).toBeNull();
  expect(select).toHaveBeenLastCalledWith({kind:'person',recipient_id:recipientID,include_result:true});
});

it('三品牌复用名单保留本人，超出人数限制时不替换名单',async()=>{
  const [brand,app]=pilotScopes[0],select=vi.fn(),id=crypto.randomUUID();
  vi.mocked(coreRequest).mockResolvedValueOnce(self)
    .mockResolvedValueOnce({...self,items:[{recipient_id:id,display_name:'同事'}]})
    .mockResolvedValueOnce({...self,items:Array.from({length:20},(_,i)=>({recipient_id:crypto.randomUUID(),display_name:'同事'+i}))});
  render(<TaskNotificationFields {...props} brand={brand} app={app} onSelection={select}/>);
  await screen.findByRole('checkbox',{name:/本人/});
  const reuse=screen.getByRole('button',{name:'使用上次接收人'});
  fireEvent.click(reuse);
  await screen.findByText(/选中 2 人/);
  const selection={kind:'person',recipient_id:recipientID,include_result:true,additional_recipient_ids:[id]};
  await waitFor(()=>expect(select).toHaveBeenLastCalledWith(selection));
  fireEvent.click(reuse);
  await screen.findByText(/超过 20 人/);
  await waitFor(()=>expect(select).toHaveBeenLastCalledWith(selection));
});

it('刷新后核对失败不可退回本人，旧查询不能放行，可取消未确认的接收人',async()=>{
  const select=vi.fn(),late=pending(),id=crypto.randomUUID();
  const peer={display_name:'合成同事',recipient_id:id};
  const found={...self,items:[peer]};
  const target={...props,brand:'ac21743329a6a4f80f7be4438c19c5ef',app:'p4-anf-hco-review'};
  const view=()=><TaskNotificationFields {...target} accessSnapshot={{}} onSelection={select}/>;
  let calls=0;
  vi.mocked(coreRequest).mockImplementation(async path=>{
    if(path.includes('notification-self'))return self as never;
    if(++calls===1)return found as never;
    if(calls===2)return late.promise as never;
    throw new Error('offline');
  });
  const page=render(view());
  await screen.findByRole('checkbox',{name:/本人/,checked:true});
  fireEvent.change(screen.getByRole('searchbox'),{target:{value:'合成'}});
  fireEvent.click(await screen.findByRole('checkbox',{name:peer.display_name}));
  expect(select).toHaveBeenLastCalledWith(expect.objectContaining({additional_recipient_ids:[id]}));
  select.mockClear();
  page.rerender(view());
  await waitFor(()=>expect(calls).toBe(2));
  page.rerender(view());
  await screen.findByRole('alert');
  await act(async()=>late.resolve(found));
  expect(select.mock.calls.every(([choice])=>choice===undefined)).toBe(true);
  expect(screen.queryByText(peer.display_name)).toBeNull();
  fireEvent.click(screen.getByRole('checkbox',{name:/未确认/}));
  expect(select).toHaveBeenLastCalledWith({kind:'person',recipient_id:recipientID,include_result:true});
});

it('主动清空名单后刷新不能默认补回本人，本人换绑不能自动替换',async()=>{
  const select=vi.fn(),other=crypto.randomUUID();
  vi.mocked(coreRequest).mockResolvedValueOnce(self).mockResolvedValueOnce(self)
    .mockResolvedValueOnce({...self,items:[{...self.items[0],recipient_id:other}]});
  const view=()=><TaskNotificationFields {...props} brand="e4df136a99874a164cf5910e8f8921c9"
    app="p4-anf-hco-review" accessSnapshot={{}} onSelection={select}/>;
  const page=render(view());
  fireEvent.click(await screen.findByRole('checkbox',{name:/本人/,checked:true}));
  page.rerender(view());
  await screen.findByText('请至少选择一名接收人。');
  expect(select).toHaveBeenLastCalledWith(undefined);
  fireEvent.click(screen.getByRole('checkbox',{name:/本人/,checked:false}));
  expect(select).toHaveBeenLastCalledWith(expect.objectContaining({recipient_id:recipientID}));
  page.rerender(view());
  await screen.findByRole('alert');
  expect(select).toHaveBeenLastCalledWith(undefined);
});
