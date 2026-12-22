import {CockpitRefreshContext} from '../admin/CockpitRefreshContext';
import {useContext,useEffect,useState} from 'react';
import {ApiError,coreRequest} from './core';

import {validCoverage,type ManagementCoverage} from './managementCoverage';

export type ActivityRow={brand_id:string;state:'AVAILABLE'|'PARTIAL'|'UNAVAILABLE'|'NOT_CONNECTED';active_employee_count:number|null;
  source:'CORE_BUSINESS_ACTIVITY'|'AUTHORITATIVE_VIEW';coverage:ManagementCoverage<'business_activity'>};
export const partialActivityLabel='部分覆盖，仅统计已接入业务的活跃员工';
type Page={source:string;date_basis:string;from:string;to:string;application_id:string;items:ActivityRow[]};

export function useEmployeeActivity(ids:string[],scope?:{from:string;to:string},application='') {
  const refreshEpoch = useContext(CockpitRefreshContext);
  const brands=JSON.stringify([...new Set(ids)]);
  const from=scope?.from,to=scope?.to;
  const key=JSON.stringify([from,to,application,brands]);
  const [data,setData]=useState<{key:string;rows?:Map<string,ActivityRow>;error?:string}>();
  useEffect(()=>{
    if(!from||!to||from>to)return;
    const requested:string[]=JSON.parse(brands);
    if(!requested.length)return;
    const controller=new AbortController();
    const rows=new Map<string,ActivityRow>();
    async function readBatch(batch:string[],query:URLSearchParams) {
      if(application)query.set('application_id',application);
      for(const id of batch)if(id)query.append('brand_id',id);
      const page=await coreRequest<Page>('/admin/employee-activity?'+query,{signal:controller.signal,businessActivityMetrics:true});
      if(controller.signal.aborted)return;
      if(page?.source!=='CORE_BUSINESS_ACTIVITY'||page.date_basis!=='business_activity'||page.from!==from||page.to!==to||page.application_id!==application||!Array.isArray(page.items)||page.items.length!==batch.length)
        throw new Error('Invalid activity window');
      for(const row of page.items){
        const authoritative=row?.source==='AUTHORITATIVE_VIEW';
        if(!row||!batch.includes(row.brand_id)||rows.has(row.brand_id)||
          (!authoritative && row.source!=='CORE_BUSINESS_ACTIVITY')||
          !validCoverage(row.coverage,'business_activity',row.brand_id,application,'',authoritative)||
          (row.state==='UNAVAILABLE' && !authoritative) || (row.state==='NOT_CONNECTED' && authoritative) ||
          (row.state==='AVAILABLE' && (!authoritative || row.coverage.state!=='FULL')) ||
          (row.state==='PARTIAL' && (authoritative || row.coverage.state!=='PARTIAL')) ||
          (['UNAVAILABLE','NOT_CONNECTED'].includes(row.state) && row.coverage.state!=='NOT_CONNECTED') ||
          !((row.state==='AVAILABLE'||row.state==='PARTIAL')?Number.isSafeInteger(row.active_employee_count)&&row.active_employee_count!>=0:
            ['NOT_CONNECTED','UNAVAILABLE'].includes(row.state)&&row.active_employee_count===null))
          throw new Error('Invalid activity result');
        rows.set(row.brand_id,row);
      }
    }
    async function load(query:URLSearchParams) {
      if(requested.includes(''))await readBatch([''],new URLSearchParams(query));
      const byBrand=requested.filter(Boolean);
      for(let offset=0;offset<byBrand.length&&!controller.signal.aborted;offset+=40)
        await readBatch(byBrand.slice(offset,offset+40),new URLSearchParams(query));
      if(!controller.signal.aborted)setData({key,rows});
    }
    load(new URLSearchParams({from,to})).catch(error=>{
      if(!controller.signal.aborted)setData({key,error:error instanceof ApiError&&[401,403].includes(error.status)?'无权查看':'暂不可用'});
    });
    return ()=>controller.abort();
  },[from,to,application,key,brands,refreshEpoch]);
  return data?.key===key?data:undefined;
}
