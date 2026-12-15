import {cleanup,fireEvent,render,screen} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {coreRequest} from '../api/core';
import {confirmOperation} from '../api/operations';
import {OperationGuard} from './OperationGuard';
import EmployeeFeishuIdentity from './EmployeeFeishuIdentity';

vi.mock('../auth/AuthProvider.jsx',()=>({useAuth:()=>({user:{employee_id:'admin',is_superadmin:true}})}));
vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreRequest:vi.fn()}));
const request=vi.mocked(coreRequest);
const path='/employees/target/feishu-identity';
const identity={employee_id:'target',employee_number:'0708',binding_id:'a2db6a8b-052b-44e6-aee0-cb8567d3c9d1',status:'BOUND',revision:2};
const open=()=>render(<MemoryRouter><OperationGuard><EmployeeFeishuIdentity employee="target" active/></OperationGuard></MemoryRouter>);
beforeEach(()=>{sessionStorage.clear();vi.stubEnv('VITE_CORE_OPERATION_RECEIPTS','false');});
afterEach(()=>{cleanup();vi.resetAllMocks();vi.unstubAllEnvs();});

it('只撤销已确认的当前关联，并读回同一员工的撤销结果',async()=>{
  const revoked={...identity,status:'REVOKED',binding_id:'',revision:3};
  request.mockResolvedValueOnce(identity).mockResolvedValue(revoked);
  open();
  fireEvent.click(await screen.findByText('撤销飞书关联'));
  expect(request).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText('确认撤销关联'));
  await screen.findByText(/已撤销关联/);
  expect(request).toHaveBeenNthCalledWith(2,path+'/revoke',expect.objectContaining({method:'POST',idempotencyKey:expect.any(String),
    body:{expected_revision:2,binding_id:identity.binding_id}}));
  expect(request.mock.calls[2][0]).toBe(path);
  expect(sessionStorage.length).toBe(0);
});

it('提示通讯录权限不足，核对工号后冲突不提供手动指定身份',async()=>{
  request.mockResolvedValueOnce({...identity,status:'NO_PERMISSION',binding_id:''})
    .mockResolvedValue({...identity,revision:3,status:'CONFLICT',binding_id:''});
  open();
  await screen.findByText(/缺少通讯录读取权限/);
  fireEvent.click(screen.getByText('按工号匹配飞书'));
  await screen.findByText(/有冲突/);
  expect(request).toHaveBeenNthCalledWith(2,path+'/recheck',expect.objectContaining({body:{expected_revision:2}}));
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByText('撤销飞书关联')).toBeNull();
});

it('其他员工的回读不可展示或用于撤销',async()=>{
  request.mockResolvedValue({...identity,employee_id:'another'});
  open();
  await screen.findByRole('alert');
  expect(screen.queryByText(identity.employee_number)).toBeNull();
  expect(screen.queryByText('撤销飞书关联')).toBeNull();
});

it('管理回执按目标员工读取飞书关联，拒绝旧版本',async()=>{
  const operation='98370e96-c5c2-48cc-9cec-aa510a8b6c20',time='2026-12-15T10:10:00Z';
  request.mockResolvedValueOnce({operation_id:operation,operation_type:'employee.feishu.recheck',state:'COMMITTED',
    result_ref:{id:'a'.repeat(64),employee_id:'target',revision:3,type:'feishu-identity'},
    acknowledgement_state:'UNACKNOWLEDGED',available_acknowledgement_mode:'OBJECT_VERIFIED',acknowledged_by:null,
    acknowledgement_mode:null,acknowledged_at:null,acknowledgement_reason:null,created_at:time,updated_at:time,
  }).mockResolvedValueOnce(identity);
  await expect(confirmOperation('admin',operation,'OBJECT_VERIFIED',new AbortController().signal)).rejects.toThrow('不匹配');
  expect(request.mock.calls.map(([p])=>p)).toEqual(['/operations/'+operation,path]);
});
