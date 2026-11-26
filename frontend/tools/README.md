# 本地 Core / OIDC 联调工具

仅用于合成、隔离、本地测试，不是 Portal 后端、公司 UAC 或生产运行入口。

`start-core-fixture.ps1` 将固定 Core 提交 `e59a1ae83b096dadcf0b72a722ffd4ba7db78cdd` 归档到独立运行目录。脚本将本目录合成入口放入归档模块的 `cmd/portal-fixture`，使用已有 Go 1.27.3 和本地模块缓存离线构建。缺少依赖时退出并报告错误。

```powershell
powershell -NoProfile -File tools/start-core-fixture.ps1 -BuildOnly
```

默认从 Portal 仓库同级的 `ops-core` 导出源码，使用 `PATH` 中的 `go`，在系统临时目录下的 `ops-portal/core-fixture` 新建独立运行目录。可用以下参数指定其他位置。

| 参数 | 默认值或优先级 |
| --- | --- |
| `-CoreRepository` | Portal 仓库同级的 `ops-core`，必须有固定提交对象 |
| `-GoExe` | `PATH` 中的 `go`，可传可执行文件路径 |
| `-ArtifactRoot` | 系统临时目录下的 `ops-portal/core-fixture`，可传仓库外的自选路径 |
| `-GoCache` | 显式参数优先，其次继承 `GOCACHE`，最后使用 Go 默认值 |
| `-GoModCache` | 显式参数优先，其次继承 `GOMODCACHE`，最后使用 Go 默认值 |

```powershell
powershell -NoProfile -File tools/start-core-fixture.ps1 -BuildOnly `
  -CoreRepository '<Core 仓库路径>' -GoExe '<现有 Go 可执行文件路径>' `
  -ArtifactRoot '<仓库外的运行目录>' -GoCache '<Go 构建缓存>' -GoModCache '<已有模块缓存>'
```

命令输出 `fixture-manifest.json` 路径。先读取该文件，再在独立终端运行其中 binary，并传入其 runtime：

```powershell
& '<manifest.binary>' -runtime '<manifest.runtime>'
```

它监听 `127.0.0.1:19444`，使用 Core 原有 SessionIdentity、SQLite 测试库、MemoryVault 和全部原有 HTTP handlers。启动时检查本地存储支持上传发布所需的操作，再初始化合成管理员、普通员工、两个品牌及少量授权。重启会清空内存数据库。Ctrl+C 有界停止并关闭数据库。

前端须在 `https://localhost:19443` 启动，同源代理 `/api` 与 `/__synthetic_oidc` 到 `http://127.0.0.1:19444`，并读取 manifest.runtime 中 `localhost-cert.pem` / `localhost-key.pem`。证书仅24小时、本地生成、测试进程私有，不安装系统信任、不修改全局TLS策略、不得提交密钥。过期时新建隔离runtime，不覆盖既有证据。

合成 OIDC 页面明确显示测试身份，并提供管理员、仅品牌 A 普通员工和未预建员工选择。授权使用真实跳转、state、nonce、一次性code和经过数学校验的PKCE S256。普通浏览器只得到Core原有Secure/HttpOnly会话Cookie；无假身份头或前端Token。合成服务没有刷新Token，刷新将由Core安全要求重新登录，这不是刷新互操作测试。

Node 网络集成探针明确加载同一生成证书作为私有信任根，不关闭TLS验证：

```powershell
node tools/check-core-integration.mjs '<本次运行目录>/fixture-manifest.json' '<本次运行目录>/core-integration.json'
```

探针核对清单的固定 Core 提交、同目录二进制的 SHA256 和同次运行生成的证书。证据路径须位于该运行目录内，支持子目录。再次执行时使用新的证据文件名。

现行启动脚本、探针和 Portal API 依赖使用同一固定 Core SHA。历史清单不得改写为新 SHA；升级后须重新生成隔离运行目录。先确认两个服务的就绪日志再运行探针，端口未就绪时连接拒绝不构成接口验证结果。本夹具只初始化两个合成品牌，不能代替 26 品牌专项验收。

验收时，从同一份干净 Portal Git 检出启动 Vite 并运行探针。探针在首个请求前和末尾回读其检出的 Portal HEAD 与干净状态，并与 Core SHA、夹具二进制 SHA256 一并写入 JSON。JSON 按阶段记录已完成响应及实际发起请求总数。单独的源码归档缺少 Git 元数据，验收可使用固定 SHA 的 detached worktree。

完整覆盖为 79 次。原有 47 次由扩展前的 40 次和末尾会话验证的 7 次组成，另加管理读取 16 次、收尾 16 次。末尾 7 次包含退出、退出后身份读取，以及未预建员工的五次登录链路请求。各阶段和总数均独立断言。

探针检查真实Core与HTTPS代理的登录、state重放、CSRF拒绝、幂等、版本冲突、跨品牌、管理员拒绝、退出和未预建员工；另核对本轮消费的目录、授权、审计、统计，以及合成文件上传、元数据、下载授权、内容hash和跨品牌拒绝。它不读取/输出真实身份或秘密，也不替代浏览器视觉/动效、真实数据库、公司UAC或完整生产验收。证据含源码commit、二进制hash、路径和状态，不含Cookie/Token。

探针保留原有 47 次请求，并覆盖 A 应用开通分页、B1 品牌成员单对象、B2 模块成员分页。合成数据包含未开通应用、缺行和旧品牌 epoch，可验证 `configured`、`null` 与 `effective`。探针检查匿名 401、普通员工 403、跨品牌或筛选游标 422，并在五分钟有效期内故意重放一次已消费游标以验证 409。日志对游标值做脱敏。

探针通过原生 FormData 验证元数据先于文件 Part、可选任务和上一版本字段、顺序错误 422、权限拒绝 403、超限 413、真实读取超时 408、幂等异参及旧版本 409。下载探针等待 Core 签发的约 60 秒授权实际过期，核对旧链接拒绝、同键返回原授权及新键重新签发。

探针还使用专属 `fixture-lost-receipt-` 幂等键触发一次合成员工写入的提交回执丢失。SQLite 先提交事务，再向 Core 返回合成错误。探针验证 Core 返回 503 `UNKNOWN`，随后通过列表读回确认写入恰好一次。完整探针通常耗时约一分钟。

## 操作回执模式

`start-core-fixture.ps1 -ReceiptMode` 在合成环境启用管理和上传回执，并增加备用合成超管以验证自撤超管。清单记录固定 Core SHA、二进制 SHA256 和模式。使用 `start-portal.ps1` 从清单启动前端时同步选择匹配的 Vite 开关。通过 `-BuildOnly` 构建后，按清单的 `command` 启动后端以保留 `-operation-receipts`。

`check-core-integration.mjs` 在回执模式验证两份独立的 HTTPS 会话、已提交但响应未知的恢复、显式确认与同员工读回、自撤超管后重新登录，以及文件名中的 Unicode 和字面百分号。回执模式断言 53 次请求全部完成，基线模式断言 79 次请求及各阶段计数。两个模式都校验 Portal 探针前后处于夹具清单所指的干净提交。Node 探针仅在进程内信任本次生成的私有证书。
