# Chrome 专用资料目录权限审查

## 取证范围

2026-12-04 在 Windows 本机、Chrome 158.0.8127.89 下，使用 Agent 首次创建的临时专用目录和合成页面，未访问员工原有 Chrome 资料。完整前后 ACL 元数据（不含文件内容或登录信息）保存在 `D:/AI_DEV/artifacts/ops-agent-acl-evidence-20261204.json`，SHA-256 `82edb6655fd9cda55c6f71e7225afa3ff9f2fe58522ee9b05f1cba4aff2744f4`。启动前包含根目录及标记两个对象；正常退出后有 201 个对象。

## 权限变化及判断

- Agent 根目录：所有者为当前 Windows 用户；显式 Full Control 仅当前用户、SYSTEM、Administrators，继承到子目录和文件；保护继承，重启时按记录逐项校验。
- Chrome 在 `browser-profile/Default` 的 `Cache`、`Network`、`Safe Browsing Network`、`Shared Dictionary` 添加能力 SID `S-1-15-3-1024-1653277547-598600573-1504598449-2187120098-1115546814-1860042162-2924348907-3700367812`。本机用 Windows `DeriveCapabilitySidsFromName` 将其对应到 `lpacChromeStableNetworkSandbox`。四个目录各有两条显式允许规则：当前对象 `0x1301bf`，后代继承 `0xe0010000`（仅继承）；后代依类型继承对应规则。此能力包括读、写、执行和删除，并覆盖网络目录中合成 Cookie 文件，不能描述为只访问缓存。
- `Local Storage/leveldb` 和 `Session Storage` 下观察到 `S-1-1-0`（Everyone）对执行位 `0x20` 的显式拒绝，不授予访问。
- Chromium 源码说明网络沙箱为受控数据和缓存目录设置能力规则；Microsoft 文档说明 AppContainer 的访问是用户/组权限与容器能力权限的交集。依据：[Chromium 网络沙箱](https://chromium.googlesource.com/chromium/src/+/HEAD/content/browser/network_sandbox.cc)、[Chrome 各通道能力名称](https://chromium.googlesource.com/chromium/src/+/HEAD/chrome/browser/chrome_content_browser_client.cc)、[Microsoft AppContainer](https://learn.microsoft.com/en-us/windows/win32/secauthz/implementing-an-appcontainer)。

## 核验与限制

只接受上述固定 SID、四个固定根及其继承后代、实际观察到的确切掩码与继承方式；其他主体、其他位置、未知权限、缺少应有能力项、链接和异常 ACL 均停止。仅接受上述存储文件上精确的 Everyone 拒绝执行规则。目录创建仅发生首次启动；浏览器启动前再次只读核验，目录丢失不重建。代码不主动设置 Chrome 产生的规则，也不修改既有目录 ACL。

Windows Authz 使用模拟当前用户及不属于管理员组的虚构其他用户，分别附加相同 Chrome 能力，对合成 Network 目录和合成 Cookie 文件检查读、写、删除：当前用户通过，其他用户拒绝。该测试不是另一个真实登录账户的测试；不覆盖管理员、SYSTEM、当前用户下其他进程或所有企业组策略，也不消除检查与使用之间的本机竞态。仅验证上述 Chrome 稳定版与本机环境，其他版本/通道/目录规则变化会安全停止，需另行核验。

独立只读审查进行了两轮，提出浏览器入口须复核以及复核不得重新创建目录；均已修复并加入回归。第二轮后修复由主控验证，未再进行第三轮独立审查。

## 后续第三轮独立审查

复审确认四个固定根、能力 SID、掩码、继承及未知 ACL 拒绝边界未扩大。发现权限扫描超时可能未捕获而直接退出，已转换为安全停止并由界面提示，超时门限为 60 秒；定向独立复核和注入测试通过。5,000 个合成文件本机只读核验 15.97 秒，证据 `D:/AI_DEV/artifacts/ops-agent-acl-volume-20261204.log`，不能推断其他硬件或更大目录通过。首次创建过程中如超时，可能遗留无标记目录，后续拒绝使用，需人工处置；不自动修改 ACL。真实第二用户验证因当前进程未获得 Windows 管理员提升而 BLOCKED；同用户恶意进程的检查与使用间竞态未消除。
