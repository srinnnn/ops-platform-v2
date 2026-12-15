# 中台发展方向与运行架构 / Platform direction and runtime

[产品方向](#direction) · [业务分工](#domains) · [运行架构](#runtime) · [数据与权限](#data) · [部署](#delivery) · [开发判断](#decisions) · [English](#english)

<a id="direction"></a>
## 1. 中台要解决什么

运营员工从一个工作站进入自己有权使用的品牌和应用，完成工作并找回结果。超级管理员在统一入口维护员工、品牌、应用和授权，查看使用情况与审计记录。新增品牌时，团队应能沿用现有工作站和公共能力，把开发时间花在品牌真正不同的部分。

| 演进方向 | 开发时如何取舍 | 判断是否达到目标 |
| --- | --- | --- |
| 先交付完整业务流程 | 选择一个明确的员工目标，接通输入、处理、结果与历史记录 | 员工能独立完成工作，知道结果在哪、失败后怎么办 |
| 让下一品牌少写代码 | 先查已有应用、配置和契约。字段、模板、规则差异优先留在业务域 | 接入新品牌无需复制身份、授权、派发或文件系统 |
| 把共用能力做稳 | 根据实际消费者补齐公共能力，统一追踪长任务、结果和异常 | 更换执行位置后仍能追溯谁在何时做了什么 |
| 控制运维成本 | 优先复用现有组件，按实际负载、隔离和可用性要求决定是否拆分 | 能说明新增服务解决的瓶颈、成本和回退方法 |

以上是长期方向。各模块启用情况查[变更记录](CHANGELOG.md)和对应环境证据。基础平台可在业务 Functions 未启动时运行，历史业务逐项接入。

<a id="domains"></a>
## 2. 品牌、业务域与应用

**品牌决定工作范围，业务域决定规则归属，应用提供具体操作。** 同一个品牌可使用多个业务域，同一种业务也可服务多个品牌。员工只看到已获授权的范围。品牌启用不自动授予员工权限。

| 业务域 | 负责的业务 | 典型输入与产出 |
| --- | --- | --- |
| P1 数据 | 数据采集、字段映射、报表处理 | 平台数据与品牌口径 → 可核对的数据或报表 |
| P2 素材 | 图片、模板与素材加工 | 商品信息与原始素材 → 可交付的素材 |
| P3 配置 | 业务配置、规则与预览 | 配置内容 → 可预览或供后续引用的版本 |
| P4 复查 | 按业务规则检查实际结果 | 依据与实际数据 → 差异明细和复核结论 |

四个域可以独立使用，编号不代表执行顺序。跨域通过已批准契约引用结果或快照。比如 P4 需要配置依据时，引用明确版本的 P3 快照或任务记录，保留来源，避免后续配置变化改写历史结论。

<a id="runtime"></a>
## 3. 一次业务操作如何运行

下面是逻辑职责图。箭头表示业务协作，具体 HTTP 路由、调用方向和启用条件以模块契约为准。

```mermaid
flowchart TD
  E["运营员工"] --> W["Portal 员工工作站"]
  A["超级管理员"] --> M["Portal 管理中心"]
  W --> C["Core 授权与公共能力"]
  M --> C
  U["公司 UAC"] -->|身份验证| C
  C -->|直接查询或管理| R["状态、结果与审计"]
  C -->|获准的服务端处理| F["Functions 业务模块"]
  C -->|获准的本机处理| D["Windows 员工机"]
  D -->|需要本机登录态| B["业务平台浏览器"]
  B -->|采集结果| D
  D -->|按契约交接| F
  D -->|执行回报| R
  F -->|业务结果| R
  R -->|按权限读回| W
  R -->|管理与追溯| M
```

| 步骤 | 运行方式 |
| --- | --- |
| 登录与选范围 | 公司 UAC 验证身份，Core 匹配预先开通的员工，按品牌、应用、模块、操作和有效期判断权限。Portal 据此显示入口 |
| 发起操作 | 简单查询或管理操作可直接返回。需要后台执行的业务保留任务与输入引用，按契约立即执行或排期 |
| 选择执行位置 | 服务端可完成的计算交给业务服务。依赖员工本机浏览器和业务登录态的部分交给获准设备。混合流程由员工机采集、服务端校验计算 |
| 回传与查看 | 执行方回报进度与产出，Core 协调通用状态和文件访问。员工在工作站读回结果，管理员按权限追溯。通知只辅助提醒 |
| 处理中断 | 保留原任务、执行与回执关联，先核实实际结果。结果未知的写入不能盲目重放。授权、设备在线与业务完成分别判断 |

<a id="data"></a>
## 4. 哪一层负责哪些数据

| 组件 | 责任与边界 | 开发入口 |
| --- | --- | --- |
| Portal | 工作站和管理中心的交互与展示。页面可见性不能替代服务端授权 | [UI 规范](../UI.md) · [Portal 契约](../frontend/docs/API_CONTRACT.md) |
| Core | 统一管理员工、品牌、权限、任务生命周期、排期与派发、文件授权、操作回执和审计。通用状态与品牌业务结论分开保存和核对 | [Core 契约](../backend/docs/API_CONTRACT.md) · [数据库](../backend/docs/DATABASE.md) |
| Functions 与业务模块 | 各域持有自己的业务模型、校验、计算与结果语义。按契约使用公共能力，不能直接修改 Core 权限表 | [业务契约](../functions/docs/API_CONTRACT.md) · [数据边界](DATABASE.md) |
| Windows 员工机 | 本人设备绑定、连接、获准的本机执行与回传。中台身份与业务网站登录态分开，业务登录态保留在本机 | [客户端说明](../employee-agent/README.md) |

追踪一项工作时，先确定员工、品牌、应用与操作，再关联任务、各次执行、输入和结果文件、回执与审计。数据库结构按[迁移规则](../governance/zh-CN/migration.md)逐步升级。仓库只保留脱敏说明和证据引用。

<a id="delivery"></a>
## 5. 源码如何变成运行系统

GitHub 单仓统一管理源码、契约和规则。Portal、Core、Functions 按依赖分别构建和验证，Windows 客户端独立打包。业务域数量不决定部署实例数量。

| GitHub 来源 | 交付目标 | 如何确认运行版本 |
| --- | --- | --- |
| frontend/ | 公司 ops-portal | 公司提交、BEE 构建、镜像与实际副本 |
| backend/ | 公司 ops-core | 同上，另核对数据库迁移兼容性 |
| functions/ | 公司 ops-p1-data | 另核对实际启用的业务域、入口和依赖 |
| employee-agent/ | Windows 安装包 | 源码、安装包摘要、协议和本机运行版本 |

开发从最新 main 派生，通过 PR 集成。按[交付规范](../governance/zh-CN/remote-delivery-policy.md)逐文件同步获准组件，保留公司配置。区分代码合入、SIT 验证和生产发布。具体构建号、版本、进度及事故记录放在对应交付记录中。

<a id="decisions"></a>
## 6. 新需求怎么落位

1. **先确定员工要得到什么。** 查找已有入口和相近应用，确定品牌、业务域、输入和最终产出。
2. **先找变化最小的位置。** 仅字段或模板不同就优先配置。算法和平台适配归业务域。界面交互归 Portal。多个业务复用的身份、文件或执行能力先查 Core。
3. **按实际依赖选择执行位置。** 说明谁负责授权、谁处理业务、谁保存结果、谁能读回。无需浏览器的工作不强制经过员工机。
4. **把结论留在仓库。** 在[原有任务卡](templates/MODULE_DELIVERY.md)记录选择和证据。长期方向、组件职责、运行链路或部署边界变化时，同一 PR 更新本页和受影响契约。临时计划、单项故障和当天进度留在任务记录、Issue 或 PR。

本页汇总[基础边界](../governance/zh-CN/foundation-boundary.md)和[规则索引](../RULES-INDEX.md)中的决定。遇到差异，核对已批准 ADR、版本化契约和实际实现，记录偏差。方向性描述不授予发布或数据操作权限。

<a id="english"></a>
## English overview

One employee workspace serves authorized brands and applications. Superadmins manage access and trace operations. Deliver one complete workflow first, then reuse proven capabilities for the next brand. Keep infrastructure proportional to measured needs.

P1 data, P2 assets, P3 configuration and P4 review are independent business domains. Exchange versioned outputs through approved contracts. Portal owns interaction. Core owns identity binding, authorization, scheduling, task state, file access, receipts and audit. Business modules own domain rules. Use a bound Windows device for authorized work requiring a local browser session. Server-side processing can run independently or complete a hybrid flow.

The monorepo feeds separate Portal, Core and Functions builds and a Windows installer. Verify deployed versions independently of main. Update this guide with lasting changes to direction, ownership, runtime or deployment. Keep incident details and progress in task records. See the [foundation boundary](../governance/en-US/foundation-boundary.md) and [delivery policy](../governance/en-US/remote-delivery-policy.md).
