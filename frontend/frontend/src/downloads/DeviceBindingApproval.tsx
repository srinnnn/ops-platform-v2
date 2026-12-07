import React,{useEffect,useRef,useState} from 'react';
import {useAuth} from '../auth/AuthProvider.jsx';
import {approveDevice,readDeviceApprovalIntent,startDeviceApprovalIntent,validDeviceChallenge,validDeviceName,type DeviceApprovalIntent,type DeviceBinding} from '../api/deviceBindings';

export default function DeviceBindingApproval({challenge,deviceName,validQuery}:{challenge:string;deviceName:string;validQuery:boolean}){
  const auth=useAuth(),actor=auth.user?.employee_id;
  const [intent,setIntent]=useState<DeviceApprovalIntent|null>(null),[binding,setBinding]=useState<DeviceBinding|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const request=useRef<AbortController|null>(null),running=useRef(false);
  const valid=validQuery&&validDeviceChallenge(challenge)&&validDeviceName(deviceName)&&!!actor;
  useEffect(()=>{request.current?.abort();request.current=null;running.current=false;setBusy(false);setBinding(null);setIntent(null);setError('');
    if(valid&&actor)try{const prior=readDeviceApprovalIntent(actor,challenge);if(prior&&prior.deviceName!==deviceName)throw new Error('原设备名称与当前请求不同，请返回客户端核对。');setIntent(prior);}catch(e){setError(e instanceof Error?e.message:'原连接请求无法读取。');}
    return ()=>{request.current?.abort();};
  },[actor,challenge,deviceName,valid]);
  async function confirm(){
    if(!valid||!actor||running.current)return;running.current=true;setBusy(true);setError('');const controller=new AbortController();request.current=controller;
    try{const prior=readDeviceApprovalIntent(actor,challenge),next=prior??startDeviceApprovalIntent(actor,challenge,deviceName);if(next.deviceName!==deviceName)throw new Error('原设备名称已变化，请返回客户端核对。');setIntent(next);const result=await approveDevice(next,controller.signal);if(!controller.signal.aborted)setBinding(result);}
    catch(e){if(!controller.signal.aborted)setError(e instanceof Error?e.message:'连接结果暂时无法核实，请保留原请求。');}
    finally{if(request.current===controller){running.current=false;setBusy(false);}}
  }
  const expired=binding&&Date.parse(binding.expires_at)<=Date.now();
  return <section className="dw-client-download" aria-labelledby="device-binding-title">
    <h2 id="device-binding-title">连接这台员工机</h2>
    {!valid?<p role="alert">连接请求不完整，请从员工机客户端重新打开。</p>:<>
      <p>设备：{deviceName}</p><p>请确认这是你刚在客户端发起的连接。</p>
      {error&&<p role="alert">{error}</p>}
      {binding?<p role="status">{binding.revoked||expired?'原连接确认已失效，请在客户端重新发起。':'设备连接已确认，请返回客户端查看连接状态。'}</p>:<button type="button" className="dw-button" disabled={busy} onClick={()=>void confirm()}>{busy?'正在核对…':intent?.attempted?'核对原连接结果':'确认连接此电脑'}</button>}
    </>}
  </section>;
}
