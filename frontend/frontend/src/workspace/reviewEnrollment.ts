import { useCallback, useEffect, useState } from 'react';
import { ApiError } from '../api/core';
import { csrfValue } from '../api/http.js';

export type Shop = {shop_id:string; label:string; tool:'columbia'|'rapido'; brand_id:string; application_id:string};
const registeredReviews = [
  ['b3fcfcc319ba669fae2a92780cc62601','p4-bape-price-verification','bape'],
  ['842552234f8c9496f6c55ba2359ae221','p4-rapido-review','rapido'],
  ['44fb5b8cf9f4700a8ca57bd06605377e','p4-columbia-review','columbia'],
] as const;
export function registeredReviewTool(brand:unknown,application:unknown) {
  if(application==='p4-nespresso-price-review'&&typeof brand==='string'&&/^[0-9a-f]{32}$/.test(brand)&&!registeredReviews.some(([id])=>id===brand)) return 'nespresso' as const;
  if(application==='p4-aape-price-verification'&&typeof brand==='string'&&/^[0-9a-f]{32}$/.test(brand)&&!registeredReviews.some(([id])=>id===brand)) return 'aape' as const;
  return registeredReviews.find(row=>row[0]===brand&&row[1]===application)?.[2] ?? null;
}
export async function reviewRequest(path:string,signal:AbortSignal,body?:unknown,key?:string,method:'GET'|'POST'=body===undefined?'GET':'POST') {
  const headers = new Headers({Accept:'application/json'});
  if(method==='POST'){
    const csrf=csrfValue();
    if(!csrf)throw new ApiError(403,'CSRF_FAILED');
    headers.set('X-CSRF-Token',csrf);
    if(body!==undefined)headers.set('Content-Type','application/json');
    if(key)headers.set('Idempotency-Key',key);
  }
  const response=await fetch('/api/p4/v1/'+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body),signal,credentials:'same-origin',cache:'no-store',redirect:'error'});
  if(response.status===401){if(!signal.aborted)window.dispatchEvent(new CustomEvent('portal-auth-expired'));throw new ApiError(401,'UNAUTHENTICATED');}
  if(response.status===403)throw new ApiError(403,'PERMISSION_DENIED');
  if(response.status===404)throw new ApiError(404,'RESOURCE_NOT_FOUND');
  if(!response.ok)throw Error(response.status===413?'资料超过服务端大小限制。':response.status===422?'资料未通过校验，请检查文件和字段。':response.status===409?'资料或任务状态已变化，请读取原任务再继续。':'服务未确认操作，请核对最近任务。');
  return response.json();
}
export function useReviewShops(brand:string,scope:string,apps:string){
  const [attempt,setAttempt]=useState(0);
  const reload=useCallback(()=>setAttempt(value=>value+1),[]);
  const key=JSON.stringify([brand,scope,apps,attempt]);
  const enabled=(JSON.parse(apps) as string[]).some(application=>['rapido','columbia'].includes(registeredReviewTool(brand,application)??''));
  const [bindings,setBindings]=useState<{key:string;status:'ready'|'empty'|'forbidden'|'error';shops:Shop[];error?:unknown}|null>(null);
  useEffect(()=>{
    const controller=new AbortController();
    const ids:string[]=JSON.parse(apps);
    if(!enabled)return;
    setBindings(null);
    Promise.all(ids.map(async application=>{
      const tool=registeredReviewTool(brand,application);
      if(tool!=='rapido'&&tool!=='columbia')return [];
        const result=await reviewRequest('pilot-shops?'+new URLSearchParams({brand_id:brand,application_id:application}),controller.signal);
        const rows=result?.items;
        if(Array.isArray(rows)&&rows.every(s=>s &&
          (s.brand_id===undefined||s.brand_id===brand)&&(s.application_id===undefined||s.application_id===application)&&
          (s.tool===undefined||s.tool===tool)&&typeof s.shop_id==='string'&&s.shop_id.trim()&&typeof s.label==='string'))
          return rows.map(s=>({...s,brand_id:brand,application_id:application,tool})) as Shop[];
      throw Error('店铺响应与当前范围不符。');
    })).then(rows=>{if(!controller.signal.aborted){const shops=rows.flat();setBindings({key,status:shops.length?'ready':'empty',shops});}})
      .catch(error=>{if(!controller.signal.aborted)setBindings({key,status:error instanceof ApiError&&[401,403,404].includes(error.status)?'forbidden':'error',shops:[],error});});
    return ()=>controller.abort();
  },[brand,scope,apps,attempt,key,enabled]);
  const current=enabled&&bindings?.key===key?bindings:null;
  return {status:current?.status??(enabled?'loading':'idle'),shops:current?.shops??[],error:current?.error,reload};
}
export async function encodedFile(file:File) {
  if(!file.size || file.size>10*1024*1024)throw Error('请选择 10 MiB 以内的原表。');
  const reader=new FileReader();
  return new Promise<string>((resolve,reject)=>{
    reader.onerror=()=>reject(Error('原表读取失败。'));
    reader.onload=()=>resolve(String(reader.result).split(',')[1]);
    reader.readAsDataURL(file);
  });
}
export function saveReviewFile(data:Blob,name:string) {
  const url=URL.createObjectURL(data);
  const link=document.createElement('a');link.href=url;link.download=name;link.click();
  setTimeout(()=>URL.revokeObjectURL(url),30000);
}
