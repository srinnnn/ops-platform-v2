import release from './chromeRelease.json';
import React,{useEffect,useState} from 'react';
import {useLocation} from 'react-router-dom';
import {useAuth} from '../auth/AuthProvider.jsx';
import {DeskPageHeading} from '../layout/DigitalWorkspaceShell';
import {chromeDevices,type ReviewComputer} from '../api/anfReviewStart';
import AnfTaskRunner from '../workspace/AnfTaskRunner';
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
        <p>{item.ready_brand_ids?.length?'可接单品牌请在创建复查时核对。':'暂无可自动接单的品牌。'}</p>
      </li>)}</ul>:<p>暂无有效的 Chrome 扩展登记。</p>}
    <button type="button" className="dw-button" disabled={!devices&&!failed} onClick={()=>reload(n=>n+1)}>重新核对登记</button>
    <p>如需停止使用，请在原电脑的扩展中选择“解除登记”。</p>
  </section>;
}

export default function EmployeeClientDownload() {
  const {user}=useAuth();
  const location=useLocation(),query=new URLSearchParams(location.search);
  if(location.pathname==='/downloads'&&!location.search&&['#anf-job','#anf-job-v2'].includes(location.hash))
    return <AnfTaskRunner key={location.hash} unified={location.hash==='#anf-job-v2'}/>;
  const binding=deviceBindingRequest(location.pathname,location.search,location.hash);
  const connecting=['device_challenge','device_name','client','scheduled_reviews'].some(key=>query.has(key));
  return <>
    <DeskPageHeading title="Chrome 扩展" eyebrow="CHROME" subtitle="连接一次，在复查工作台安排任务、查看结果和处理待办。"/>
    {connecting?<DeviceBindingApproval key={query.toString()} challenge={query.get('device_challenge')??''}
      deviceName={query.get('device_name')??''} validQuery={!!binding} client={binding?.client}/>:<>
      <section className="dw-client-download">
        <h2>安装 Chrome 扩展</h2>
        <p>上海 SIT 候选版 {release.version}。同一个扩展用于各品牌复查。可执行范围以任务页面为准。</p>
        <a className="dw-button" href={release.path} download>下载 Chrome 插件（ZIP）</a>
        <ol>
          <li>若已启用旧版商品核对插件，请先停用。将压缩包解压到固定文件夹并保留。</li>
          <li>在允许加载本地扩展的 Chrome 中打开扩展程序管理页，选择“加载已解压的扩展程序”，选中包含 manifest.json 的文件夹。</li>
          <li>刷新中台页面。打开扩展，点击“连接工作站”，核对电脑名称并确认。</li>
        </ol>
        <p>AF 和 HCO 可在复查工作台读取原表，确认范围后创建商品核对任务。接单后请保留进度页和先锋页面。结果保存在工作台，仅核对商品编号，不检查标签或活动冲突，不替代正式复查。</p>
        <p>BAPE、AAPE 可只读预览销售价。Rapido 优惠券限本人逐单确认的模拟任务。其余业务可按需检查网站授权，尚未开放自动采集。</p>
        <details><summary>核对安装包</summary><p>SHA-256 <code>{release.sha256}</code></p></details>
        <h2>连接扩展</h2>
        <p>登记成功后到<a href="/workspace/workbench-p4">复查工作台</a>选择品牌和店铺。需要定时执行时，请核对预约时间，并保持电脑和 Chrome 运行。关闭浏览器期间无法采集。</p>
      </section>
      {user?.employee_id&&<ChromeRegistrations key={user.employee_id} employee={user.employee_id}/>}
    </>}
  </>;
}
