import React from 'react';
import {DeskPageHeading} from '../layout/DigitalWorkspaceShell';

// 本机测试安装器不属于已发布的SIT制品，不生成模拟包或历史品牌执行器的下载链接。
export default function EmployeeClientDownload() {
  return <>
    <DeskPageHeading title="员工机客户端" eyebrow="EMPLOYEE CLIENT" subtitle="安装客户端后，在员工电脑上接收并执行已授权的任务。"/>
    <section aria-label="客户端下载" className="dw-client-download">
      <h2>Windows 客户端</h2>
      <p role="status">上海 SIT 安装包尚未发布，暂不能下载。</p>
    </section>
  </>;
}
