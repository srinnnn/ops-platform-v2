---
document_id: OPS_PLATFORM_V2_REMOTE_ACCESS_AND_DELIVERY_POLICY_V1
version: V1
---

# V2.0 远程访问与组件交付规范

<a id="authority"></a>
## 授权与执行位置

适用于 Codex、开发 Agent 和全部 V2.0 交付。GitHub `srinnnn/ops-platform-v2` 为统一源码，本文登记基线 `5f7123152cb2d9bba3d0b529a959e197868a4ea5`。在本地 Windows 工作区编写、审核、修改和执行开发脚本，进行测试、依赖校验、逐文件合并、提交、审计与回滚准备。在现有权限和速率限制内，可从本地工具只读访问公司 GitLab、Jenkins、BEE、ACR 以及必要的服务器状态、健康和日志。

通过 SSH、VNC 或远程桌面连接的服务器终端仅可执行明确的只读检查。禁止用任何服务器终端创建、写入、覆盖、删除文件，执行重定向、heredoc、脚本写文件、更改环境变量或配置、安装或更新软件包。该边界涵盖 Jenkins、Nginx、Docker、部署和数据库。

<a id="targets"></a>
## 交付仓与来源

| 来源目录 | 公司 GitLab 仓 | 既有 BEE/Jenkins 构建分支 |
| --- | --- | --- |
| frontend/ | ops-portal | build/portal-bee-static-build |
| backend/ | ops-core | main |
| functions/ | ops-p1-data | master |

默认目标不变。历史联合服务仅限[原授权记录](https://github.com/srinnnn/ops-platform-v2/blob/7306631645d973796cc2326f08043a47438cc8da/governance/zh-CN/remote-delivery-policy.md)指定的 `ops-p1-data` 既有分支、应用和构建任务。禁止扩大范围。`scripts/check_delivery_source.py` 仍核对来源、公司对象、逐文件保全、构建与镜像证据。专用服务排除项必须基于已批准移除后的真实基线，保留原始源码与历史，不新增删除豁免。

按文件映射合并到各仓已核验的实时基线，保留公司独有资产、公司历史及可回退版本。禁止用完整 Monorepo 覆盖组件仓。Portal 保留公司仓根构建、Node 24、pnpm 11.19.0、Nginx、SIT 与镜像参数；同时审核 P2 静态资源及 P2/P3 同源路由。Core 保全已登记的 50 个公司独有路径、SIT 配置与发布文件，保留仓根上下文，采用共享节点镜像清理修正。Functions 保留 P4 试点，分别核验 P1 离线依赖、P2 正式依赖与工作台装配、P3 默认关闭及 Core 授权。将 `p4-only`、`sit-pilots`、四域 integration 和正式四域交付分别记录。

<a id="gates"></a>
## 风险与停止条件

禁止创建测试分支、MR、hook 投递或构建事件探测触发链。服务器写入、重复执行可能产生资源或发布副作用的命令均禁止。遇 403、限流、超时、认证失败或意外触发迹象时，立即停止相关操作，保留证据，不自动重试。缺少必需配置的读权限时标为 UNKNOWN。写入影响不确定时保持阻断。

GitLab 推送、创建远程分支或 MR、修改 hook 或 Job、触发 BEE、推送 Harbor/ACR、改标签、部署和修改数据库或运行环境，各自需要确认副作用并取得对应授权。推送代码前核实 BEE 自动触发条件；推送镜像前核实写入者、标签不可变策略和下游。GitHub 审核分支/Draft PR 的单次许可仅覆盖指定 GitHub 仓和该次评审操作。

<a id="maintenance"></a>
## 计划维护与恢复标准

优先采用兼容的滚动发布。只有新旧版本不能安全并行、必须独占续登记或迁移时，才安排短维护。本节规定交付要求，不代表现有环境已实现自动切换，也不授予终端写入、数据变更或发布权限。

### 维护期间的服务与页面

- 由独立的 Go HTTP 服务响应维护请求，沿用 BEE 已配置的端口和健康检查路径。使用非特权用户、只读程序文件和最小权限。服务不持有数据库或业务凭据，不挂载业务数据，不启动 Core、调度器或迁移。禁止用网络工具调用 Shell 或脚本处理请求。
- 维护服务能稳定返回维护响应时，健康检查（如 `GET /customize_health`）返回 200。就绪检查只决定该实例能否接收维护流量。单独提供只读维护状态，明确业务不可用，不暴露内部信息。不得用探针成功判定业务已恢复。
- 受影响的业务请求统一返回 HTTP 503、明确的维护标识和 `Cache-Control: no-store`，不得执行写入。有可靠重试时间时可返回 `Retry-After`。入口应保证切换期间仍可取得维护提示。
- Portal 识别维护标识后显示“系统正在维护，请勿重复提交。恢复后将自动返回。”提供手动检查入口，自动检查采用有上限的退避间隔。保留当前页面和可安全保留的未提交内容，维护响应不触发登出。恢复后先验证会话与权限，再恢复页面。结果未知的操作先查回执，禁止自动重提。

### 切换、回退与验收

1. **准备。** 核对授权范围、维护窗口、构建与安全扫描结果，固定新旧版本和维护镜像的完整摘要。验证探针、停止钩子、配置与数据兼容性，确认回退路径。需要独占的步骤没有安全执行方式时，在切流前停止。
2. **暂停与排空。** 暂停新写入、派发、定时触发和领取，允许在途操作完成并保存回执。核实在途执行、上传、校验及写入已结束。排队任务保留，结果未知单独核查。切换到维护响应，确认旧副本及后台写入者退出后再执行独占操作。
3. **独立执行。** 版本续登记或迁移使用经批准的一次性任务，限定环境、版本、身份和权限。核对前置状态，执行后读回登记与迁移结果。结果未知立即停止推进，先查证再决定是否重试。常规发布不得依赖登录容器上传程序或手工执行命令。
4. **恢复或回退。** 维持维护入口，按依赖启动候选组件。核对全部副本摘要、就绪状态、登记版本、数据连接和受控业务验证结果。通过后切回业务、恢复派发并核对排队任务无丢失或重复。失败时仅在已验证兼容且获授权的范围内自动回退，再验收旧版本。若数据或登记无法安全回退，保持维护并升级处理。
5. **留证。** 记录发布与任务编号、执行身份、起止时间、版本摘要、切换及回退结果。验证用户可见提示、写入拒绝、恢复与异常路径。确认维护副本和临时产物已退出或清理，核对停止钩子及安全告警。记录中不得包含凭据、个人数据或请求正文。

<a id="audit"></a>
## 顺序、审计与回退

1. 本地读取固定 GitHub SHA 和组件 tree，远程只读回读目标分支/HEAD，在本地生成映射、适配并验证。
2. 基于每仓原父链生成独立交付提交，交 ChatGPT 独立技术审核。检查最近一次审批后的目标漂移、所有相关触发和写入风险。
3. 仅在取得该仓交付授权后执行正式 GitLab 写入，经既有 BEE/Jenkins 链构建。读回实际 checkout、构建编号和每个目标镜像完整 manifest digest。由 ChatGPT 决定是否进入下一阶段。
4. 每仓保留 SOURCE_SHA、SOURCE_TREE_ID、TARGET_BASE_SHA、DELIVERY_SHA、逐文件映射与公司文件保留记录、实际构建 SHA/编号、完整 digest、风险结论及回滚方案。本地测试、历史 BEE 回执和本次 BEE 结果分别登记。回滚使用经审核的反向提交，重新核实触发器和授权；镜像与部署回退单独依据已验证 digest。

本文初始默认授权记录（不覆盖后续已批准执行包）为 `REMOTE_READ_ONLY=ALLOWED`、`LOCAL_SCRIPT_DEVELOPMENT=ALLOWED`、`SERVER_TERMINAL_WRITE=FORBIDDEN`、`REMOTE_WRITE=CONTROLLED`、`GITLAB_PUSH=NOT_AUTHORIZED`、`BEE_TRIGGER=NOT_AUTHORIZED`、`ACR_PUSH=NOT_AUTHORIZED`、`SIT_DEPLOYMENT=NOT_AUTHORIZED`、`PRODUCTION_RELEASE=NOT_GRANTED`、`PRODUCTION_DEPLOYED=NOT_RUN`、`LIVE=NOT_RUN`。


2026-12-08：后续开发范围以[基础边界](foundation-boundary.md)为准。过去的具体构建、迁移和SIT切换授权及实绩以固定验收证据为准，不因上述初始默认值被撤销；也不外推为新业务或生产权限。每次执行核对已有授权，范围相同不重复索要，范围扩大按负责人先问清单处理。 / Subsequent work follows the [foundation boundary](foundation-boundary.md). Retain scoped approvals and actual evidence from accepted deliveries; initial defaults neither revoke those approvals nor grant new business or production rights. Reuse identical authorization and seek approval only for expanded scope.
