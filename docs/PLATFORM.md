# 中台发展方向与运行架构 / Platform direction and runtime

[产品方向](#direction) · [业务分工](#domains) · [运行架构](#runtime) · [数据与权限](#data) · [管理中心数据与日志](#observability) · [部署](#delivery) · [开发判断](#decisions) · [English](#english)

<a id="direction"></a>
## 1. 中台要解决什么

公共中台和浏览器插件独立交付。复查业务工具、旧路由、项目专用预览和组合镜像已从公共候选移出，原版入口、配置与业务记录仅供追溯。[公共复查入口](../functions/p4/platform.py)只供本机核对通用任务。项目须分别提供功能和授权回执。见[构建及核对范围](../functions/delivery/p4/README.md)。

先查[中台治理入口](CORE-GOVERNANCE.md)和[能力目录](../governance/core-catalog.json)，核实已有接口、消费者和验证入口。下文说明运行职责，[SDK 治理方案](SDK-GOVERNANCE-PLAN.md)说明目标和实施次序。按[接口与差距目录](SDK-INVENTORY.md)区分已有服务和规划中的 SDK，逐项核实发布状态。

运营员工从一个工作站进入自己有权使用的品牌和应用，完成工作并找回结果。超级管理员在统一入口维护员工、品牌、应用和授权，查看使用情况与审计记录。公共工作站从当前授权目录读取应用。入口是否开放由中台逐项核实，旧专项链接不能恢复执行。新增品牌时，团队应能沿用现有工作站和公共能力，把开发时间花在品牌真正不同的部分。

| 演进方向 | 开发时如何取舍 | 判断是否达到目标 |
| --- | --- | --- |
| 先交付完整业务流程 | 选择一个明确的员工目标，接通输入、处理、结果与历史记录 | 员工能独立完成工作，知道结果在哪、失败后怎么办 |
| 让下一品牌少写代码 | 先查已有应用、配置和契约。品牌特有的字段、模板、规则和流程由品牌项目维护 | 接入新品牌无需复制身份、授权、派发或文件系统 |
| 把共用能力做稳 | 查清实际消费者和现有接口缺口，公共 SDK 改动逐项报批，统一追踪长任务、结果和异常 | 更换执行位置后仍能追溯谁在何时做了什么 |
| 控制运维成本 | 优先复用现有组件，按实际负载、隔离和可用性要求决定是否拆分 | 能说明新增服务解决的瓶颈、成本和回退方法 |

以上是长期方向。各模块启用情况查[变更记录](CHANGELOG.md)和对应环境证据。基础平台可在业务 Functions 未启动时运行，历史业务逐项接入。

<a id="domains"></a>
## 2. 品牌、业务域与应用

P1 的[公共服务](../functions/p1_platform/)提供网关授权、任务归属、文件与字典读取、表格重算及指标校验。具体日报和预览由应用独立提供。未接入的指标来源不计为零，未绑定的远程存储配置会被拒绝。公共后端已撤掉旧日报转发、合并报表和专属回调。历史登记仍参与版本核验，不能授权运行。系统联测中 P1 只核对公共权限及任务范围。

**品牌按需组合调用 P1–P4 的能力，应用提供具体操作。** 品牌不固定归属某个业务域。同一种业务可以服务多个品牌。AF/HCO 作为一个品牌项目，AF（代码 `ANF`）与 HCO 保留独立的店铺范围、授权、历史任务和回执。员工只看到已获授权的范围。品牌启用不自动授予员工权限。

| 业务域 | 负责的业务 | 典型输入与产出 |
| --- | --- | --- |
| P1 数据 | 数据采集、字段映射、报表处理 | 平台数据与品牌口径 → 可核对的数据或报表 |
| P2 素材 | 图片、模板与素材加工 | 商品信息与原始素材 → 可交付的素材 |
| P3 配置 | 业务配置、规则与预览 | 配置内容 → 可预览或供后续引用的版本 |
| P4 复查 | 按业务规则检查实际结果 | 依据与实际数据 → 差异明细和复核结论 |

四个域可以独立使用，编号不代表执行顺序。跨域通过已批准契约引用结果或快照。比如 P4 需要配置依据时，引用明确版本的 P3 快照或任务记录，保留来源，避免后续配置变化改写历史结论。

<a id="runtime"></a>
## 3. 一次业务操作如何运行

员工从 Portal 操作，客户端只有浏览器插件。需要本人登录态时，插件按授权采集、下载和上传。所有业务运算均在中台执行。下图表示逻辑职责，实际路由和启用条件以模块契约为准。

```mermaid
flowchart TD
  E["运营员工"] --> W["Portal 员工工作站"]
  A["超级管理员"] --> M["Portal 管理中心"]
  W --> C["Core 授权与公共能力"]
  M --> C
  U["公司 UAC"] -->|身份验证| C
  C -->|直接查询或管理| R["状态、结果与审计"]
  C -->|获准的服务端处理| F["Functions 业务模块"]
  W <-->|接单、进度与原始输入回传| X["Chrome 浏览器插件"]
  X <-->|按授权采集与传输| B["本人已登录的业务页面"]
  W <-->|提交输入与读取业务结果| F
  F -->|业务结果| R
  R -->|按权限读回| W
  R -->|管理与追溯| M
```

| 步骤 | 运行方式 |
| --- | --- |
| 登录与选范围 | 公司 UAC 验证身份，Core 匹配预先开通的员工，按品牌、应用、模块、操作和有效期判断权限。Portal 据此显示入口 |
| 发起操作 | 简单查询或管理操作可直接返回。需要后台执行的业务保留任务与输入引用，按契约立即执行或排期 |
| 采集与计算 | 插件保留业务网站登录态，不传递凭据。中台按原始输入独立完成 Excel 解析、字段映射、核价、规则比较、汇总和复查，不采信插件自报的业务结论 |
| 回传与查看 | 执行方回报进度与产出，Core 协调通用状态和文件访问。员工在工作站读回结果，管理员按权限追溯。通知只辅助提醒。飞书个人关联由 Core 按已核实的人事工号和应用通讯录核对，不能扩大品牌、任务或文件访问范围 |
| 处理中断 | 保留原任务、执行与回执关联，先核实实际结果。结果未知的写入不能盲目重放。授权、插件连接与业务完成分别判断 |

<a id="data"></a>
## 4. 哪一层负责哪些数据

| 组件 | 责任与边界 | 开发入口 |
| --- | --- | --- |
| Portal | 工作站和管理中心的交互与展示。页面可见性不能替代服务端授权 | [UI 规范](../UI.md) · [Portal 契约](../frontend/docs/API_CONTRACT.md) |
| Core | 统一管理员工、品牌、权限、任务生命周期、排期与派发、文件授权、操作回执和审计。通用状态与品牌业务结论分开保存和核对 | [Core 契约](../backend/docs/API_CONTRACT.md) · [数据库](../backend/docs/DATABASE.md) |
| Functions 与业务模块 | 各域持有自己的业务模型、校验、计算与结果语义。按契约使用公共能力，不能直接修改 Core 权限表 | [业务契约](../functions/docs/API_CONTRACT.md) · [数据边界](DATABASE.md) |
| 浏览器公共插件 | 本人确认设备登记，管理中台连接、心跳与版本。业务接单、采集和回传按各专项另验，登录态留在浏览器内 | [插件清单](../frontend/public-extension/extension/manifest.json) · [接入说明](../sdk/README.md) |
| RAPIDO 历史方案（暂缓） | P3 按场确认常规促销标准，插件从本人商家页面只读采集，P4 引用对应版本核对。优惠券立即任务另需本人逐单指定浏览器和人工复核 | [工作台](RAPIDO_PROMOTION_REVIEW_PLAN.md) · [接口](../functions/docs/API_CONTRACT.md#rapido-platform) |
| BAPE 店 22 价格核验（专项） | 本人确认后，浏览器插件采集全部商品和规格，P4 核对清单与原表、计算差异并归档。登录信息保留在浏览器内，历史任务仍从原任务查看，不修改价格 | [插件说明](https://github.com/srinnnn/ops-platform-v2/blob/7306631645d973796cc2326f08043a47438cc8da/frontend/anf-extension/README.md) · [核价契约](../functions/docs/API_CONTRACT.md) |
| AF/HCO 活动复查插件（专项） | 复用现有中台和先锋页面，不新增执行页。插件经中台页面领取任务、上报进度与证据，先锋登录信息留在浏览器。P4 按原表预览重算差异和活动交集，沿用原准备任务保存记录 | [插件说明](https://github.com/srinnnn/ops-platform-v2/blob/7306631645d973796cc2326f08043a47438cc8da/frontend/anf-extension/README.md) · [查询范围](https://github.com/srinnnn/ops-platform-v2/blob/7306631645d973796cc2326f08043a47438cc8da/frontend/anf-extension/PIONEER_API.md) |

追踪一项工作时，先确定员工、品牌、应用与操作，再关联任务、各次执行、输入和结果文件、回执与审计。数据库结构按[迁移规则](../governance/zh-CN/migration.md)逐步升级。仓库只保留脱敏说明和证据引用。

<a id="observability"></a>
## 5. 管理中心的数据和日志从哪里来

当前各功能覆盖与待核事项见[管理中心接入清单](ADMIN-COVERAGE.md)。

先按管理问题选择数据源。下表记录现有契约和接入要求，各环境的真实覆盖情况需要单独读回。接口路径省略 `/api/core/v1`，管理读取使用有效超管身份。

| 管理中心要回答什么 | 功能提供什么 | Core 读取入口与统计边界 |
| --- | --- | --- |
| 谁在何时做了什么，是否失败 | Core 内部操作用现有服务端审计。获准的外部服务按受信契约提交事件 | `GET /audit-events` 读明细。新版按 occurred_at 倒序、左闭右开时间窗和游标翻页 |
| 使用量、管理操作和权限变更有多少 | 使用已登记的事件分类和状态。登录单列为 AUTHENTICATION | `/statistics/usage` 按事件统计。 `/statistics/audit-summary` 按北京时间自然日汇总；管理扩展使用 `X-Ops-Audit-Metrics: management` |
| 平台派发了多少次 | 经 Core 正式派发，保留品牌、应用、来源和执行关联。Core 根据来源确定模块 | `/admin/platform-task-summary` 按创建日期统计执行记录。同一任务重新派发可计多次 |
| 哪些任务正在排队或运行 | 配置范围内的 P1、P4 服务提供带时间与覆盖范围的 task-metrics/summary 快照 | `/statistics/task-summary` 只覆盖试点来源。不可把试点值外推到四域 |
| 实际完成多少业务，品牌和趋势如何 | 业务提供方按任务去重，提供精确范围的完整终态快照 | `/admin/business-outcomes`、`/admin/brand-business-outcomes`、`/admin/business-outcome-trend`。使用独立去重总数，缺失日期留空 |
| 执行和交付各耗时多久 | 按契约提供有效完成回执、完成时间及对应耗时 | `/admin/execution-timing` 分别统计有效样本，按完成回执日期归属 |
| 系统当前是否正常 | Core 提供运行状态和当前实例连接池信息，Portal 另查同源入口健康 | `/admin/runtime-status` 与同源 `/customize_health`。单实例健康不能证明所有副本或业务执行成功 |

**接入最容易漏掉的一步是业务结果。** 现有可选 PostgreSQL 路径由获批提供方维护 `public.ops_business_outcome_snapshots`，Core 的 `business_outcomes_view` 默认关闭，启用后只读。按日期区间、品牌、应用和模块精确匹配，ALL 行由提供方跨域去重。日志写入或派发成功不会自动生成该视图。缺少覆盖显示未接入，明确观测为零才显示 0。完成率使用 completed / confirmed_terminal_count，分母为零留空。

### 开发一个功能时怎么适配

| 功能类型 | 开发方需要接入 | 验收时应读回什么 |
| --- | --- | --- |
| 员工、品牌、授权、字典等管理操作 | 核对 Core 写入、操作回执、审计动作和分类。直接管理操作不造业务任务 | 原对象变化、操作者、结果及适用的管理汇总。权限变更成功数只计成功操作 |
| P1 数据采集与报表 | 关联任务、派发、数据或报表产出。属于试点时再接任务快照 | 创建和排队状态、产出校验及业务终态分别核对 |
| P2 素材处理 | 明确批次任务与单个文件的关系，记录处理结果及文件授权 | 核对批次结论、可下载产物及下载审计。文件数不能替代任务数 |
| P3 预览与配置 | 区分只读查看、保存和获准执行，按契约记录动作、配置版本与回执 | 预览不能增加发布成功数。写入以读回的版本为准 |
| P4 复查 | 关联采集执行、业务核验与结果归档。插件与中台沿用同一业务任务标识 | 分开核对执行状态、复核结论和文件。发现差异与执行失败分开表达 |
| AF/HCO 插件复查 | P4 按本人、品牌、应用及店铺读回原任务，关联活动和原表预览 | 复查工作台和执行记录展示同一任务，不能重复计数。执行完成只表示已保存核对结果，优惠叠加和标签独立有效期仍待确认。管理统计范围见[接入清单](ADMIN-COVERAGE.md#anf-extension) |
| 浏览器插件与后台服务 | 分别记录插件采集、传输和中台计算的状态及耗时。运行日志脱敏 | 从任务追溯执行与回执。插件在线、请求成功均不能替代业务完成 |

### 接线与验证顺序

1. 在模块任务卡列明适用管理页面、生产方、可信身份、事件或快照、读取接口、统计单位和时间。已有 Core 审计先复用，避免前端重复上报。无关指标写明不适用。
2. 外部来源获准使用 `POST /audit-events` 时，核对事件版本、来源、event_id、occurred_at、actor_id、品牌、模块、应用、动作、资源、状态及 correlation_id。按契约关联 task_id，重试复用原事件标识和内容。错误仅传允许的摘要。不要将凭据、原表正文、浏览器会话写进日志。
3. 对同一组脱敏样本核对源记录 → Core 明细或快照 → 汇总 API → 管理中心界面。覆盖成功、失败、重复回传、结果未知、跨品牌筛选和时间边界。例：同一业务任务派发两次、最终完成一次，在覆盖完整且时间范围匹配时应看到两条派发、一条完成。
4. 核实普通员工被拒、撤权后清除旧数据，来源未接入、过期、失败时不补零。记录实际版本、验证环境和缺口。未验证的链路不能标记已接入。

字段和启用条件以 [Core 接口说明](../backend/docs/API_CONTRACT.md)、[OpenAPI](../backend/docs/openapi.json)、[Portal 消费契约](../frontend/docs/API_CONTRACT.md)及[存储说明](../backend/docs/DATABASE.md)为准。

<a id="delivery"></a>
## 6. 源码如何变成运行系统

沿用已授权的工作分支和 GitHub PR。合并前按[本机验收要求](CORE-GOVERNANCE.md)核对同一候选版本的零品牌、兼容性和全范围回执，通过独立验收与复审。合并后读回主线，再按授权核对公司 SIT 的对应版本并验收真实业务。Portal、Core、Functions 分别构建和验证，插件独立打包。业务域数量不决定部署实例数量。

| GitHub 来源 | 交付目标 | 如何确认运行版本 |
| --- | --- | --- |
| frontend/ | 公司 ops-portal | 公司提交、BEE 构建、镜像与实际副本 |
| frontend/public-extension/ | 随 Portal 下载页分发的公共插件 | 核对[打包入口](../frontend/tools/package-review-extension.py)、下载地址、包摘要与 Chrome 加载版本 |
| backend/ | 公司 ops-core | 同上，另核对数据库迁移兼容性 |
| functions/ | 公司 ops-p1-data | 另核对实际启用的业务域、入口和依赖 |

[旧 Windows 客户端](https://github.com/srinnnn/ops-platform-v2/blob/fc15c10c379ba019dc12e81c402e7c974643fed0/employee-agent/README.md)的源码、打包工具和专项测试按原提交保留备查。原任务、历史契约和回执继续保留。当前下载页只提供浏览器公共插件，旧安装地址继续拒绝访问。

先核对[项目分支和 Agent](SDK-GOVERNANCE-PLAN.md#owners)。已有在用分支逐步纳入同一套治理，保留各自的工作目录和 Markdown 记录。中台新任务从核实的 main 派生，品牌项目独立维护并通过已发布接口和制品交接。新增工作树须逐次获钱陈确认。按[交付规范](../governance/zh-CN/remote-delivery-policy.md)逐文件同步获准组件，保留公司配置。区分代码合入、SIT 验证和生产发布。具体构建号、版本、进度及事故记录放在对应交付记录中。

计划停机时，按[维护标准](../governance/zh-CN/remote-delivery-policy.md#maintenance)分离对外维护响应和一次性版本变更。Portal 负责提示与恢复，独立 Go 服务只响应维护请求，获准任务负责续登记或迁移。各环境的实现情况需分别验收。

<a id="decisions"></a>
## 7. 新需求怎么落位

1. **先确定员工要得到什么。** 查找已有入口和相近应用，确定品牌、业务域、输入和最终产出。
2. **核实已发布 SDK 能否满足。** 能满足的由品牌项目独立完成。先验证接口组合、配置及授权范围。确有公共能力缺口才转为中台项目，说明现有接口为何不足。任何公共 SDK 开发均须由钱陈[逐项事前批准](SDK-GOVERNANCE-PLAN.md#approval)，批准前仅调查和规划。
3. **确定验收范围。** 固定本次候选和依赖版本，验收当前功能并回归原流程，覆盖中台、全部已接入品牌和公共插件。AF/HCO 的两个店铺范围分别核验。本机验收、GitHub 合并、公司 SIT 真实业务与生产发布分别记录。
4. **把结论留在仓库。** 在[原有任务卡](templates/MODULE_DELIVERY.md)记录选择和证据。长期方向、组件职责、运行链路或部署边界变化时，同一 PR 更新本页和受影响契约。临时计划、单项故障和当天进度留在任务记录、Issue 或 PR。

本页汇总[基础边界](../governance/zh-CN/foundation-boundary.md)和[规则索引](../RULES-INDEX.md)中的决定。遇到差异，核对已批准 ADR、版本化契约和实际实现，记录偏差。方向性描述不授予发布或数据操作权限。

<a id="english"></a>
## English overview

One employee workspace serves authorized brands and applications. Superadmins manage access and trace operations. Deliver one complete workflow first, then reuse proven capabilities for the next brand. Keep infrastructure proportional to measured needs.

For BAPE shop 22, new price checks use the registered browser to collect all products and variants after explicit approval. P4 verifies the inventory and compares prices without changing them. Existing tasks retain their original execution path.

For RAPIDO promotions, the candidate uses the employee’s browser for read-only collection. P4 compares each activity with its confirmed P3 version. Immediate coupon tasks require a designated browser, per-task approval and human review.

Brands combine P1 data, P2 assets, P3 configuration and P4 review through approved contracts. Brand projects own their specific rules, templates and workflows. AF/HCO is one brand project with two independent shop scopes. Preserve the original ANF (AF) and HCO identifiers, permissions, tasks and receipts. Verify both scopes separately.

Portal presents the workspace. Core manages identity, authorization, tasks, file access, receipts and audit. The browser extension is the only employee-side client. It collects and transfers raw inputs within the approved scope and keeps the login session in the browser. The platform independently parses files, maps fields, calculates prices, compares rules and produces results. Retain [legacy Windows client records](https://github.com/srinnnn/ops-platform-v2/blob/fc15c10c379ba019dc12e81c402e7c974643fed0/employee-agent/README.md) for historical reference.

Start with [platform governance](CORE-GOVERNANCE.md) and the [capability catalog](../governance/core-catalog.json). Check the [existing interfaces](SDK-INVENTORY.md) and verify published versions before relying on an SDK. Each active branch keeps its own Agent and project records. If existing SDKs suffice, the brand handles the work. Otherwise document the gap and obtain Qian Chen’s explicit approval for each public SDK change before development. See the [governance plan](SDK-GOVERNANCE-PLAN.md#roadmap) for sequencing.

Use the authorized working branch and a GitHub PR. Before merging, complete [mandatory local checks](CORE-GOVERNANCE.md), independent acceptance and review for the same candidate. Verify that the full tree contains no brand-specific content, compatibility checks pass and receipts cover every registered scope. Verify Portal, Core, Functions and the extension separately and run smoke tests across the platform, every integrated brand and the extension. Confirm the merge on main, then verify real workflows in the authorized company SIT environment against the corresponding release. Record production deployment separately. Update this guide with lasting changes to direction, ownership, runtime or deployment. See the [foundation boundary](../governance/en-US/foundation-boundary.md) and [delivery policy](../governance/en-US/remote-delivery-policy.md).

The [maintenance standard](../governance/en-US/remote-delivery-policy.md#maintenance) assigns notices and recovery to Portal, maintenance responses to a dedicated Go service, and renewal or migration to an authorized one-time job. Verify implementation per environment.

For admin reporting, map each feature to its trusted producer, scope, metric, Core read endpoint and visible result. Audit events, dispatch attempts, unique business outcomes and runtime health have different units. Verify deduplication, access revocation and missing coverage. The optional business outcome view is disabled by default.
