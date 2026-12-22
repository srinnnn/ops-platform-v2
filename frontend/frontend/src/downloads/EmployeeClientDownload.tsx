import chromeRelease from './chromeRelease.json';
import React,{useEffect,useState} from 'react';
import {DeskPageHeading} from '../layout/DigitalWorkspaceShell';
import {useAuth} from '../auth/AuthProvider.jsx';
import {chromeDevices,type ReviewComputer} from '../api/anfReviewStart';
import {useLocation} from 'react-router-dom';
import DeviceBindingApproval from './DeviceBindingApproval';
import {deviceBindingRequest} from './deviceBindingNavigation';
import {readEmployeeClientRelease,type EmployeeClientRelease} from './employeeClientRelease';

function ChromeRegistrations({employee}:{employee:string}){
  const [devices,setDevices]=useState<ReviewComputer[]>(),[failed,setFailed]=useState(false),[refresh,reload]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    setDevices(undefined);setFailed(false);
    chromeDevices(employee,AbortSignal.any([controller.signal,AbortSignal.timeout(10000)]))
      .then(items=>{if(!controller.signal.aborted)setDevices(items);})
      .catch(()=>{if(!controller.signal.aborted)setFailed(true);});
    return ()=>controller.abort();
  },[employee,refresh]);
  return <section aria-labelledby="chrome-registrations" className="dw-client-download">
    <h2 id="chrome-registrations">我的扩展登记</h2>
    {failed?<p role="alert">暂时无法读取登记，请重新核对。</p>:!devices?<p role="status">正在核对登记…</p>:
      devices.length?<ul>{devices.map(item=><li key={item.binding_id}>
        <strong>{item.device_name}（{item.binding_id.slice(-6)}）</strong>
        <p>{item.scheduled_reviews?'已登记定时复查':'仅本次登录有效'} · 有效期至 {new Date(item.expires_at).toLocaleString('zh-CN')}</p>
        <p>请在创建核价任务时核对店铺和采集浏览器。</p>
      </li>)}</ul>:<p>暂无有效的 Chrome 扩展登记。</p>}
    <button type="button" className="dw-button" disabled={!devices&&!failed} onClick={()=>reload(n=>n+1)}>重新核对登记</button>
    <p>如需停止使用，请在原电脑的扩展中选择“解除登记”。</p>
  </section>;
}

// Only the verified same-origin release manifest can enable an installer link.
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
  const [release,setRelease]=useState<EmployeeClientRelease|null>(null),[loading,setLoading]=useState(true),[error,setError]=useState('');
  useEffect(()=>{const request=new AbortController();void readEmployeeClientRelease(request.signal).then(result=>{if(!request.signal.aborted)setRelease(result);}).catch(()=>{if(!request.signal.aborted)setError('暂时无法读取安装包信息，请刷新后重试。');}).finally(()=>{if(!request.signal.aborted)setLoading(false);});return()=>request.abort();},[]);
  return <>
    <DeskPageHeading title="员工机客户端" eyebrow="EMPLOYEE CLIENT" subtitle="选择本次工作需要的工具，连接上海 SIT。"/>
    {!approval&&<section aria-label="Chrome 插件下载" className="dw-client-download">
      <h2>员工数字工作站</h2>
      <p>上海 SIT · Chrome 插件 {chromeRelease.version}。适用于 AF 和 HCO 活动复查、BAPE 店铺 22 价格核验，无需员工机。</p>
      <a className="dw-button" href={chromeRelease.path} download>下载 Chrome 插件（ZIP）</a>
      <p>解压后，在 Chrome 扩展管理中加载解压目录。只启用一个版本，保留目录。安装后打开新的中台标签页，保留原核价页。</p>
      <p>BAPE 店铺（22）核价需要登记本机并授权智慧商城。在扩展选项点击「登记本机接收复查任务」，在中台确认后，选择「BAPE 智慧商城」，点击「授权并检查商家页」。请保持中台和智慧商城登录。返回原表，核对接单浏览器后再确认导出。</p>
      <p>AF 和 HCO 请刷新中台和 Pioneer 工作台。在 P4 复查工作台创建活动复查任务，执行设备选择浏览器插件。可关闭建单窗口，执行时请保持中台与 Pioneer 工作台登录并打开。</p>
      <p>SHA-256 <code>{chromeRelease.sha256}</code></p>
    </section>}
    {!approval&&employee&&<ChromeRegistrations key={employee} employee={employee}/>}
    <section aria-label="客户端下载" className="dw-client-download">
      <h2>Windows 客户端 0.3.1</h2>
      <p>0.3.1 版正在安全复核，请暂停下载安装。AF 和 HCO 的浏览器核对无需安装客户端。</p>
      {loading?<p role="status">正在读取安装包信息…</p>:error?<p role="alert">{error}</p>:release?<>
        <p>Windows 64 位 · {release.version} · {(release.installer_bytes/1_000_000).toFixed(2)} MB（SIT 测试版，未签名）</p>
        <a className="dw-button" href={release.installer_path} download>下载 Windows 客户端</a>
        <p>安装后点击“启动客户端”，再点击“连接上海 SIT”完成本人确认。</p>
        <p>SHA-256：<code>{release.installer_sha256}</code></p>
      </>:<p role="status">上海 SIT 安装包尚未发布，暂不能下载。</p>}
    </section>
    {approval}
  </>;
}
