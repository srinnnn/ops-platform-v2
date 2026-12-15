import React,{useEffect,useState} from 'react';
import {DeskPageHeading} from '../layout/DigitalWorkspaceShell';
import {useLocation} from 'react-router-dom';
import DeviceBindingApproval from './DeviceBindingApproval';
import {deviceBindingRequest} from './deviceBindingNavigation';
import {readEmployeeClientRelease,type EmployeeClientRelease} from './employeeClientRelease';

// Only the verified same-origin release manifest can enable an installer link.
export default function EmployeeClientDownload() {
  const [release,setRelease]=useState<EmployeeClientRelease|null>(null),[loading,setLoading]=useState(true),[error,setError]=useState('');
  useEffect(()=>{const request=new AbortController();void readEmployeeClientRelease(request.signal).then(result=>{if(!request.signal.aborted)setRelease(result);}).catch(()=>{if(!request.signal.aborted)setError('暂时无法读取安装包信息，请刷新后重试。');}).finally(()=>{if(!request.signal.aborted)setLoading(false);});return()=>request.abort();},[]);
  const location=useLocation(),query=new URLSearchParams(location.search),hasBinding=query.has('device_challenge');
  const validQuery=!!deviceBindingRequest(location.pathname,location.search,location.hash);
  return <>
    <DeskPageHeading title="员工机客户端" eyebrow="EMPLOYEE CLIENT" subtitle="安装客户端并连接上海 SIT，查看这台电脑的连接状态。"/>
    <section aria-label="客户端下载" className="dw-client-download">
      <h2>Windows 客户端 0.3.1</h2>
      {loading?<p role="status">正在读取安装包信息…</p>:error?<p role="alert">{error}</p>:release?<>
        <p>Windows 64 位 · {release.version} · {(release.installer_bytes/1_000_000).toFixed(2)} MB（SIT 测试版，未签名）</p>
        <a className="dw-button" href={release.installer_path} download>下载 Windows 客户端</a>
        <p>安装后点击“启动客户端”，再点击“连接上海 SIT”完成本人确认。</p>
        <p>SHA-256：<code>{release.installer_sha256}</code></p>
      </>:<p role="status">上海 SIT 安装包尚未发布，暂不能下载。</p>}
    </section>
    {hasBinding&&<DeviceBindingApproval key={query.toString()} challenge={query.get('device_challenge')??''} deviceName={query.get('device_name')??''} validQuery={validQuery}/>}
  </>;
}
