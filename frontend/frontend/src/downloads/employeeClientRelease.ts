import {ApiError} from '../api/core';
export const employeeClientManifestPath='/assets/employee-client/0.3.0/manifest.json';
export type EmployeeClientRelease={version:string;platform:string;mode:string;signed:boolean;source_commit:string;installer_path:string;installer_sha256:string;installer_bytes:number};
export async function readEmployeeClientRelease(signal:AbortSignal):Promise<EmployeeClientRelease|null>{
 let response:Response;
 try{response=await fetch(employeeClientManifestPath,{credentials:'same-origin',cache:'no-store',redirect:'error',signal});}
 catch(error){signal.throwIfAborted();throw new ApiError(0,'NETWORK_UNAVAILABLE');}
 if(response.status===404)return null;
 if(!response.ok)throw new ApiError(response.status,'DEPENDENCY_UNAVAILABLE');
 let value:EmployeeClientRelease;try{value=await response.json();}catch{throw new ApiError(200,'INVALID_RESPONSE');}
 if(!value||value.version!=='0.3.0'||value.platform!=='windows-x64'||value.mode!=='NATIVE_REVIEW_DUAL_RUNTIME_CANDIDATE'||value.signed!==false||
   !/^[a-f0-9]{40}$/.test(value.source_commit)||!/^[a-f0-9]{64}$/.test(value.installer_sha256)||
   !Number.isSafeInteger(value.installer_bytes)||value.installer_bytes<1||value.installer_bytes>=60_000_000||
   value.installer_path!==`/assets/employee-client/0.3.0/OpsEmployeeAgentSetup-0.3.0-${value.installer_sha256.slice(0,12)}.exe`||Object.keys(value).length!==8)throw new ApiError(200,'INVALID_RESPONSE');
 return value;
}
