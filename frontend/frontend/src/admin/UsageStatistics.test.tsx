import {cleanup,render,screen,waitFor} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {coreRequest} from '../api/core';
import {UsageStatistics} from './AdminPage';
vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreRequest:vi.fn()}));
afterEach(()=>{cleanup();vi.resetAllMocks();});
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
