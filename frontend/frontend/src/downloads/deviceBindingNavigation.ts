import {validDeviceChallenge,validDeviceName} from '../api/deviceBindings';
const pendingKey='ops-device-login-request';
type PublicRequest={challenge:string;deviceName:string};
export function deviceBindingRequest(pathname:string,search:string,hash=''):PublicRequest|null{
  if(pathname!=='/downloads'||hash)return null;
  const query=new URLSearchParams(search),challenge=query.get('device_challenge')??'',deviceName=query.get('device_name')??'';
  if(query.getAll('device_challenge').length!==1||query.getAll('device_name').length!==1||[...query.keys()].some(k=>!['device_challenge','device_name'].includes(k))||!validDeviceChallenge(challenge)||!validDeviceName(deviceName))return null;
  return {challenge,deviceName};
}
function route(value:PublicRequest){return '/downloads?'+new URLSearchParams({device_challenge:value.challenge,device_name:value.deviceName});}
export function rememberDeviceBindingLogin(pathname:string,search:string,hash=''){
  const value=deviceBindingRequest(pathname,search,hash);
  if(value){const encoded=JSON.stringify(value);sessionStorage.setItem(pendingKey,encoded);if(sessionStorage.getItem(pendingKey)!==encoded)throw new Error('原连接请求无法安全保留。');}
  else sessionStorage.removeItem(pendingKey);
}
export function pendingDeviceBindingLogin(){
  try{
    const raw=sessionStorage.getItem(pendingKey);if(!raw)return null;
    const value=JSON.parse(raw) as PublicRequest;
    if(!value||Object.keys(value).length!==2||typeof value.challenge!=='string'||typeof value.deviceName!=='string'||!validDeviceChallenge(value.challenge)||!validDeviceName(value.deviceName))return null;
    return route(value);
  }catch{return null;}
}
export function clearResumedDeviceBinding(pathname:string,search:string,hash=''){
  const current=deviceBindingRequest(pathname,search,hash);
  if(current&&pendingDeviceBindingLogin()===route(current))sessionStorage.removeItem(pendingKey);
}
