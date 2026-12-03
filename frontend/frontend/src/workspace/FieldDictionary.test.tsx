// @vitest-environment jsdom
import React from 'react';
import {cleanup,fireEvent,render,screen} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import FieldDictionary from './FieldDictionary';
import {formatDuration} from './TaskTiming';
import {readBrandAccess} from './brandAccess';
import {coreRequest,type CoreEmployee} from '../api/core';
vi.mock('./brandAccess',async original=>({...await original<typeof import('./brandAccess')>(),readBrandAccess:vi.fn()}));
vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreRequest:vi.fn()}));
afterEach(()=>{cleanup();vi.resetAllMocks();});
it('keeps missing measurements distinct from zero',()=>{
  expect(formatDuration(null)).toBe('暂无耗时数据');expect(formatDuration(0)).toBe('0 秒');
  expect(formatDuration(125060)).toBe('2 分 5 秒');
});
it('reads only authorized brands and filters by physical table',async()=>{
  const app={application_id:'a',module_id:'P1',name:'数据',active:true,actions:['dictionary.read'],revision:1};
  vi.mocked(readBrandAccess).mockImplementation(async(employee,id)=>({apps:[app],membershipEffective:id==='a',permission:{employee_id:employee,brand_id:id,permissions:[{...app,action:'dictionary.read'}],authorization_revision:1}}));
  vi.mocked(coreRequest).mockResolvedValue({brand_id:'a',catalog_version:'v1',catalog_sha256:'sample',mappings:[{mapping_id:'map',field_id:'amount',field_name:'销售额',physical_table:'demo_sales',status:'confirmed'}]});
  const brands=['a','b'].map(id=>({brand_id:id,name:id,status:'ACTIVE',revision:1,access_epoch:1}));
  render(<FieldDictionary brands={brands} user={{employee_id:'demo',is_superadmin:false} as CoreEmployee}/>);
  await screen.findByText(/销售额/);expect(coreRequest).toHaveBeenCalledTimes(1);
  fireEvent.change(screen.getByRole('searchbox'),{target:{value:'demo_sales'}});expect(screen.getByText(/销售额/)).toBeTruthy();
  fireEvent.change(screen.getByRole('searchbox'),{target:{value:'other'}});expect(screen.queryByText(/销售额/)).toBeNull();
});
