import React,{useEffect,useState} from 'react';
import {DeskPageHeading} from '../layout/DigitalWorkspaceShell';
import {useLocation} from 'react-router-dom';
import DeviceBindingApproval from './DeviceBindingApproval';
import {deviceBindingRequest} from './deviceBindingNavigation';
import {readEmployeeClientRelease,type EmployeeClientRelease} from './employeeClientRelease';

// Only the verified same-origin release manifest can enable an installer link.
export default function EmployeeClientDownload() {
  return <Downloads/>;
}

function Downloads() {
  const [release,setRelease]=useState<EmployeeClientRelease|null>(null),[loading,setLoading]=useState(true),[error,setError]=useState('');
  useEffect(()=>{const request=new AbortController();void readEmployeeClientRelease(request.signal).then(result=>{if(!request.signal.aborted)setRelease(result);}).catch(()=>{if(!request.signal.aborted)setError('暂时无法读取安装包信息，请刷新后重试。');}).finally(()=>{if(!request.signal.aborted)setLoading(false);});return()=>request.abort();},[]);
  const location=useLocation(),query=new URLSearchParams(location.search),hasBinding=query.has('device_challenge');
  const validQuery=!!deviceBindingRequest(location.pathname,location.search,location.hash);
  return <>
    <DeskPageHeading title="员工机客户端" eyebrow="EMPLOYEE CLIENT" subtitle="选择本次工作需要的工具，连接上海 SIT。"/>
    {!hasBinding&&<section aria-label="员工数字工作站插件下载" className="dw-client-download">
      <h2>员工数字工作站</h2>
      <p>上海 SIT · Chrome 插件 0.3.0。可生成 ToryBurch 渠道周报，支持 AF 和 HCO 活动复查。</p>
      <a className="dw-button" href="/assets/anf-review/Employee-Workspace-SIT-0.3.0-7c9b924479dd.zip" download>下载 Chrome 插件（ZIP）</a>
      <p>解压后，在 Chrome 扩展管理中加载解压目录。只启用一个版本，保留目录并刷新中台和对应的业务页面。</p>
      <p>渠道周报请先登录腾讯有数，打开「ToryBurch线上精品店」的「渠道分析」，再到数据工作台选择一周生成 UV 和 PAID。</p>
      <p>在 P4 复查工作台选择品牌，上传原表并确认活动编号。接单后可关闭建单窗口，请保持中台和先锋工作台打开。</p>
      <p>SHA-256 <code>7c9b924479dd2c9f13eb7fdc79888cf3829240208a99ced9752abe2a3304b138</code></p>
    </section>}
    <section aria-label="客户端下载" className="dw-client-download">
      <h2>Windows 客户端</h2>
      <p>0.3.1 版正在安全复核，请暂停下载安装。AF 和 HCO 的浏览器核对无需安装客户端。</p>
      {loading?<p role="status">正在读取安装包信息…</p>:error?<p role="alert">{error}</p>:release?<>
        <p>Windows 64 位 · {release.version}（SIT 测试版，未签名）</p>
        <a className="dw-button" href={release.installer_path} download>下载 Windows 客户端</a>
        <p>安装后点击“启动客户端”，再点击“连接上海 SIT”完成本人确认。</p>
        <p>SHA-256：<code>{release.installer_sha256}</code></p>
      </>:<p role="status">上海 SIT 安装包尚未发布，暂不能下载。</p>}
    </section>
    {hasBinding&&<DeviceBindingApproval key={query.toString()} challenge={query.get('device_challenge')??''} deviceName={query.get('device_name')??''} validQuery={validQuery}/>}
  </>;
}
