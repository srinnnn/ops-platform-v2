import {cleanup,render,screen,waitFor} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {coreRequest} from '../api/core';
import {UsageStatistics} from './AdminPage';
vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreRequest:vi.fn()}));
afterEach(()=>{cleanup();vi.resetAllMocks();});
it('平台查询、设备绑定和状态更新按管理事件分组，不推断业务完成或消息送达',async()=>{
 const actions=['p1.combined.create','p1.combined.draft','p1.combined.source','p2.workbench.image.save','p3.sort.review.create','p3.sort.review.update',
   'platform_dictionary.read','field_dictionary.read','employee-device.approve','employee-device.redeem',
   'employee-device.refresh','employee-device.revoke','automation.review_recovery.unlock','automation.review_recovery.cancel',
   'file.download','task-notification.delivery','warehouse.dataset.grant','warehouse.write.accepted','warehouse.write.result','warehouse.write.readback'];
 const items=actions.map(action=>({action,source_application:'ops-core',actor_id:'admin',category:'MANAGEMENT',
   status:action==='warehouse.write.result'?'partial':'success',count:action==='platform_dictionary.read'?2:1}));
 items.push({action:'identity.login.failed',source_application:'ops-core',actor_id:'',category:'AUTHENTICATION',status:'failed',count:2});
 items.push({action:'execute',source_application:'ops-p4-review',actor_id:'admin',category:'BUSINESS',status:'partial',count:1});
 vi.mocked(coreRequest).mockImplementation(async path=>({date:String(path).split('=')[1],items,business_execute_count:0,business_employee_count:0,login_employee_count:0}));
 render(<UsageStatistics/>);
 expect(await screen.findByText(/已记录登录 0 人，成功执行业务 0 人，共 0 次/)).toBeTruthy();
 for(const label of ['登录失败','创建 AF 与 HCO 合并日报','保存合并日报草稿','替换合并日报来源','保存工作台图片','创建排序图片复核批次','更新排序图片复核批次',
   '查看平台数据字典','查看品牌字段字典','批准设备绑定','完成设备绑定','更新设备连接凭据','解除设备登记','解除复查店铺占用','取消未领取的复查任务','请求下载文件','记录提醒投递状态',
   '已记录状态','变更数仓数据集权限','受理数仓写入','写入结果待确认','回查确认数仓已写入'])expect(screen.getByText(label)).toBeTruthy();
 expect(screen.getByRole('row',{name:/执行业务 未完整 1/})).toBeTruthy();
 expect(screen.queryByText('复查结果待确认')).toBeNull();
 expect(screen.getByRole('row',{name:/查看平台数据字典 成功 2/})).toBeTruthy();
});
it.each([null,0,2])('业务使用人数区分未核、零与实数 %s',async n=>{
 vi.mocked(coreRequest).mockImplementation(async path=>({date:String(path).split('=')[1],items:[],business_execute_count:n??0,business_employee_count:n,login_employee_count:1}));
 render(<UsageStatistics/>);
 await screen.findByText(n===null?/业务使用人数未核实/:new RegExp('成功执行业务 '+n+' 人'));
 expect(coreRequest).toHaveBeenCalledTimes(1);
});
it('旧响应不能显示为已核零值',async()=>{
 vi.mocked(coreRequest).mockResolvedValue({items:[]});
 render(<UsageStatistics/>);
 await waitFor(()=>expect(screen.getByRole('alert')).toBeTruthy());
 expect(screen.queryByText(/已记录登录/)).toBeNull();
});
