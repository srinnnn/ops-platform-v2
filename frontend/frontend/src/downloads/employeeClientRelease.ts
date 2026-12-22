import {ApiError} from '../api/core';
import releases from './employeeClientReleases.json';
// A local build without an approved source and installer has no download route.
const version='0.3.1';
type ReleasePin = Pick<EmployeeClientRelease,'source_commit'|'installer_sha256'|'installer_bytes'>;
const pins: Record<string, ReleasePin|null> = releases;
export const employeeClientManifestPath=`/assets/employee-client/${version}/manifest.json`;
export type EmployeeClientRelease={version:string;platform:string;mode:string;signed:boolean;source_commit:string;installer_path:string;installer_sha256:string;installer_bytes:number};
export async function readEmployeeClientRelease(signal:AbortSignal):Promise<EmployeeClientRelease|null>{
 let response:Response;
 try{response=await fetch(employeeClientManifestPath,{credentials:'same-origin',cache:'no-store',redirect:'error',signal});}
 catch(error){signal.throwIfAborted();throw new ApiError(0,'NETWORK_UNAVAILABLE');}
 if(response.status===404)return null;
 if(!response.ok)throw new ApiError(response.status,'DEPENDENCY_UNAVAILABLE');
 let value:EmployeeClientRelease;try{value=await response.json();}catch{throw new ApiError(200,'INVALID_RESPONSE');}
 const pin=pins[version];
 if(!pin||!value||value.version!==version||value.platform!=='windows-x64'||value.mode!=='NATIVE_REVIEW_DUAL_RUNTIME_CANDIDATE'||value.signed!==false||
   value.source_commit!==pin.source_commit||value.installer_sha256!==pin.installer_sha256||value.installer_bytes!==pin.installer_bytes||
   !/^[a-f0-9]{40}$/.test(value.source_commit)||!/^[a-f0-9]{64}$/.test(value.installer_sha256)||
   !Number.isSafeInteger(value.installer_bytes)||value.installer_bytes<1||value.installer_bytes>=60_000_000||
   value.installer_path!==`/assets/employee-client/${version}/OpsEmployeeAgentSetup-${version}-${value.installer_sha256.slice(0,12)}.exe`||Object.keys(value).length!==8)throw new ApiError(200,'INVALID_RESPONSE');
 return value;
}
