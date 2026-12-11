import {isDispatchModule, type DispatchModule} from './platformTasks';

export const reviewManagementSource = 'CORE_REVIEW_TASK_PROJECTION';
export type DateBasis = 'task_created' | 'business_completed';
type CoveredScope = {brand_id:string; module_id:DispatchModule; application_id:string};
export type ManagementCoverage<B extends DateBasis | 'business_activity' = DateBasis> = {
  state:'FULL'|'PARTIAL'|'NOT_CONNECTED'; date_basis:B;
  covered_scopes:CoveredScope[]; missing_scope:boolean;
};
export type Projection = {source:string; date_basis:DateBasis};
export function validProjection(data:unknown, basis:DateBasis):data is Projection {
  return typeof data==='object' && data!==null && 'source' in data && data.source===reviewManagementSource &&
    'date_basis' in data && data.date_basis===basis;
}
export function validCoverage<B extends DateBasis | 'business_activity'>(value:ManagementCoverage<B>, basis:B, brand='', app='', module='', authoritativeActivity=false) {
  if (!value || value.date_basis!==basis || !Array.isArray(value.covered_scopes) ||
      !['FULL','PARTIAL','NOT_CONNECTED'].includes(value.state) ||
      value.missing_scope!==(value.state!=='FULL') ||
      (value.covered_scopes.length===0)!==(value.state==='NOT_CONNECTED') && !(authoritativeActivity && basis==='business_activity' && value.state==='FULL' && value.covered_scopes.length===0)) return false;
  const seen=new Set<string>();
  return value.covered_scopes.every(s=>{
    if (!s || typeof s.brand_id!=='string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(s.brand_id) ||
        typeof s.application_id!=='string'|| !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(s.application_id) ||
        !isDispatchModule(s.module_id) || (brand && brand!==s.brand_id) ||
        (app && app!==s.application_id) || (module && module!==s.module_id)) return false;
    const key=JSON.stringify([s.brand_id,s.module_id,s.application_id]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
export function countStateMatches(state:string, coverage:ManagementCoverage) {
  return state===(coverage.state==='FULL'?'AVAILABLE':coverage.state);
}
export function coverageLabel(value?:ManagementCoverage) {
  return value?.state==='PARTIAL'?'部分覆盖，仅统计已接入业务':value?.state==='FULL'?'已覆盖所选范围':'未接入';
}

const counts = ['total', 'completed', 'pending', 'failed', 'unknown', 'confirmed_terminal_count'] as const;
export type Outcome = Record<typeof counts[number], number | null> & {coverage:ManagementCoverage; state: 'AVAILABLE' | 'PARTIAL' | 'NOT_CONNECTED'};

export function validCounts(row:Outcome, brand:string, app:string, module='') {
  if (!row || !validCoverage(row.coverage,'task_created',brand,app,module) || !countStateMatches(row.state,row.coverage)) return false;
  if (row.state === 'NOT_CONNECTED') return counts.every(key => row[key] === null);
  if (!counts.every(key => typeof row[key] === 'number' && Number.isSafeInteger(row[key]) && row[key]! >= 0)) return false;
  return row.completed! + row.failed! <= row.confirmed_terminal_count! &&
    row.confirmed_terminal_count! + row.pending! + row.unknown! <= row.total!;
}
