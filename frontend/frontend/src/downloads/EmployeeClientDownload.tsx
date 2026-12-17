import release from './chromeRelease.json';
import React,{useEffect,useState} from 'react';
import {useLocation} from 'react-router-dom';
import {useAuth} from '../auth/AuthProvider.jsx';
import {DeskPageHeading} from '../layout/DigitalWorkspaceShell';
import {chromeDevices,type ReviewComputer} from '../api/anfReviewStart';
import DeviceBindingApproval from './DeviceBindingApproval';
import {deviceBindingRequest} from './deviceBindingNavigation';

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
        <p>请在创建复查时核对这台电脑可接单的品牌。</p>
      </li>)}</ul>:<p>暂无有效的 Chrome 扩展登记。</p>}
    <button type="button" className="dw-button" disabled={!devices&&!failed} onClick={()=>reload(n=>n+1)}>重新核对登记</button>
    <p>如需停止使用，请在原电脑的扩展中选择“解除登记”。</p>
  </section>;
}

export default function EmployeeClientDownload() {
  const {user}=useAuth();
  const location=useLocation(),query=new URLSearchParams(location.search);
  const binding=deviceBindingRequest(location.pathname,location.search,location.hash);
  const connecting=['device_challenge','device_name','client','scheduled_reviews'].some(key=>query.has(key));
  return <>
    <DeskPageHeading title="Chrome 扩展" eyebrow="CHROME" subtitle="在同一个浏览器中采集，回到原任务查看进度和结果。"/>
    {connecting?<DeviceBindingApproval key={query.toString()} challenge={query.get('device_challenge')??''}
      deviceName={query.get('device_name')??''} validQuery={!!binding} client={binding?.client}/>:<>
      <section className="dw-client-download">
        <h2>安装 Chrome 扩展</h2>
        <p>员工数字工作站 {release.version}（上海测试版），仅供配套测试工作站使用。仍在原工作站复查 AF 或 HCO 的同事，请保留现用插件。</p>
        <a className="dw-button" href={release.path} download>下载 Chrome 插件（ZIP）</a>
        <ol>
          <li>使用独立的测试浏览器，避免同时启用两个版本。将压缩包解压到固定文件夹并保留。</li>
          <li>在允许加载本地扩展的 Chrome 中打开扩展程序管理页，选择“加载已解压的扩展程序”，选中包含 manifest.json 的文件夹。</li>
          <li>刷新中台和已登录的商家页面。打开插件核对连接状态。</li>
        </ol>
        <p>AF 和 HCO 在复查工作台创建任务时选择“浏览器插件”。接单后可关建单窗口，执行期间请保持中台和 Pioneer 工作台登录并打开。</p>
        <p>BAPE、AAPE 和 Rituals 小程序可预览销售价。碧柔千牛商品券和 Columbia 微盟支持从第一页逐页预览指定列表。雀巢可检查本页报名或选中商品的规格价格。预览不会上传或生成正式复查结果。</p>
        <details><summary>核对安装包</summary><p>SHA-256 <code>{release.sha256}</code></p></details>
        <h2>连接扩展</h2>
        <p>AF 和 HCO 无需登记电脑。试用 Rapido 优惠券任务时，先在插件中点击“登记本机接收优惠券任务”，再到<a className="dw-text-link" href="/workspace/workbench-p4">复查工作台</a>核对品牌、店铺及接单范围。电脑休眠或关闭 Chrome 时无法保证准点执行。</p>
      </section>
      {user?.employee_id&&<ChromeRegistrations key={user.employee_id} employee={user.employee_id}/>}
    </>}
  </>;
}
