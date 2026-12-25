import chromeRelease from './chromeRelease.json';
import React,{useEffect,useState} from 'react';
import {DeskPageHeading} from '../layout/DigitalWorkspaceShell';
import {useAuth} from '../auth/AuthProvider.jsx';
import {registeredBrowsers,type RegisteredDevice} from '../api/registeredDevices';
import {useLocation} from 'react-router-dom';
import DeviceBindingApproval from './DeviceBindingApproval';
import {deviceBindingRequest} from './deviceBindingNavigation';

function ChromeRegistrations({employee}:{employee:string}){
  const [devices,setDevices]=useState<RegisteredDevice[]>(),[failed,setFailed]=useState(false),[refresh,reload]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    setDevices(undefined);setFailed(false);
    registeredBrowsers(employee,AbortSignal.any([controller.signal,AbortSignal.timeout(10000)]))
      .then(items=>{if(!controller.signal.aborted)setDevices(items);})
      .catch(()=>{if(!controller.signal.aborted)setFailed(true);});
    return ()=>controller.abort();
  },[employee,refresh]);
  return <section aria-labelledby="chrome-registrations" className="dw-client-download">
    <h2 id="chrome-registrations">我的扩展登记</h2>
    {failed?<p role="alert">暂时无法读取登记，请重新核对。</p>:!devices?<p role="status">正在核对登记…</p>:
      devices.length?<ul>{devices.map(item=><li key={item.binding_id}>
        <strong>{item.device_name}（{item.binding_id.slice(-6)}）</strong>
        <p>{item.scheduled_reviews?'已登记长期连接':'仅本次登录有效'} · 有效期至 {new Date(item.expires_at).toLocaleString('zh-CN')}</p>
      </li>)}</ul>:<p>暂无有效的 Chrome 扩展登记。</p>}
    <button type="button" className="dw-button" disabled={!devices&&!failed} onClick={()=>reload(n=>n+1)}>重新核对登记</button>
    <p>如需停止使用，请在原电脑的扩展中选择“解除登记”。</p>
  </section>;
}

export default function EmployeeClientDownload() {
  const {user}=useAuth();
  const location=useLocation(),query=new URLSearchParams(location.search);
  const hasBinding=['device_challenge','device_name','client','scheduled_reviews'].some(key=>query.has(key));
  const binding=deviceBindingRequest(location.pathname,location.search,location.hash);
  const approval=hasBinding&&<DeviceBindingApproval key={query.toString()} challenge={binding?.challenge??''}
    deviceName={binding?.deviceName??''} client={binding?.client} validQuery={!!binding}/>;
  if(hasBinding&&(query.has('client')||query.has('scheduled_reviews')))return <>
    <DeskPageHeading title="Chrome 插件" eyebrow="CHROME" subtitle="核对本人发起的浏览器连接。"/>
    {approval}
  </>;
  return <Downloads employee={user?.employee_id} approval={approval}/>;
}

function Downloads({employee,approval}:{employee?:string;approval:React.ReactNode}) {
  return <>
    <DeskPageHeading title="Chrome 插件" eyebrow="CHROME" subtitle="连接上海测试环境，管理本人的浏览器登记。"/>
    {!approval&&<section aria-label="Chrome 插件下载" className="dw-client-download">
      <h2>员工数字工作站</h2>
      <p>Chrome 插件 {chromeRelease.version} · 适用于 Chrome 120 及以上版本。</p>
      <a className="dw-button" href={chromeRelease.path} download>下载 Chrome 插件（ZIP）</a>
      <p>在电脑上解压文件，打开 Chrome 的扩展管理，启用开发者模式，选择“加载已解压的扩展程序”，选中解压目录。请保留该目录，只启用一个版本。</p>
      <p>在扩展选项中点击“登记本机”。在自动打开的中台确认页核对设备名称，点击“确认连接此电脑”。返回扩展选项，看到“设备已连接”即完成。</p>
      <p>“重新核对登记”只刷新下方列表。此版本只管理浏览器连接和核对版本，不接收业务任务。</p>
      <p>SHA-256 <code>{chromeRelease.sha256}</code></p>
    </section>}
    {!approval&&employee&&<ChromeRegistrations key={employee} employee={employee}/>}
    {approval}
  </>;
}
