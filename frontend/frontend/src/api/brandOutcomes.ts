import {useEffect,useState} from 'react';
import {ApiError,coreRequest} from './core';

const fields=['total','completed','failed','unknown','confirmed_terminal_count'] as const;
type BrandOutcome=Record<typeof fields[number],number|null> & {brand_id:string;state:'AVAILABLE'|'UNAVAILABLE'|'NOT_CONNECTED'};
type Page={from:string;to:string;application_id?:string;items:BrandOutcome[]};

function matches(row:BrandOutcome) {
  if(!row)return false;
  if(row.state==='UNAVAILABLE'||row.state==='NOT_CONNECTED')return fields.every(k=>row[k]===null);
  return row.state==='AVAILABLE' && fields.every(k=>Number.isSafeInteger(row[k]) && row[k]!>=0) &&
    row.completed!+row.failed!<=row.confirmed_terminal_count! && row.confirmed_terminal_count!+row.unknown!<=row.total!;
}

export function useBrandOutcomes(ids:string[],scope?:{from:string;to:string},application=''){
  const key=JSON.stringify([scope?.from,scope?.to,ids,application]);
  const [result,setResult]=useState<{key:string;rows?:Map<string,BrandOutcome>;error?:string}>();
  useEffect(()=>{
    const [from,to,requested,app]=JSON.parse(key) as [string|null,string|null,string[],string];
    if(!from||!to||from>to||!requested.length)return;
    const controller=new AbortController();
    async function read(){
      const rows=new Map<string,BrandOutcome>();
      // Brand IDs may be up to 128 characters. Bound the encoded GET as well as the server batch size.
      for(let offset=0;offset<requested.length;offset+=40){
        const batch=requested.slice(offset,offset+40);
        const query=new URLSearchParams({from:from!,to:to!});
        if(app)query.set('application_id',app);
        for(const id of batch)query.append('brand_id',id);
        const page=await coreRequest<Page>('/admin/brand-business-outcomes?'+query,{signal:controller.signal});
        if(controller.signal.aborted)return;
        if(page?.from!==from||page.to!==to||(page.application_id??'')!==app||!Array.isArray(page.items)||page.items.length!==batch.length)
          throw new Error('Invalid brand outcome window');
        for(const row of page.items){
          if(!matches(row)||!batch.includes(row.brand_id)||rows.has(row.brand_id))throw new Error('Invalid brand outcome scope');
          rows.set(row.brand_id,row);
        }
      }
      if(!controller.signal.aborted)setResult({key,rows});
    }
    read().catch(error=>{if(!controller.signal.aborted)setResult({key,error:error instanceof ApiError && [401,403].includes(error.status)?
      '当前账号无权读取品牌任务数据。':'品牌任务数据暂时无法读取。'});});
    return ()=>controller.abort();
  },[key]);
  return result?.key===key?result:undefined;
}
