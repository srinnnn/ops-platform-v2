import React,{useEffect,useRef,useState} from 'react';
import {ApiError} from '../api/core';
import {useAuth} from '../auth/AuthProvider.jsx';
import {approveDevice,readDeviceApprovalIntent,startDeviceApprovalIntent,validDeviceChallenge,validDeviceName,type DeviceApprovalIntent,type DeviceBinding} from '../api/deviceBindings';

export default function DeviceBindingApproval({challenge,deviceName,validQuery,client}:{challenge:string;deviceName:string;validQuery:boolean;client?:'chrome'}){
  const auth=useAuth(),actor=auth.user?.employee_id;
  const [intent,setIntent]=useState<DeviceApprovalIntent|null>(null),[binding,setBinding]=useState<DeviceBinding|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const [scheduled,setScheduled]=useState(false);
  const request=useRef<AbortController|null>(null),running=useRef(false);
  const chrome=client==='chrome';
  const valid=validQuery&&validDeviceChallenge(challenge)&&validDeviceName(deviceName)&&!!actor;
  useEffect(()=>{request.current?.abort();request.current=null;running.current=false;setBusy(false);setBinding(null);setIntent(null);setScheduled(false);setError('');
    if(valid&&actor)try{const prior=readDeviceApprovalIntent(actor,challenge);if(prior&&(prior.deviceName!==deviceName||prior.client!==client))throw new Error('原设备或连接方式与当前请求不同，请返回原设备核对。');setIntent(prior);}catch(e){setError(e instanceof Error?e.message:'原连接请求无法读取。');}
    return ()=>{request.current?.abort();};
  },[actor,challenge,deviceName,valid,chrome]);
  async function confirm(){
    if(!valid||!actor||running.current)return;running.current=true;setBusy(true);setError('');const controller=new AbortController();request.current=controller;
    try{
      const prior=readDeviceApprovalIntent(actor,challenge);
      if(prior&&(prior.deviceName!==deviceName||prior.client!==client))throw new Error('原设备或连接方式已变化，请返回原设备核对。');
      if(intent?.operationId!==prior?.operationId||intent?.attempted!==prior?.attempted||
          intent?.idempotencyKey!==prior?.idempotencyKey||intent?.scheduled_reviews!==prior?.scheduled_reviews){
        setIntent(prior);setScheduled(false);
        throw new Error('其他页面已更新这次登记，请重新核对。此次没有提交。');
      }
      const consent=chrome&&scheduled;
      if(prior&&!prior.attempted&&Boolean(prior.scheduled_reviews)!==consent)
        throw new Error('请勾选原请求的定时复查选项，变更范围需从扩展重新发起。');
      const next=prior??startDeviceApprovalIntent(actor,challenge,deviceName,consent,client);
      setIntent(next);
      const result=await approveDevice(next,controller.signal);
      if(!controller.signal.aborted)setBinding(result);
    }
    catch(e){if(!controller.signal.aborted){
      const message=e instanceof Error?e.message:'连接结果暂时无法核实，请保留原请求。';
      setError(e instanceof ApiError?'连接结果待核实，请保留原请求并再次核对。':message);
    }}
    finally{if(request.current===controller){running.current=false;setBusy(false);}}
  }
  const expired=binding&&Date.parse(binding.expires_at)<=Date.now();
  return <section className="dw-client-download" aria-labelledby="device-binding-title">
    <h2 id="device-binding-title">{!valid?'核对连接请求':chrome?'连接 Chrome 扩展':'连接这台员工机'}</h2>
    {!valid?<p role="alert">连接请求不完整，请从原设备重新发起。</p>:<>
      <p>设备：{deviceName}</p><p>请确认这是你刚在{chrome?' Chrome 扩展':'原员工机客户端'}中发起的连接。</p>
      {chrome&&!binding&&(!intent||intent.scheduled_reviews)&&<>
        <label><input type="checkbox" checked={intent?.attempted?true:scheduled} disabled={busy||intent?.attempted}
          onChange={event=>setScheduled(event.target.checked)}/>登记这台电脑 30 天，用于本人确认的 BAPE 预约核价</label>
        <p>不勾选时仅本次登录有效。勾选后，在登记有效期内，即使中台登录自然过期，您逐单确认的 BAPE 预约核价仍会继续。智慧商城登录失效时，请在原浏览器重新登录。</p>
        <p>主动退出中台、解除登记或撤销权限后，插件会停止接单。</p>
      </>}
      {error&&<p role="alert">{error}</p>}
      {binding?<p role="status">{binding.revoked||expired?'原连接确认已失效，请从原设备重新发起。':binding.scheduled_reviews?'已确认定时复查登记，请返回扩展核对连接状态。':chrome?'设备连接已确认，请返回扩展核对连接状态。':'设备连接已确认，请返回客户端查看连接状态。'}</p>:<button type="button" className="dw-button" disabled={busy||Boolean(intent?.scheduled_reviews&&!intent.attempted&&!scheduled)} onClick={()=>void confirm()}>{busy?'正在核对…':intent?.attempted?'核对原连接结果':'确认连接此电脑'}</button>}
    </>}
  </section>;
}
