import React from 'react';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import DeviceBindingApproval from './DeviceBindingApproval';
import EmployeeClientDownload from './EmployeeClientDownload';
import {approveDevice} from '../api/deviceBindings';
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
 expect(await screen.findByText('上海 SIT 安装包尚未发布，暂不能下载。')).toBeTruthy();
 expect(screen.queryByRole('button',{name:'确认连接此电脑'})).toBeNull();expect(screen.queryAllByRole('link',{name:/下载/}).map(link=>link.textContent)).toEqual(['下载 Chrome 插件（ZIP）']);expect(approveDevice).not.toHaveBeenCalled();
});
it('下载页只有严格唯一挑战参数才允许确认，重复或额外参数拒绝',()=>{
 render(<MemoryRouter initialEntries={['/downloads?device_challenge='+challenge+'&device_name=电脑&device_challenge='+challenge]}><EmployeeClientDownload/></MemoryRouter>);
 expect(screen.getByRole('alert')).toBeTruthy();expect(screen.queryByRole('button',{name:'确认连接此电脑'})).toBeNull();
});
