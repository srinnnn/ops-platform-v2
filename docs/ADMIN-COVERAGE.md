# 管理中心接入清单与开发进度 / Admin coverage and delivery status

P1 旧日报来源已停止轮询。旧登记仍存在时，当前看板也不展示其标识或取数。其他来源可单独展示，缺少任一来源时合计为空。历史执行耗时与当前可用性分开核验。见[后端契约](../backend/docs/API_CONTRACT.md#已退役的日报工作台)。

P4 六个业务工具目录按固定版本保留原件。公共版本只核对通用入口、权限和禁止误派发。现有业务指标、商户操作和专项结果须在对应版本另验。见[构建及核对范围](../functions/delivery/p4/README.md)。

**公共工作站候选**　通用工作台保留授权目录、任务、计划和反馈。旧版专项页面不参与当前前端打包，下面的专项记录仅供追溯。真实业务另验。

**当前工作分支**　公共插件 0.2.8 只支持中台连接、登记、心跳和版本核对。[验收范围](../.srin/tasks/platform-plugin-sdk/REQUIREMENTS.md)与[本地接入](../sdk/README.md)列出验证内容。以下版本记录属于历史快照。未向公司环境分发公共插件。

**2026-12-22 RAPIDO 中台源码候选**　[员工插件](https://github.com/srinnnn/ops-platform-v2/blob/f749b074ef8bfd0e1e9fb4386fefcdc2c4ece3ee/frontend/anf-extension/extension/manifest.json)源码版本 0.2.6。常规促销的确认、读取、领取和回传可查 [Core 审计](../backend/docs/API_CONTRACT.md#rapido-platform)，未纳入通用派发或业务结果统计。优惠券沿用原复查任务，按最新人工修订核对归档和停止回执。未部署，Portal 分发、实店采集及管理中心读回待核实。

The RAPIDO source candidate targets extension 0.2.6. Promotion audit events are separate from dispatch and outcome metrics. Coupons retain their original review tasks. Deployment, downloads and live reporting remain unverified.

**2026-12-22 BAPE 店铺 22 源码候选**　沿用原任务、归档、通知和统计。浏览器插件候选包 0.2.7，摘要前缀 098c26ed7cd5。核价前分别核对中台连接、本机登记和智慧商城权限，连接恢复后仍需本人确认导出。尚未发布，实店核价、统计与通知待同版本验收。

**2026-12-20 数据字典门户候选**　[标准演示](design/README.md)展示各平台最新资料的收录条数和按平台字段编号去重后的数量。品牌设置只演示本页操作，不写入品牌，不计入使用量。原只读接口、历史口径和既有统计缺口保持不变。以下为历史核查。

**核查日期 2026-12-15** · [源码基线 a4ec6e4](https://github.com/srinnnn/ops-platform-v2/tree/a4ec6e4763e5f5082923a14f404b9569142d57c2) · [长期架构与接入要求](PLATFORM.md#observability) · [变更记录](CHANGELOG.md)

本次对照 GitHub 主线中的业务入口、事件写入、Core 读取与 Portal 消费代码。范围为下列功能路径，未连接公司 SIT、实际数据库或员工机。**代码缺口**表示指出的路径未覆盖或字段不一致。**待核**表示需要配置、样本或真实页面证据。**有写入**只证明存在对应事件。未把单个接口、测试夹具或历史模块视为全链验收。

<a id="progress"></a>
## 当前进度

2026-12-16 的 #57 源码候选新增 AF、HCO、BAPE 原执行的占用核实。管理中心支持按本页店铺、任务、电脑尾号及占用状态筛选。人工取消、人工解锁和自动释放分别统计。历史任务无法证实电脑绑定时不开放解锁。待上海 SIT 原机验收。下列版本核查保留原日期。

| 对象 | 当前可确认 | 仍需核对 |
| --- | --- | --- |
| 基础建设 | [A1–A24](../governance/foundation-baseline.json) 为 2026-12-07 第一阶段验收，含 0.2.0 基础连接 | 不能据此推算整体进度 |
| 旧 Windows 客户端 | [源码版本 0.3.1](https://github.com/srinnnn/ops-platform-v2/blob/fc15c10c379ba019dc12e81c402e7c974643fed0/employee-agent/version.py) 和[配套说明](https://github.com/srinnnn/ops-platform-v2/blob/fc15c10c379ba019dc12e81c402e7c974643fed0/employee-agent/README.md)保留在历史提交 | 旧客户端已从公共候选移出。历史记录不证明已安装或已发布 |
| Portal 分发 | 当前[下载入口](../frontend/frontend/src/downloads/EmployeeClientDownload.tsx)只提供浏览器公共插件。原[安装包读取](https://github.com/srinnnn/ops-platform-v2/blob/fc15c10c379ba019dc12e81c402e7c974643fed0/frontend/frontend/src/downloads/employeeClientRelease.ts)、[构建校验](https://github.com/srinnnn/ops-platform-v2/blob/fc15c10c379ba019dc12e81c402e7c974643fed0/frontend/tools/verify-employee-client.py)和[旧版测试](https://github.com/srinnnn/ops-platform-v2/blob/fc15c10c379ba019dc12e81c402e7c974643fed0/frontend/frontend/src/downloads/employeeClientRelease.test.tsx)按原版本核对 | 核实唯一下载地址、插件摘要和旧安装地址拒绝访问。页面显示不能证明已安装 |
| 业务开发 | [#37](https://github.com/srinnnn/ops-platform-v2/pull/37) 授权与监控交互、[#39](https://github.com/srinnnn/ops-platform-v2/pull/39) 指定电脑后台领取与定时提醒、[#40](https://github.com/srinnnn/ops-platform-v2/pull/40) 架构指引均已合入 | [历史候选清单](https://github.com/srinnnn/ops-platform-v2/blob/7306631645d973796cc2326f08043a47438cc8da/governance/af-hco-candidate.json) 发布状态 PENDING。无本次现场发布证据 |
| 后续调度升级 | 主线可查排期、执行和设备领取 | 多任务并行与异常自动接续未取得独立验收记录，不能按计划计为已交付 |

<a id="gaps"></a>
## 优先整改清单

以下优先级按可能影响统计正确性和用户使用的程度建议。每项均可独立复核。

| 优先级 | 已定位问题 | 影响及验收办法 |
| --- | --- | --- |
| 高 | [启动批准、轮询](../backend/internal/core/review_starts.go)及[会话批准、兑换](../backend/internal/core/review_sessions.go)四处将 g.TaskID 传给 [audit 的应用参数](../backend/internal/core/core.go) | 应用筛选漏数、同一应用按任务拆散。用两个不同任务验证 application_id 为真实应用，task_id 单独关联。历史记录单列评估 |
| 高 | [通用自动化](../backend/internal/core/automation.go)的提交、取消、续租、事件和收尾等路径应用字段为空。[工作区执行](../backend/internal/core/workspace_service_execution.go)另有带应用的路径 | 分路径核对可归属的执行事件。全局资源操作保持全局，禁止猜测历史归属 |
| 高 | [复查选择器](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/frontend/frontend/src/admin/ReviewCollections.tsx)列出 BAPE、Rapido、Columbia 和 Rituals，且同时要求列表和汇总。[Core](../backend/internal/core/review_collection_read.go)为 AF/HCO 单列列表、详情分支，通用汇总增加按授权登记的 Rituals | AF/HCO 在此组件缺少一致的选择及汇总链。按两个品牌分别核对列表、详情、分页与汇总，不能只加下拉选项 |
| 高 | [实时任务概览](../backend/internal/core/task_dashboard.go)和[前端](../frontend/frontend/src/admin/TaskSummary.tsx)仅定义 P1、P4 试点来源 | P2、P3 无此概览来源，P1、P4 也仅限配置范围。按模块显示覆盖范围，未接入不填 0 |
| 中 | [使用统计](../backend/internal/core/auditing.go)按分类、员工、品牌、应用、状态分组，未按动作、模块或日期细分 | 同一应用内不同功能无法从此接口分别计数。用同应用两个动作验证明细与聚合，避免把多次心跳或轮询当作多次使用 |
| 中 | [定时复查](../backend/internal/core/review_schedules.go)创建复用派发，取消、阻断和到期状态转换未见逐次专属审计 | 逐次验证操作者或系统来源、计划编号、结果及失败原因，区别普通执行取消 |
| 中 | [字典浏览](../backend/internal/core/platform_dictionary.go)与[公共插件下载](../frontend/frontend/src/downloads/EmployeeClientDownload.tsx)未见专属使用事件 | 若需统计，定义一次有效查询或下载的证据。浏览器点击不能证明安装成功 |
| 中 | [P4 结果事件](../functions/p4/audit.py)把业务结论 FAIL 映射到 failed，duration_ms 固定为 0 | 复查发现差异与程序异常会混入同一失败统计。分别验证正常有差异、执行失败和未知；耗时另取实测回执 |

<a id="features"></a>
## 各功能日志与统计覆盖

[审计写入](../backend/internal/core/core.go)的通用 audit 默认归 MANAGEMENT，受信服务经 [POST /audit-events](../backend/internal/core/auditing.go) 写 BUSINESS。[审计汇总](../backend/internal/core/audit_dashboard.go)只取这两类，活跃业务员工另有可信来源限制。[使用统计](../frontend/frontend/src/admin/AdminPage.tsx)读取事件分组。**有操作记录不等于有业务完成数。**

| 功能 | 日志证据 | 管理中心统计与待补项 |
| --- | --- | --- |
| UAC 登录与账号绑定 | [成功登录](../backend/internal/core/oidc.go)记 AUTHENTICATION，[域账号](../backend/internal/core/uac_domain_account.go)有注册和撤销 | 登录不纳入业务与管理日汇总。失败登录、登出覆盖待核 |
| 员工、超管、角色、成员、授权、应用开通 | [创建、修改、授权及撤销](../backend/internal/core/management.go)有写入 | 权限变更只统计明确列出的成功动作。批量操作按逐项记录核对 |
| 品牌主数据、应用目录 | [品牌](../backend/internal/core/brand_master.go)和[应用](../backend/internal/core/management.go)有管理写入 | 可查变更。目录浏览、应用打开次数没有从这些写入获得 |
| 员工反馈与管理回复 | [创建、更新](../backend/internal/core/employee_feedback.go)有写入 | 事件可分组，独立回复时长和解决率待核 |
| 腾讯有数平台字典、品牌字典 | [平台页](../frontend/frontend/src/admin/PlatformDictionary.tsx)调用只读目录；[旧字典导入、发布](../backend/internal/core/field_dictionary_store.go)有全局事件 | 不能用旧发布记录证明平台字段查询或品牌独立映射使用量 |
| 设备绑定、员工机 | [批准、兑换](../backend/internal/core/employee_device_bindings.go)有记录 | 在线状态与业务使用量分开。安装、升级与活跃版本分布待核 |
| 工作流模板、任务改名 | [模板创建、归档](../backend/internal/core/workflow_templates.go)与[改名](../backend/internal/core/execution_display_names.go)有写入 | 模板被实际套用的频次待核 |
| 文件、归档、工具包 | [上传](../backend/internal/core/file_upload.go)、[文件下载](../backend/internal/core/files.go)、[品牌工具包](../backend/internal/core/brand_toolkits.go)有记录 | 按文件事件统计，不能外推静态安装包、任务完成数或本机保存成功 |
| 定时提醒、飞书结果通知 | [创建、取消、投递](../backend/internal/core/task_notifications.go)有记录 | 本地候选已接入五品牌投递历史、重试及员工关联审计，任务详情逐条读回。飞书接收不证明已读，真实通讯录和送达待另行授权验证 |
| 任务派发、执行、回执 | [派发统计](../backend/internal/core/platform_tasks.go)、[执行](../backend/internal/core/automation.go)和[回执页](../frontend/frontend/src/admin/OperationReceiptsPage.tsx)已有代码 | 同一任务重复派发可产生多条执行。按应用归属见上表，终态另查 |
| 数仓 | [数据集、授权、查询、写入及回读](../backend/internal/core/warehouse.go)有记录 | 不能据此证明真实数仓已启用或有日常使用 |
| P1 碧柔、AF/HCO 日报 | [报表完成及补发](../functions/p1_platform/core_work.py)、[试点网关](../functions/p1_platform/gateway.py)、[规则发布](../backend/internal/core/biore_report_rules.go)有代码 | 按应用核实调用和失败事件。[耗时](../backend/internal/core/execution_timing.go)由有效工作区样本决定，不能外推到所有报表 |
| P2 素材、图片命名及加工 | [图片工具](../functions/p2-image/backend/image_naming_ui/server.py)生成本地 audit.csv | 本地文件不能证明 Core 收到业务事件。未在该路径证实批次成功、失败及产物数量进入管理中心 |
| P3 配置预览、排序采集 | [公共预览](../functions/p3/api.py)无项目登记，健康检查不计业务量，[排序采集](../backend/internal/core/sort_collection.go)有分阶段写入 | 采集记录不覆盖预览、保存或发布。按实际开放操作核验 |
| RAPIDO 常规促销（中台候选） | [中台标准及报告](../backend/docs/API_CONTRACT.md#rapido-platform)按本人、场次、版本和读取任务留存 | 分开核对目录读取、单场复查和版本确认。审计的成功回执不计入复查通过数 |
| RAPIDO 常规促销（本机） | [本机文件比对](RAPIDO_PROMOTION_REVIEW_PLAN.md#standard-workbench)在本机 SQLite 保存操作人员确认的标准版本，P4 在内存中对照本场快照。[本地模拟](https://github.com/srinnnn/ops-platform-v2/blob/bf8927f8fe72a16fd1b1b549c8dee833def3c327/functions/p3/docs/API_CONTRACT.md#rapido-simulation)在临时 Core 中记录确认和审计，模拟配置及复查历史仅本次运行可查。[独立只读报告](RAPIDO_PROMOTION_REVIEW_PLAN.md#observation)仅读取本机汇总 | 文件确认和自动比对不创建平台任务，不产生正式审批记录。以上本机操作均未接入管理统计，不计入配置或复查成功数 |
| P4 AF、HCO | [独立读取](../backend/internal/core/af_review_collection_read.go)已有列表、详情和执行来源 | 两品牌分别验证应用归属和管理端汇总，不能套用三品牌返回结构 |
| P4 BAPE | [建批](../backend/internal/core/bape_price_workspace.go)有记录，[复查管理端](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/frontend/frontend/src/admin/ReviewCollections.tsx)有入口 | 按店铺核实采集、计算、归档与业务终态去重 |
| P4 Rapido | [登记范围和读取](../backend/internal/core/review_collection_read.go)有路径 | 核对停止、继续及不同操作的结果事件，确认范围授权 |
| P4 Columbia | [工作区与试点读取](../backend/internal/core/review_collection_read.go)有路径 | 员工机、服务端分别核对，重试不得重复计入业务完成 |
| P4 Rituals 新品核价（候选） | [员工与管理端共用核验](../backend/internal/core/rituals_review_receipt.go)。分开统计一致、差异、资料不完整和待核对。耗时读自任务记录 | 执行完成、原件和报告归档、停止证明对应同一任务后才显示结论。待核实双渠道店铺和公司环境回执 |
| P4 其他历史工具 | [运行时](https://github.com/srinnnn/ops-platform-v2/blob/e8c03c406fa2876a7372b31d23b0d8633e76ccf5/functions/p4/runtime.py)存在 publish_result 调用 | 不能由公共函数推断每个品牌都已调用。按实际启用入口核对事件回执 |

<a id="environment"></a>
## 需要现场核实的数据源

以下接口有读取实现。本次没有读取实际配置、数据库或页面数据，不能直接认定为空或已接通。

| 管理指标 | 数据来源和核验重点 |
| --- | --- |
| 完成率、品牌结果、业务趋势 | [业务终态](../backend/internal/core/business_outcomes.go)依赖 ops_business_outcome_snapshots。按日、品牌、应用和 ALL 去重范围核对，缺失日期不补零 |
| 活跃员工 | [员工活动](../backend/internal/core/employee_activity.go)读 ops_employee_activity_snapshots，分别验证品牌内与跨品牌去重 |
| 业务异常、四域覆盖 | [异常](../backend/internal/core/business_exceptions.go)读 ops_business_exception_snapshots，[域观测](../backend/internal/core/domain_observations.go)读 ops_domain_observation_snapshots |
| 工时与效率 | [人工基线](../backend/internal/core/human_effort.go)读 ops_human_effort_samples，另外检查机器执行与交付耗时，缺少基线不能推算节省工时 |
| 系统监控 | [运行指标](../backend/internal/core/runtime_metrics.go)与[告警](../backend/internal/core/runtime_alerts.go)依赖 API、数据库查询、基础设施和告警快照。网关、NAS、日志、调度器分别核验 |

每个已启用应用选一条已脱敏成功记录、一条失败或未知记录，核对事件标识、员工、品牌、应用、任务和时间，再对照管理 API 与页面。验证重复事件不增量、撤权后清空、未接入不显示为零。只记录脱敏证据与版本，不为核查重放真实业务。

### English summary

Source review only. The portal candidate offers the browser extension only. Windows installer checks remain in the original revision. Review audit calls pass task IDs into the application field. The shared review selector includes a fourth candidate for Rituals, and live task summaries cover configured P1/P4 pilots. Business outcomes, employee activity, exceptions, efficiency and infrastructure require independent environment evidence. The Rituals candidate has not been deployed.

<a id="anf-extension"></a>
## AF / HCO 活动复查插件

| 交付项 | 本次状态和证据 |
| --- | --- |
| 源码与打包 | [员工数字工作站 0.2.0 的历史说明](https://github.com/srinnnn/ops-platform-v2/blob/d40c385281b458f22d8ce1d62523c4115f6ddb96/frontend/anf-extension/README.md)记录过候选包 `AF-HCO-SIT-0.2.0-d9ccddea7798.zip`。当前下载页仅分发公共插件候选。运行 `python frontend/tools/package-review-extension.py --check` 核对公共包、版本和下载摘要 |
| 分发与实机 | 本机 Chrome 已加载 0.2.0，两个中台页面均返回该版本，13 个文件与候选包一致。尚未核实新版线上下载、关闭建单页后继续执行及两品牌结果读回 |
| 任务与结果 | [P4 复查工作台](../frontend/frontend/src/workspace/TaskLaunch.tsx)与[执行记录](../frontend/frontend/src/workspace/PlatformDispatches.tsx)按本人品牌和应用权限展示同一组[活动复查记录](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/frontend/frontend/src/workspace/AnfJobHistory.tsx)。按原任务核对商品差异、时间重叠、共同商品、展示标签和采集核验耗时。标签有效期与优惠叠加待确认 |
| 管理统计 | 插件记录来自 P4 的 `anf/browser-comparisons`，独立于员工机派发。未接入管理中心正式复查统计，不派发员工机、不发送通知。展示耗时不含排队、上传和服务端处理时间 |

### 历史范围

AF/HCO 浏览器商品核对仅供上海 SIT 个人验证。沿用本人已核验的原表，0.1.1 支持在品牌复查工作台查看商品核对任务、进度及差异。旧版即时预览不补录。不派发员工机，不发送通知，不计入正式复查统计。
