import {ApiError,coreRequest} from './core';
import {validDeviceName} from './deviceBindings';

export type RegisteredDevice = {
  client?:'chrome'; ready_brand_ids?:string[]; scheduled_reviews?:true;
  pilot_auto?:true; employee_id:string; binding_id:string; resource_generation:number;
  revoked:boolean; redeemed:boolean; resource_id:string; device_name:string; expires_at:string;
};
const identifier=(value:unknown)=>typeof value==='string'&&/^[a-f0-9]{32}$/.test(value);
const invalid=()=>new ApiError(200,'INVALID_RESPONSE');

type DeviceFilter = {client:'chrome';brand_id:string;application_id:string} | 'chrome' | undefined;
export async function listDevices(employee:string,signal:AbortSignal,filter?:DeviceFilter){
  if(!employee)throw invalid();
  const query=filter===undefined?'':filter==='chrome'?'?client=chrome':
    '?'+new URLSearchParams({brand_id:filter.brand_id,application_id:filter.application_id,client:'chrome'}).toString();
  const result=await coreRequest<{items:RegisteredDevice[]}>('/me/device-bindings'+query,{signal});
  if(!Array.isArray(result?.items))throw invalid();
  const seen=new Set<string>();
  for(const item of result.items){
    if(!item||item.revoked!==false||item.redeemed!==true||item.employee_id!==employee||!identifier(item.binding_id)||seen.has(item.binding_id)||
      !identifier(item.resource_id)||!Number.isSafeInteger(item.resource_generation)||item.resource_generation<1||
      item.ready_brand_ids!==undefined&&(!Array.isArray(item.ready_brand_ids)||!item.ready_brand_ids.every(identifier))||
      item.scheduled_reviews!==undefined&&(item.client!=='chrome'||item.scheduled_reviews!==true)||
      typeof item.device_name!=='string'||!validDeviceName(item.device_name)||
      typeof item.expires_at!=='string'||!Number.isFinite(Date.parse(item.expires_at)))throw invalid();
    seen.add(item.binding_id);
  }
  return result.items.filter(item=>Date.parse(item.expires_at)>Date.now());
}

export async function registeredBrowsers(employee:string,signal:AbortSignal){
  const items=await listDevices(employee,signal,'chrome');
  return items.filter(item=>item.client==='chrome');
}
