import {cleanup,renderHook,waitFor} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {coreRequest} from './core';
import {useEmployeeActivity} from './employeeActivity';

vi.mock('./core',async original=>({...await original<typeof import('./core')>(),coreRequest:vi.fn()}));
afterEach(()=>{cleanup();vi.resetAllMocks();});

const scope={from:'2026-12-08',to:'2026-12-09'};
const source='CORE_BUSINESS_ACTIVITY';
const date_basis='business_activity';
const row={source,state:'PARTIAL',brand_id:'sample-one',active_employee_count:0,
  coverage:{state:'PARTIAL',missing_scope:true,date_basis,covered_scopes:[{brand_id:'sample-one',application_id:'review',module_id:'P4'}]}};

it.each([
  [row,'valid'],
  [{...row,coverage:{...row.coverage,covered_scopes:[{brand_id:'sample-two',application_id:'review',module_id:'P4'}]}},'invalid'],
  [{...row,source:'AUTHORITATIVE_VIEW',state:'AVAILABLE',coverage:{...row.coverage,state:'FULL',missing_scope:false,covered_scopes:[]}},'valid'],
  [{...row,source,state:'AVAILABLE',coverage:{...row.coverage,state:'FULL',missing_scope:false,covered_scopes:[]}},'invalid'],
  [{...row,active_employee_count:null},'invalid'],
])('checks activity coverage and true zero %j',async (item,expected)=>{
  vi.mocked(coreRequest).mockResolvedValue({...scope,source,date_basis,application_id:'review',items:[item]});
  const {result}=renderHook(()=>useEmployeeActivity(['sample-one'],scope,'review'));
  await waitFor(()=>expect(result.current).toBeTruthy());
  if(expected==='valid') expect(result.current?.rows?.get('sample-one')?.active_employee_count).toBe(0);
  else expect(result.current?.error).toBeTruthy();
});
