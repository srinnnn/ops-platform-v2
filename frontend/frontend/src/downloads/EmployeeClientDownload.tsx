import React,{useEffect,useState} from 'react';
import {DeskPageHeading} from '../layout/DigitalWorkspaceShell';
import {useLocation} from 'react-router-dom';
import AnfTaskRunner from '../workspace/AnfTaskRunner';
import DeviceBindingApproval from './DeviceBindingApproval';
import {deviceBindingRequest} from './deviceBindingNavigation';
import {readEmployeeClientRelease,type EmployeeClientRelease} from './employeeClientRelease';

// Only the verified same-origin release manifest can enable an installer link.
export default function EmployeeClientDownload() {
  const location = useLocation();
  if (!location.search && location.hash === '#anf-job') return <AnfTaskRunner/>;
  return <Downloads/>;
}

function Downloads() {
  const [release,setRelease]=useState<EmployeeClientRelease|null>(null),[loading,setLoading]=useState(true),[error,setError]=useState('');
  useEffect(()=>{const request=new AbortController();void readEmployeeClientRelease(request.signal).then(result=>{if(!request.signal.aborted)setRelease(result);}).catch(()=>{if(!request.signal.aborted)setError('暂时无法读取安装包信息，请刷新后重试。');}).finally(()=>{if(!request.signal.aborted)setLoading(false);});return()=>request.abort();},[]);
  const location=useLocation(),query=new URLSearchParams(location.search),hasBinding=query.has('device_challenge');
  const validQuery=!!deviceBindingRequest(location.pathname,location.search,location.hash);
  return <>
    <DeskPageHeading title="员工机客户端" eyebrow="EMPLOYEE CLIENT" subtitle="选择本次工作需要的工具，连接上海 SIT。"/>
    {!hasBinding&&<section aria-label="AF 和 HCO 插件下载" className="dw-client-download">
      <h2>员工数字工作站 · 活动商品核对</h2>
      <p>上海 SIT 私人电脑试用版 0.1.1。适用于 AF 和 HCO，无需安装 Windows 客户端。</p>
      <a className="dw-button" href="/assets/anf-review/AF-HCO-SIT-0.1.1-4ab6fd47f066.zip" download>下载 Chrome 插件（ZIP）</a>
      <p>解压后，在允许安装本地扩展的 Chrome 中加载含 manifest.json 的文件夹。请保留文件夹，并刷新中台和先锋页面。</p>
      <p>在复查工作台选择品牌，读取原表并核对范围，点击“创建商品核对任务”。接单后请保留插件打开的进度页和先锋页面。</p>
      <p>SHA-256 <code>4ab6fd47f0662e626ae250239b5d71ed5a952e783cac3e7f33f3cf8b022d4de8</code></p>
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
