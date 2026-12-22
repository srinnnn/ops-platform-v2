import {CockpitRefreshContext} from '../admin/CockpitRefreshContext';
import {useContext, useEffect, useState} from 'react';
import {ApiError, coreRequest} from './core';
import {isDispatchModule, type DispatchModule} from './platformTasks';

import {validProjection,validCounts,type Outcome,type Projection} from './managementCoverage';

export type OutcomeScope = {brand: string; application?:string; from: string; to: string};
type DomainMetric = {metric_id:string;label:string;unit:'COUNT'|'PERCENT'|'MS';value:number|null};
type Domain = Outcome & {module_id: DispatchModule;
  event_coverage?:'COMPLETE'|'PARTIAL'|'NOT_CONNECTED'|'UNKNOWN';
  metrics_state?:'AVAILABLE'|'NOT_CONNECTED'|'UNAVAILABLE';metrics?:DomainMetric[]};
type Snapshot = Projection & {from: string; to: string; brand_id: string; application_id?:string; domains: Domain[]; totals: Outcome};

export function completionRate(row?: {state:string;completed:number|null;confirmed_terminal_count:number|null}) {
  if (!row || (row.state !== 'AVAILABLE' && row.state !== 'PARTIAL') || row.completed === null || !row.confirmed_terminal_count) return '—';
  return new Intl.NumberFormat('zh-CN', {style:'percent', maximumFractionDigits:2}).format(row.completed / row.confirmed_terminal_count);
}

export function useBusinessOutcomes(scope?: OutcomeScope) {
  const refreshEpoch = useContext(CockpitRefreshContext);
  const query = new URLSearchParams();
  if (scope && scope.from && scope.to && scope.from <= scope.to) {
    query.set('date_basis','task_created');
    query.set('from', scope.from);
    query.set('to', scope.to);
    if (scope.application) query.set('application_id',scope.application);
    if (scope.brand) query.set('brand_id', scope.brand);
  }
  const key = query.toString();
  const [result, setResult] = useState<{key: string; data?: Snapshot; error?: string}>();
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    setResult(undefined);
    const params = new URLSearchParams(key);
    coreRequest<Snapshot>('/admin/business-outcomes?' + key, {signal: controller.signal}).then(data => {
      if (!validProjection(data,'task_created') || data.from !== params.get('from') || data.to !== params.get('to') || data.brand_id !== (params.get('brand_id') || '') ||
          (data.application_id??'')!==(params.get('application_id')??'') || !validCounts(data.totals,data.brand_id,data.application_id??'') || !Array.isArray(data.domains) || data.domains.length !== 4 ||
          !data.domains.every(row => row && isDispatchModule(row.module_id) && validCounts(row,data.brand_id,data.application_id??'',row.module_id)) ||
          new Set(data.domains.map(row => row.module_id)).size !== 4) throw new Error('Invalid business outcome summary');
      if (!controller.signal.aborted) setResult({key, data});
    }).catch(error => {
      if (!controller.signal.aborted) setResult({key, error: error instanceof ApiError && [401, 403].includes(error.status) ? '无权查看' : '暂不可用'});
    });
    return () => controller.abort();
  }, [key,refreshEpoch]);
  return result?.key === key ? result : undefined;
}
