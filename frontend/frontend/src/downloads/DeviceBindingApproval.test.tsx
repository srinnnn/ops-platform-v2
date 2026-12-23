import React from 'react';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import DeviceBindingApproval from './DeviceBindingApproval';
import EmployeeClientDownload from './EmployeeClientDownload';
import {approveDevice,startDeviceApprovalIntent} from '../api/deviceBindings';
const actor=vi.hoisted(()=>({id:'owner'}));
vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({user:{employee_id:actor.id}})}));
vi.mock('../api/deviceBindings',async original=>({...await original<typeof import('../api/deviceBindings')>(),approveDevice:vi.fn()}));
const challenge='AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const data={binding_id:'b'.repeat(32),employee_id:'owner',device_name:'我的电脑',resource_id:'c'.repeat(32),resource_generation:1,approved_at:'2099-01-01T00:00:00Z',redeem_by:'2099-01-01T00:05:00Z',expires_at:'2099-01-01T01:00:00Z',revision:1,revoked:false,redeemed:false};
beforeEach(()=>{localStorage.clear();actor.id='owner';vi.stubGlobal('fetch',vi.fn(async()=>({status:404,ok:false})));});
afterEach(()=>{cleanup();vi.resetAllMocks();vi.unstubAllGlobals();});
it('有效请求只在本人点击后批准，不自动批准或声称已经在线',async()=>{
 vi.mocked(approveDevice).mockResolvedValue(data);
 render(<DeviceBindingApproval challenge={challenge} deviceName="我的电脑" validQuery/>);
 expect(approveDevice).not.toHaveBeenCalled();
 fireEvent.click(screen.getByRole('button',{name:'确认连接此电脑'}));
 expect(await screen.findByRole('status')).toHaveProperty('textContent','设备连接已确认，请返回客户端查看连接状态。');
 expect(approveDevice).toHaveBeenCalledTimes(1);expect(screen.queryByText('设备在线')).toBeNull();
});
it.each([{challenge:'invalid',deviceName:'我的电脑',validQuery:true},{challenge,deviceName:'我的电脑',validQuery:false},{challenge,deviceName:'a\u200bb',validQuery:true}])('非法请求不显示批准动作',props=>{
 render(<DeviceBindingApproval {...props}/>);expect(screen.getByRole('alert')).toBeTruthy();expect(screen.queryByRole('button')).toBeNull();expect(approveDevice).not.toHaveBeenCalled();
});
it('同一请求并发点击只发一次；失响应显示原结果恢复，不换新请求',async()=>{
 let fail!:(e:Error)=>void;
 vi.mocked(approveDevice).mockImplementationOnce(()=>new Promise((_,reject)=>{fail=reject;}));
 render(<DeviceBindingApproval challenge={challenge} deviceName="我的电脑" validQuery/>);
 const button=screen.getByRole('button',{name:'确认连接此电脑'});fireEvent.click(button);fireEvent.click(button);
 expect(approveDevice).toHaveBeenCalledTimes(1);
 fail(new Error('原结果待核实'));
 await screen.findByRole('alert');
 expect(screen.queryByText('设备连接已确认，请返回客户端查看连接状态。')).toBeNull();
});
it('默认下载页面不加入批准组件，也不提供旧模拟安装包',async()=>{
 render(<MemoryRouter initialEntries={['/downloads']}><EmployeeClientDownload/></MemoryRouter>);
 expect(await screen.findByRole('link',{name:'下载 Chrome 插件（ZIP）'})).toBeTruthy();
 expect(screen.queryByRole('button',{name:'确认连接此电脑'})).toBeNull();expect(screen.queryAllByRole('link',{name:/下载/}).map(link=>link.textContent)).toEqual(['下载 Chrome 插件（ZIP）']);expect(approveDevice).not.toHaveBeenCalled();
});
it('下载页只有严格唯一挑战参数才允许确认，重复或额外参数拒绝',()=>{
 render(<MemoryRouter initialEntries={['/downloads?device_challenge='+challenge+'&device_name=电脑&device_challenge='+challenge]}><EmployeeClientDownload/></MemoryRouter>);
 expect(screen.getByRole('alert')).toBeTruthy();expect(screen.queryByRole('button',{name:'确认连接此电脑'})).toBeNull();
});

it('扩展登记默认关闭，只有明确勾选才提交定时能力',async()=>{
 vi.mocked(approveDevice).mockResolvedValue({...data,client:'chrome',scheduled_reviews:true});
 render(<MemoryRouter initialEntries={['/downloads?device_challenge='+challenge+'&device_name=我的电脑&scheduled_reviews=1&client=chrome']}><EmployeeClientDownload/></MemoryRouter>);
 const choice=screen.getByRole('checkbox',{name:/登记这台电脑 30 天/}) as HTMLInputElement;
 expect(choice.checked).toBe(false);expect(screen.queryByRole('link',{name:/下载/})).toBeNull();
 expect(screen.getByText(/登记有效期内.*中台登录自然过期.*本人另行确认.*不接收业务任务/)).toBeTruthy();
 fireEvent.click(choice);expect(approveDevice).not.toHaveBeenCalled();
 fireEvent.click(screen.getByRole('button',{name:'确认连接此电脑'}));
 await screen.findByText(/已确认定时复查登记/);
 expect(approveDevice).toHaveBeenCalledWith(expect.objectContaining({client:'chrome',scheduled_reviews:true}),expect.anything());
});
it('过渡期原电脑仍可经本人确认连接，不能获得插件定时授权',()=>{
 vi.mocked(approveDevice).mockImplementation(()=>new Promise(()=>{}));
 render(<DeviceBindingApproval challenge={challenge} deviceName="我的电脑" validQuery/>);
 expect(screen.queryByRole('checkbox')).toBeNull();
 expect(approveDevice).not.toHaveBeenCalled();
 expect(()=>startDeviceApprovalIntent('owner',challenge,'我的电脑',true)).toThrow();
 fireEvent.click(screen.getByRole('button',{name:'确认连接此电脑'}));
 const intent=vi.mocked(approveDevice).mock.calls[0][0];
 expect(intent.client).toBeUndefined();
 expect(intent.scheduled_reviews).toBeUndefined();
});
it('原设备已提交的请求只能核对，不增加授权',async()=>{
 const page=<DeviceBindingApproval challenge={challenge} deviceName="我的电脑" validQuery/>;
 const intent=startDeviceApprovalIntent('owner',challenge,'我的电脑');intent.attempted=true;
 localStorage.setItem('ops-device-approval:owner:'+challenge,JSON.stringify(intent));
 vi.mocked(approveDevice).mockResolvedValue(data);render(page);
 expect(screen.queryByRole('checkbox')).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:'核对原连接结果'}));
 await screen.findByText('设备连接已确认，请返回客户端查看连接状态。');
 expect(approveDevice).toHaveBeenCalledWith(intent,expect.anything());
});

it('另一标签更新原登记后核对动作不发起新的批准',async()=>{
 const old=startDeviceApprovalIntent('owner',challenge,'我的电脑',false,'chrome');
 const key='ops-device-approval:owner:'+challenge;
 localStorage.setItem(key,JSON.stringify({...old,attempted:true}));
 render(<DeviceBindingApproval challenge={challenge} deviceName="我的电脑" validQuery client="chrome"/>);
 const verify=await screen.findByRole('button',{name:'核对原连接结果'});
 localStorage.setItem(key,JSON.stringify({...old,operationId:crypto.randomUUID(),idempotencyKey:crypto.randomUUID()}));
 fireEvent.click(verify);
 await screen.findByText(/其他页面已更新/);
 expect(approveDevice).not.toHaveBeenCalled();
 expect(screen.getByRole('button',{name:'确认连接此电脑'})).toBeTruthy();
});

it('Chrome 入口未勾选时只确认本次登录，不能由链接直接开通预约',async()=>{
 vi.mocked(approveDevice).mockResolvedValue({...data,client:'chrome'});
 render(<MemoryRouter initialEntries={['/downloads?device_challenge='+challenge+'&device_name=我的电脑&client=chrome&scheduled_reviews=1']}><EmployeeClientDownload/></MemoryRouter>);
 expect(screen.queryByText(/Windows 客户端/)).toBeNull();
 expect(approveDevice).not.toHaveBeenCalled();
 fireEvent.click(screen.getByRole('button',{name:'确认连接此电脑'}));
 await screen.findByText('设备连接已确认，请返回扩展核对连接状态。');
 const intent=vi.mocked(approveDevice).mock.calls[0][0];
 expect(intent.client).toBe('chrome');
 expect(intent.scheduled_reviews).toBeUndefined();
});

it('同一挑战不能从员工机改为浏览器登记',async()=>{
 startDeviceApprovalIntent('owner',challenge,'我的电脑');
 render(<DeviceBindingApproval challenge={challenge} deviceName="我的电脑" validQuery client="chrome"/>);
 expect(await screen.findByRole('alert')).toHaveProperty('textContent',expect.stringMatching(/原设备或连接方式/));
 fireEvent.click(screen.getByRole('button',{name:'确认连接此电脑'}));
 expect(approveDevice).not.toHaveBeenCalled();
});
