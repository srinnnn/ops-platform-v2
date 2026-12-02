import {expect,it,vi,afterEach} from 'vitest';
import type {CoreEmployee} from '../api/core';
import {bioreBrand} from '../api/p4';
import {readDailyRuns} from '../api/dailyRuns';
import {readBrandAccess} from './brandAccess';
import {readReportQueue} from './reportQueue';

vi.mock('../api/dailyRuns',()=>({readDailyRuns:vi.fn()}));
vi.mock('./brandAccess',async original=>({...await original<typeof import('./brandAccess')>(),readBrandAccess:vi.fn()}));
afterEach(()=>{vi.unstubAllGlobals();vi.clearAllMocks();});
const anf='e4df136a99874a164cf5910e8f8921c9';
const hco='ac21743329a6a4f80f7be4438c19c5ef';
const brands=[bioreBrand,anf,hco].map(id=>({brand_id:id,name:id,status:'ACTIVE',access_epoch:1,revision:1}));
const user={employee_id:'employee',is_superadmin:true} as CoreEmployee;
function grant(){
  vi.mocked(readBrandAccess).mockImplementation(async(employee,id)=>{
    const app={application_id:id===bioreBrand?'p1-biore-daily-report':'p1-anf-hco-daily-report',module_id:'P1',name:'日报',active:true,revision:1,actions:['view']};
    return {membershipEffective:id!==hco,apps:[app],permission:{employee_id:employee,brand_id:id,authorization_revision:1,permissions:[{...app,action:'view'}]}};
  });
}
it('reads only authorized stores, normalizes both providers and preserves task links',async()=>{
  grant();
  vi.mocked(readDailyRuns).mockResolvedValue([{job_id:'a',report_date:'2035-01-01',state:'awaiting_inputs',created_at:''}]);
  const fetcher=vi.fn(async()=>Response.json({items:[{task_id:'b',brand:'ANF',archive_status:'ARCHIVED',state:'COMPLETED',report_date:'2035-01-01'}]}));
  vi.stubGlobal('fetch',fetcher);
  const result=await readReportQueue(brands,user,new AbortController().signal);
  expect(result.errors).toEqual([]);expect(result.supported).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(1);expect(readBrandAccess).toHaveBeenCalledTimes(3);
  expect(result.items).toMatchObject([{id:'a',external:true,state:'AWAITING_APPROVAL',attention:true},{id:'b',external:false,state:'SUCCEEDED',href:'/workspace/p1?brand_id='+anf+'#report-b'}]);
});
it('rejects another store response without disclosing its records',async()=>{
  grant();vi.stubGlobal('fetch',async()=>Response.json({items:[{task_id:'other',brand:'HCO',state:'FAILED',report_date:'2035-01-01'}]}));
  const result=await readReportQueue([brands[1]],user,new AbortController().signal);
  expect(result.items).toEqual([]);expect(result.errors).toHaveLength(1);
});
