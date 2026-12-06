# 上海 SIT 可携带复核授权滚动切换

适用环境为 Bee 上海 SIT 的 Core。当前过渡起点是已登记 `pilot-active` 且运行源码 `84488f6ff6ef11d70a68fb7e62d789d5b065c1c2` 的部署。部署前读回当前源码及登记，核对数据库指纹和 Bee 目标环境。当前登记不同或副本状态不明时暂停切换。

## 第一轮，发布兼容镜像及安装包

1. 使用本次验收固定的镜像，设置 `OPS_CORE_SIT_WORKSPACE_MODE=portable-bridge`。清除旧的初始化、员工初始化和源码续登记请求。使用 `OPS_CORE_SIT_WORKSPACE_ACTIVATE=<镜像完整源码SHA>@<数据库指纹>@<RFC3339 UTC到期时间>` 申请安装包上架，最长一小时。没有该标记的兼容启动继续提供已有服务。
2. Core 核对旧登记，在同一 PostgreSQL 事务锁下向 NAS 发布并读回两个品牌的工具包。只有已核验的原目录和本次目录摘要可以继续。此步骤保持原授权配置、HA 登记和 0012 迁移账本。
3. 核对所有新副本的源码、镜像摘要、`PORTABLE_REVIEW_TOOLKITS_STAGED`、`PORTABLE_REVIEW_BRIDGE_READY` 和就绪探针。确认旧副本退出后清除一次性标记。用有 `P4` 应用 `view` 权限的员工会话核对品牌工具集、组件版本和摘要。员工可先下载、安装和首次启动。设备管理员此时才能按实际运行进程配置签名及店铺材料。

## 第二轮，启用新授权

进入此轮前，发布负责人核验两个品牌已安装的受控签名进程、P4 精确品牌验签配置，以及 NAS 目录中与镜像一致的 SHA-256。`portable-active` 仅对 ANF 与 BAPE 启用按任务授权，Core 的 HA 摘要包含这两个范围。P4 使用既有受信工作负载为当前任务提交经工具签名校验的停止证明。员工端与 P4 的真实签名凭据须独立受控，安装包只包含工具代码。真实店铺核验由员工在切换完成后执行。

1. 保持同一镜像摘要，设置 `OPS_CORE_SIT_WORKSPACE_MODE=portable-active` 与 `OPS_CORE_SIT_WORKSPACE_ACTIVATE=<镜像完整源码SHA>@<数据库指纹>@<RFC3339 UTC到期时间>`。窗口最长一小时。发布前再次核对已就绪副本和旧镜像退出记录。
2. 启动在 PostgreSQL 专用数据库中取得既有迁移事务锁，核对旧登记及已安装的工作区。Core 只读确认 ANF、BAPE 的已上架清单及文件摘要。尚未上架、清单不符或文件校验失败时，启用事务回滚。0012、新源码及配置摘要登记、启用审计只在工具包确认后一起提交。另一个副本复核后继登记和同一批安装包。
3. 核对 `WORKSPACE_ROLLOUT_ACTIVATED` 或 `WORKSPACE_ROLLOUT_ALREADY_ACTIVE`，所有副本出现 `PORTABLE_REVIEW_ACTIVE_READY` 且探针返回 200。再清除启用标记，保留模式与镜像，验证重启能只用现有登记通过就绪检查。
4. 所有副本均进入启用模式后，再开放 Portal 和员工助手入口。核对品牌工具集上是与本次验收相同 SHA-256 的 ANF 工具和 P4 Windows 执行端。BAPE 员工安装本次验收的商品采集包。专用采集程序回传商品事实和停止回执，Functions 执行核价。工具包安装后由员工验证领取、执行、停止回执和同店后继任务。两轮切换之间的兼容副本仍仅提供原有业务接口。

## 中途失败与恢复

迁移前可停在 `portable-bridge`。启用结果未确认时先读回 HA 登记、0012 账本、启用审计和两个 NAS 清单。遇到未知清单摘要时保留现场并核对来源。若第一个目录已更新而第二个失败，数据库仍保留旧登记。核对两个清单与本次镜像后可用同一候选接续，已更新的目录按原 SHA-256 校验。工具目录分别原子替换，旧 ZIP 保留。新登记与 0012 完整时可以重启同镜像继续验证。0012 提交后如需暂停功能，先停止新任务交付并确认在途执行已受控，再用同镜像的 `portable-bridge` 保持原有服务。

## 本地证据与环境边界

定向测试演练了精确旧登记、未迁移拒绝、错误目标拒绝、故障事务回滚、双配置连通、已启用重放和同镜像重启。事务演练使用隔离 SQLite。PostgreSQL 实际锁、Bee 副本切换、旧镜像退出、真实证据校验以及员工试点均需在获批环境核验。

上海版本构建时从固定的 BAPE 原件采集包重建单一 Windows 安装程序，核对目录和成品的完整 SHA-256。BAPE 价格核验和价格调整使用各自应用的查看权限下载同一安装包。目录落在只读镜像内，切换镜像即切换工具版本，原 NAS 目录保留以便回退。员工端按已登记店铺采集和回传原件，Functions 负责价格比较和生成调价导入包。安装包上架与接单授权分别验收。

安全回退源码为 `922f7738e1f2603945b5d8826b29f2352b03e1b2`。部署该版本后 BAPE 下载目录为空，历史核价工具和本次采集包均返回 404。已经安装的程序仍需服务端按协议限制。先使用合成任务核对公司 SIT 的目录、下载摘要、任务权限、原件归档与回退。

在 `portable-bridge` 模式，固定的启用前登记可直接运行该桥接版本。如果已经登记便携会话配置，源码版本的切换和回退必须显式提交已有的、限时的 `OPS_CORE_SIT_SOURCE_RENEW` 请求，精确匹配前一源码、当前源码与库指纹，且 0012 已登记。禁止同时传工作区激活或品牌初始化请求。未传请求不会进行登记写入。来源更新后应核实每个副本的就绪状态。桥接期间员工继续使用获批的常驻设备；网页单次授权需完成原有的便携会话启用流程。


## 上海 SIT 的五项服务工作区

这一组登记沿用现有的 Core 和 Functions 单容器。员工仍由中台按品牌、应用及操作授权。Core 只接收验证摘要，Functions 持有对应的服务凭据。两侧均使用 BEE 的受控配置。

| 功能 | Core 验证摘要变量 | Functions 服务凭据变量 |
|---|---|---|
| ANF 日报 | `OPS_CORE_TASK_WORKSPACE_ANF_P1_SECRET_SHA256` | `OPS_P1_ANF_DAILY_WORKSPACE_SECRET` |
| HCO 日报 | `OPS_CORE_TASK_WORKSPACE_HCO_P1_SECRET_SHA256` | `OPS_P1_HCO_DAILY_WORKSPACE_SECRET` |
| Rapido 复查 | `OPS_CORE_TASK_WORKSPACE_RAPIDO_SECRET_SHA256` | `OPS_P4_RAPIDO_WORKSPACE_SECRET` |
| Columbia 复查 | `OPS_CORE_TASK_WORKSPACE_COLUMBIA_SECRET_SHA256` | `OPS_P4_COLUMBIA_WORKSPACE_SECRET` |
| Rituals 复查 | `OPS_CORE_TASK_WORKSPACE_RITUALS_SECRET_SHA256` | `OPS_P4_RITUALS_WORKSPACE_SECRET` |

1. 先以既有 `portable-bridge` 发布含五项范围的 Core，并核对两副本的源码和就绪状态。若当前登记已启用便携会话，源码变动沿用上文的限时续登记。在相同源码上预置五个独立校验值。此时运行中的原模式继续按原范围服务。
2. 清除源码续登记与激活标记，切换 `OPS_CORE_SIT_WORKSPACE_MODE=five-scope-bridge`。在 BEE 核对所有副本为 `FIVE_SCOPE_BRIDGE_READY`。旧服务仍可访问原工作区。新服务此时未获该工作区访问权。
3. 将模式改为 `five-scope-active`，同次设置 `OPS_CORE_SIT_WORKSPACE_ACTIVATE=<完整源码SHA>@<上海数据库指纹>@<UTC到期时间>|five-scope-active`，最长一小时。数据库核对既有登记、事务锁及现有表后，一次写入五项并记录审计。两个副本均出现 `FIVE_SCOPE_ACTIVE_READY` 后清除一次性标记。
4. Functions 发布前验证每个已登记品牌、应用及对应服务变量均存在于实际同步的运行镜像。逐项用现有授权的合成员工读工作区任务、试验跨品牌拒绝，再从原页面操作。启用工作区后，员工仍需原有授权与对应的业务材料。五项切换只更改服务工作区登记。
5. 恢复时先把流量转回可处理旧功能的 Functions，并在同版 Core 用无激活标记的 `five-scope-bridge` 完成全部副本切换。接着选 `five-scope-restore`，使用相同格式的限时标记并将末尾改为 `|five-scope-restore`。看到 `FIVE_SCOPE_RESTORED_READY` 和恢复审计后，清除一次性标记，回到原 `portable-bridge`。两种既有数据库登记均会恢复原行，已保存的任务继续保留。

### 上海 ANF 活动复查单范围启用

先核对 ANF 店铺受控签名、Functions 验签配置与已发布员工包。Core 的新镜像先以 anf-review-bridge 启动，复核两个副本均就绪。这个模式只读接受既有五工作区的 previous[0] 登记，或本镜像已经启用的 ANF 单范围登记。其他登记与迁移状态不一致时拒绝启动。

在同一镜像把工作区模式切为 anf-review-active，沿用现有一小时内的源码、数据库指纹、UTC 到期时间标记，并以 |anf-review-active 结尾。启动事务核对数据库与原登记，安装 0012、更新配置摘要并写入审计；多个副本重复执行返回已登记。清除标记后保持该模式。HCO 和 BAPE 不加入这次授权，员工 execute 权限以及单任务、店铺、签名与回执仍须核验。

暂停时先排空已批准及进行中的任务，再将同一镜像切到 anf-review-bridge。新授权停止，数据库账本、既有记录和可重开任务保留。启用后回退使用本镜像的桥接模式，不能直接回滚到不识别新登记的旧镜像。
