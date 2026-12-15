# 管理中心接入清单与开发进度 / Admin coverage and delivery status

**核查日期 2026-12-15** · [源码基线 966dbd5](https://github.com/srinnnn/ops-platform-v2/tree/966dbd53be907ba8943900b83a1590c37eae7819) · [长期架构与接入要求](PLATFORM.md#observability) · [变更记录](CHANGELOG.md)

本表按固定提交核对业务入口、事件写入、Core 读取与 Portal 消费代码。范围为下列功能路径，未连接公司 SIT、实际数据库或员工机。**代码缺口**表示指出的路径未覆盖或字段不一致。**待核**表示需要配置、样本或真实页面证据。**有写入**只证明存在对应事件。未把单个接口、测试夹具或历史模块视为全链验收。

<a id="progress"></a>
## 本次开发范围

管理中心分支以主线 fd3c1f0 重新整合，原覆盖表保留 966dbd5 的历史记录。Rituals 按独立应用读取，核验不完整和业务差异分列。五品牌通知授权范围不变。设备绑定详情显示兑换时上报的版本，历史缺失显示未记录，不能据此推断当前安装版本。

## 固定基线进度

| 对象 | 当前可确认 | 仍需核对 |
| --- | --- | --- |
| 基础建设 | [A1–A24](../governance/foundation-baseline.json) 为 2026-12-07 第一阶段验收，含 0.2.0 基础连接 | 不能据此推算整体进度 |
| 员工机 | 负责人确认安装包 0.3.1，[version.py](../employee-agent/version.py) 同为 0.3.1。[客户端说明](../employee-agent/README.md) 保留已登记的五品牌，增加 Rituals 源码候选 | 制品摘要、安装后回读和 SIT 覆盖未在本次实测 |
| Portal 分发 | [下载解析](../frontend/frontend/src/downloads/employeeClientRelease.ts)、[构建校验](../frontend/tools/verify-employee-client.py)和[测试](../frontend/frontend/src/downloads/employeeClientRelease.test.tsx)已在本候选固定 0.3.1 历史制品 | 该制品不能证明后续 Rituals 等功能已打包。须核对实际分发、安装与设备回读 |
| 业务开发 | [#37](https://github.com/srinnnn/ops-platform-v2/pull/37) 授权与监控交互、[#39](https://github.com/srinnnn/ops-platform-v2/pull/39) 指定电脑后台领取与定时提醒、[#40](https://github.com/srinnnn/ops-platform-v2/pull/40) 架构指引均已合入 | [AF/HCO 候选清单](../governance/af-hco-candidate.json) 发布状态 PENDING。无本次现场发布证据 |
| 后续调度升级 | 主线可查排期、执行和设备领取 | 多任务并行与异常自动接续未取得独立验收记录，不能按计划计为已交付 |

<a id="gaps"></a>
## 优先整改清单

以下优先级按可能影响统计正确性和用户使用的程度建议。每项均可独立复核。

| 优先级 | 已定位问题 | 影响及验收办法 |
| --- | --- | --- |
| 高 | [启动批准、轮询](../backend/internal/core/review_starts.go)及[会话批准、兑换](../backend/internal/core/review_sessions.go)四处将 g.TaskID 传给 [audit 的应用参数](../backend/internal/core/core.go) | 应用筛选漏数、同一应用按任务拆散。用两个不同任务验证 application_id 为真实应用，task_id 单独关联。历史记录单列评估 |
| 高 | [通用自动化](../backend/internal/core/automation.go)的提交、取消、续租、事件和收尾等路径应用字段为空。[工作区执行](../backend/internal/core/workspace_service_execution.go)另有带应用的路径 | 分路径核对可归属的执行事件。全局资源操作保持全局，禁止猜测历史归属 |
| 高 | [复查选择器](../frontend/frontend/src/admin/ReviewCollections.tsx)列出 BAPE、Rapido、Columbia 和 Rituals，且同时要求列表和汇总。[Core](../backend/internal/core/review_collection_read.go)为 AF/HCO 单列列表、详情分支，通用汇总增加按授权登记的 Rituals | AF/HCO 在此组件缺少一致的选择及汇总链。按两个品牌分别核对列表、详情、分页与汇总，不能只加下拉选项 |
| 高 | [实时任务概览](../backend/internal/core/task_dashboard.go)和[前端](../frontend/frontend/src/admin/TaskSummary.tsx)仅定义 P1、P4 试点来源 | P2、P3 无此概览来源，P1、P4 也仅限配置范围。按模块显示覆盖范围，未接入不填 0 |
| 中 | [使用统计](../backend/internal/core/auditing.go)按分类、员工、品牌、应用、状态分组，未按动作、模块或日期细分 | 同一应用内不同功能无法从此接口分别计数。用同应用两个动作验证明细与聚合，避免把多次心跳或轮询当作多次使用 |
| 中 | [定时复查](../backend/internal/core/review_schedules.go)创建复用派发，取消、阻断和到期状态转换未见逐次专属审计 | 逐次验证操作者或系统来源、计划编号、结果及失败原因，区别普通执行取消 |
| 中 | [字典浏览](../backend/internal/core/platform_dictionary.go)与[员工机静态下载](../frontend/frontend/src/downloads/EmployeeClientDownload.tsx)未见专属使用事件 | 若需统计，定义一次有效查询或下载的证据。浏览器点击不能证明安装成功 |
| 中 | [P4 结果事件](../functions/p4/audit.py)把业务结论 FAIL 映射到 failed，duration_ms 固定为 0 | 复查发现差异与程序异常会混入同一失败统计。分别验证正常有差异、执行失败和未知；耗时另取实测回执 |

<a id="features"></a>
## 各功能日志与统计覆盖

[审计写入](../backend/internal/core/core.go)的通用 audit 默认归 MANAGEMENT，受信服务经 [POST /audit-events](../backend/internal/core/auditing.go) 写 BUSINESS。[审计汇总](../backend/internal/core/audit_dashboard.go)只取这两类，活跃业务员工另有可信来源限制。[使用统计](../frontend/frontend/src/admin/AdminPage.tsx)读取事件分组。**有操作记录不等于有业务完成数。**

各行固定源码 SHA `966dbd5` 均指 `966dbd53be907ba8943900b83a1590c37eae7819`。测试证据列给出基线测试文件，供按范围复查。无后缀名称对应 `backend/internal/core/<名称>_test.go`，UI 对应 `frontend/frontend/src/admin/<名称>.test.tsx`（下载测试在 downloads），Python 文件在 functions 相应模块。这里只定位相关用例，不表示用例已执行或覆盖整行。真实 SIT 全部 **NOT RUN**，不得据此放行构建或发布。

### 从操作记录追到管理页面

- **事件与更新频率**。管理操作在相应写入路径记录，业务服务按结果上报，补发仍按来源与事件编号去重。Core 存储于 `audit_events`。成功操作、失败、取消和部分完成分别核对，带上员工、品牌、模块、应用、任务及关联编号。未见事件的路径不得按默认成功补数。
- **Core 查询**。下文接口省略 `/api/core/v1`。管理查询按有效管理员权限核验。`/audit-events` 按发生时间倒序分页，时间范围左闭右开。`/statistics/usage` 按分类、员工、品牌、应用及状态分组。Portal 的 AdminPage 取明细和使用统计，AuditDashboard 读取 `/statistics/audit-summary`。查询时计算，刷新页面不会补写缺失事件。
- **日汇总**。按上海自然日核对。权限计数只取成功的 employee.superadmin.update、role.create、role.update、membership.update、grant.create、grant.revoke、brand.application.update。可信业务人数须开启 VerifiedBusinessActors，并按 ops-p1-data、ops-p2-image、ops-p3-config、ops-p4-review 的业务事件去重非空员工编号。这个人数与品牌活动快照须分别核实。
- **任务与耗时**。派发时生成执行记录，`/admin/platform-task-summary` 按创建日统计。执行和交付各取有效工作区回执，按各自完成日进入 `/admin/execution-timing`。复查列表、按任务查看详情以及汇总通过 `/admin/review-collections`、其任务子路径和 `/summary` 分别读取。仅凭任务入队、结果上报或文件上传不能确认全部步骤完成。
- **服务摘要**。`/statistics/task-summary` 只向配置范围查询 P1 的 `/api/p1/v1/task-metrics/summary` 和 P4 的 `/api/p4/v1/task-metrics/summary`。须核服务实际提供范围与采样时刻。五分钟是新鲜度上限，生成频率待核。员工任务证据与通知目录分别受 employee_task_evidence_view 和 task_notification_directory_view 控制，属于辅助来源，不计入下方九个视图。

### 身份、管理、入口与文件

| 功能名称 | 品牌 | 日志状态 | 统计状态 | 数据来源 | 管理中心展示位置 | 测试证据 | 真实SIT状态 | 剩余缺口 | 固定源码SHA |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 统一登录 | 全局 | 成功记 AUTHENTICATION | 仅事件，排除管理与业务日汇总 | oidc 登录成功 | 操作审计 | oidc | NOT RUN | 失败、退出需另核 | 966dbd5 |
| 域账号注册及撤销 | 全局 | 管理事件 | 事件分组 | uac_domain_account 变更 | 员工管理、操作审计 | uac_domain_account | NOT RUN | 不能推断登录频率 | 966dbd5 |
| 员工资料和超管变更 | 全局 | 有写入 | 超管变更计权限动作 | management 员工记录 | 员工管理、操作审计 | management | NOT RUN | 区分新增、停用与权限变更 | 966dbd5 |
| 角色创建及修改 | 全局 | 有写入 | 计权限动作 | management 角色记录 | 角色、操作审计 | management | NOT RUN | 核授权生效范围 | 966dbd5 |
| 品牌成员维护 | 所选品牌 | 有写入 | 计权限动作 | management 成员记录 | 员工管理、操作审计 | UI EmployeeMemberships | NOT RUN | 成员身份不代表有应用权限 | 966dbd5 |
| 员工授权、撤销及批量核对 | 所选品牌 | 逐项写入 | 按成功授权动作计数 | management 授权及操作回执 | 员工授权、操作审计 | grant_validity、operation_receipt_unknown | NOT RUN | 预检、冲突、待确认不能计成功 | 966dbd5 |
| 品牌建档、资料变更 | 所选品牌 | 管理事件 | 事件分组 | brand_master 品牌记录 | 品牌、操作审计 | brand_master | NOT RUN | 核别名与停用历史 | 966dbd5 |
| 应用目录维护 | 全局 | 有写入 | 事件分组 | management 应用记录 | 应用、操作审计 | management_read | NOT RUN | 目录浏览和实际使用无对应计数 | 966dbd5 |
| 品牌开通或关闭应用 | 所选品牌 | 有写入 | 计权限动作 | management 品牌应用关系 | 品牌、操作审计 | management | NOT RUN | 开通次数不代表启动次数 | 966dbd5 |
| 员工反馈、处理和回复 | 按反馈范围 | 创建、更新有写入 | 事件分组 | employee_feedback 写 employee_feedbacks | 问题处理、操作审计 | employee_feedback_status | NOT RUN | 解决率和回复时长待核 | 966dbd5 |
| 腾讯有数平台目录、版本、导出 | 平台 | 未证查询审计 | 无独立浏览量 | platform_dictionary 按请求读取目录 | 数据字典 | platform_dictionary、platform_dictionary_export | NOT RUN | 导出与浏览分别核实 | 966dbd5 |
| 旧字段目录导入、发布 | 平台 | 全局事件 | 事件分组 | field_dictionary_store 版本记录 | 操作审计 | field_dictionary_store | NOT RUN | 不能映射成品牌使用量 | 966dbd5 |
| 品牌字段独立映射及复制 | 所选品牌 | 未证 | 未证 | 无已核独立读写链 | 数据字典未证此功能 | platform_dictionary 仅覆盖平台 | NOT RUN | 不能把旧目录当新映射 | 966dbd5 |
| 设备批准、兑换、在线接收 | 本人设备 | 批准、兑换有记录 | 状态查询，非安装统计 | employee_device_bindings 绑定及心跳更新 | 操作审计，在线设备由员工端读取 | employee_device_bindings | NOT RUN | 在线、已绑定、版本分布分开核 | 966dbd5 |
| 安装包下载、升级及版本 | 跨品牌 | 静态下载未见专属事件 | 无已核安装量 | employeeClientRelease 静态清单，未证入库 | 员工下载页，管理端未证 | UI employeeClientRelease | NOT RUN | 按真实制品摘要及安装回读核对 | 966dbd5 |
| 工作流模板创建、归档和预设 | 按授权范围 | 模板变更有写入 | 事件分组 | workflow_templates 更新模板 | 操作审计 | workflow_templates、workflow_template_presets | NOT RUN | 实际套用频次待核 | 966dbd5 |
| 执行任务改名 | 原任务品牌 | 有写入 | 事件分组 | execution_display_names 显示名变更 | 操作审计 | execution_display_names | NOT RUN | 改名不可新增派发 | 966dbd5 |
| 文件上传与下载 | 按文件归属 | 有文件事件 | 事件分组 | file_upload、files 记录文件与访问 | 文件访问、操作审计 | file_upload_http、files | NOT RUN | 分段请求与完整下载需去重 | 966dbd5 |
| 原表、结果和证据归档 | 按任务归属 | 存储回执 | 按文件核验 | service_archive、task_workspace 文件关联 | 文件访问，任务侧查回执 | service_archive、task_workspace_files | NOT RUN | 输入已验不代表结果已验 | 966dbd5 |
| 品牌工具包分发 | 所选品牌 | 有记录 | 事件分组 | brand_toolkits 文件访问 | 文件访问、操作审计 | brand_toolkits | NOT RUN | 下载不证明运行 | 966dbd5 |
| 受控数仓数据集与授权 | 数据集范围 | 有写入 | 事件分组 | warehouse 数据集、授权 | 受控数仓、操作审计 | warehouse | NOT RUN | 现场启用和授权有效性待核 | 966dbd5 |
| 数仓查询、写入与回读 | 数据集范围 | 有写入 | 事件分组 | warehouse 请求及回读 | 受控数仓、操作审计 | warehouse | NOT RUN | 受理、成功落库和读取需分验 | 966dbd5 |

### 调度、执行、通知与证据

| 功能名称 | 品牌 | 日志状态 | 统计状态 | 数据来源 | 管理中心展示位置 | 测试证据 | 真实SIT状态 | 剩余缺口 | 固定源码SHA |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 任务创建与派发 | 按应用及品牌 | 执行记录 | 按创建日计执行 | platform_tasks 读取执行 | 综合驾驶舱、品牌运营分析、业务运行分析 | platform_tasks | NOT RUN | 重新派发可增加执行，不能当完成 | 966dbd5 |
| 自动化提交、取消、领取、续租及收尾 | 按执行归属 | 部分应用为空 | 事件分组不完整 | automation 更新执行、锁及租约 | 自动化资源、操作审计 | automation | NOT RUN | 空应用及心跳重复计数 | 966dbd5 |
| 工作区绑定与服务执行 | 按任务归属 | 有带应用路径 | 仅有效样本可算耗时 | task_binding、workspace_service_execution 更新工作区 | 操作审计、效率分析 | task_binding、workspace_service_execution_base | NOT RUN | 逐应用核绑定与回执 | 966dbd5 |
| 员工任务证据 | 按任务归属 | 只读投影 | 无独立完成数 | platform_task_detail 读 public.ops_employee_task_evidence | 员工任务详情，未证管理汇总 | platform_task_detail | NOT RUN | 外部生产方和频率待核 | 966dbd5 |
| 管理操作回执与未知结果核对 | 按操作范围 | 回执记录 | 非业务结果 | OperationGuard 发起操作，Core 保存回执 | 操作回执 | operation_receipt_read、UI OperationReceiptsPage | NOT RUN | 待确认需核原笔，禁止重复计数 | 966dbd5 |
| 即时及定时复查 | AF、HCO | 创建复用派发 | 排期投影 | review_schedules 创建、取消、到期派发 | 派发统计、操作审计仅部分覆盖 | review_schedules、platform_tasks_schedule_projection | NOT RUN | 取消、阻断、到期缺独立审计 | 966dbd5 |
| 指定电脑启动与轮询 | AF、HCO | 应用误填任务号 | 归属错误 | review_starts 写启动批准及轮询事件 | 操作审计、使用统计 | review_starts_base | NOT RUN | 核任务号与应用各自归属 | 966dbd5 |
| 会话授权与兑换 | AF、HCO | 应用误填任务号 | 归属错误 | review_sessions 更新 p4_review_session_grants | 操作审计、使用统计 | review_sessions | NOT RUN | 按同应用两任务复验 | 966dbd5 |
| 通知接收人查询 | 按员工范围 | 目录读取 | 无投递统计 | task_notification_recipients 读 public.ops_task_notification_directories | 员工选择页，无专属管理指标 | task_notification_binding_directory | NOT RUN | 外部同步来源和周期待核 | 966dbd5 |
| 定时提前五分钟提醒 | AF、HCO | 通知记录 | 只核提醒回执 | task_notifications 按计划到时检查 | 操作审计 | task_notification_advance_base | NOT RUN | 取消、去重及本人范围待核 | 966dbd5 |
| 飞书结果通知与取消 | 已启用应用 | 创建、取消、投递有记录 | 事件分组 | task_notifications 按结果更新投递状态 | 操作审计 | task_notifications、task_notification_review | NOT RUN | 等待、已受理、已读不可混用 | 966dbd5 |

### 业务应用

| 功能名称 | 品牌 | 日志状态 | 统计状态 | 数据来源 | 管理中心展示位置 | 测试证据 | 真实SIT状态 | 剩余缺口 | 固定源码SHA |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| P1 日报规则发布 | 碧柔 | 管理事件 | 按事件分组 | biore_report_rules 迁移及发布 | 操作审计 | biore_report_rules | NOT RUN | 规则发布不计报表完成 | 966dbd5 |
| P1 日报生成、交付和补发 | 碧柔 | 有结果上报链 | 配置试点可查任务 | p1_platform/core_work.py 上报，gateway.py 提供任务摘要 | 使用统计、实时任务概览 | employee_daily_gateway、task_dashboard | NOT RUN | 核原任务补发和交付结果 | 966dbd5 |
| P1 单店日报 | AF、HCO 分店 | 共用上报路径待逐店核 | 未证实时概览 | 日报任务、工作区及服务回执 | 派发、效率分析按有效样本 | employee_daily_gateway | NOT RUN | 分品牌核任务、产物、日期及补发 | 966dbd5 |
| P1 合并日报和草稿 | AF 与 HCO | 有来源关联，未证独立事件 | 无已核合并数 | combined_daily 关联两店来源、更新草稿 | 未证独立管理指标 | combined_daily | NOT RUN | 合并件不能与两份来源重复计数 | 966dbd5 |
| P2 安踏工作台图片存取 | 安踏 | 图片及绑定记录 | 未证产出汇总 | anta_images 按请求读写 anta_workbench_images_v1、anta_workbench_image_binding_v1 | 未证独立管理指标 | anta_images | NOT RUN | 按 p2-dam 核授权、内容及失败 | 966dbd5 |
| P2 素材库、目录配置及导入 | 按素材品牌 | 本地或模块记录 | 未证中心汇总 | DAM 设置、brand_image_import.py、目录查询 | 业务运行分析仅有域观测入口 | test_dam_folder_settings.py、test_brand_image_import.py、test_catalog_api.py | NOT RUN | 配置、批次、成功导入件数分验 | 966dbd5 |
| P2 命名、识别及加工 | 按图片范围 | 本地文件 | 未证中心汇总 | image_naming_ui/server.py 处理时生成 audit.csv、vision_audit.csv | 未证独立管理指标 | test_vision_provider.py | NOT RUN | 需核批次去重、失败、产物数量及补发 | 966dbd5 |
| P3 配置预览 | 按配置品牌 | 未见专属事件 | 未证使用量 | p3/api.py 按请求预览 | 未证独立管理指标 | test_previews.py | NOT RUN | 预览不证明保存或发布 | 966dbd5 |
| P3 排序排队、采集及执行 | 采集 AF、HCO，执行仅上海 SIT 的 AF | 分阶段事件 | 按事件分组 | sort_collection、sort_execution 写 p3.sort.* | 操作审计、使用统计 | sort_collection | NOT RUN | 同一票据多阶段只算一次业务结果 | 966dbd5 |
| P3 排序图片复核 | AF、HCO | 鉴权及回执链 | 未证单独计数 | sort_image_review 按采集请求核员工及服务 | 未证独立管理指标 | sort_image_review | NOT RUN | 模型调用、费用和复核产出分验 | 966dbd5 |
| P4 活动复查、采集与归档 | AF（ANF0S01） | 有工作区及可追溯记录 | 列表详情有，汇总缺 | af_review_collection_read 按 p4-anf-hco-review 读任务、执行及回执 | 业务运行分析的复查选择器缺 AF | af_review_collection_read、af_review_collection_trace | NOT RUN | 补选择、分页和汇总，核差异与技术失败 | 966dbd5 |
| P4 活动复查、采集与归档 | HCO（HCO0S01） | 有工作区及可追溯记录 | 列表详情有，汇总缺 | 同应用按 HCO 范围读工作区及执行 | 业务运行分析的复查选择器缺 HCO | af_review_collection_read、sit_hco_closure | NOT RUN | 独立核店铺边界、待核和输出归档 | 966dbd5 |
| P4 价格复查、建批与采集 | BAPE | 有建批记录 | 三品牌读取范围 | bape_price_workspace、review_collection_read 按应用 p4-bape-price-verification 读取 | 业务运行分析 → P4 复查 | bape_price_workspace、bape_evidence | NOT RUN | 核分店、批次、计算及归档 | 966dbd5 |
| P4 复查、停止及继续 | Rapido | 有工作区记录 | 三品牌读取范围 | rapido_workspace、review_collection_read 按 p4-rapido-review 读取 | 业务运行分析 → P4 复查 | rapido_workspace、test_rapido_business_http.py | NOT RUN | 核中断继续与重复结果 | 966dbd5 |
| P4 复查、检查点及恢复 | Columbia | 有试点读取路径 | 三品牌读取范围 | review_collection_read 按 p4-columbia-review 读取 | 业务运行分析 → P4 复查 | three_brand_integration_read、test_columbia_platform_checkpoint.py | NOT RUN | 核员工机和服务端一致性 | 966dbd5 |
| P4 公共结果上报 | 实际接入的应用 | 有 BUSINESS 路径 | 差异混入失败 | runtime.py 调 audit.py 按任务加 .result 上报 | 操作审计、使用统计 | test_audit_delivery.py | NOT RUN | FAIL 映射 failed，UNKNOWN 映射 partial，时长固定 0 | 966dbd5 |
| P4 其他历史工具 | 碧柔、Rituals 等 | 未逐入口确认 | 未证中心覆盖 | 历史工具和独立归档逻辑 | 未证现行入口 | test_biore_file_archive.py 仅碧柔 | NOT RUN | 逐品牌查启用、真实服务回执及产物 | 966dbd5 |

### 中心本身的统计与查询

| 功能名称 | 品牌 | 日志状态 | 统计状态 | 数据来源 | 管理中心展示位置 | 测试证据 | 真实SIT状态 | 剩余缺口 | 固定源码SHA |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 操作审计、审计汇总 | 跨品牌或指定范围 | 审计记录 | 按类别、上海日统计 | audit_query、audit_dashboard 按请求计算 | 操作审计 | audit_query、audit_dashboard | NOT RUN | 区分管理、认证、业务来源 | 966dbd5 |
| 使用统计 | 按员工、品牌及应用 | 依赖事件 | 事件分组 | auditing 按请求聚合 | 使用统计 | auditing | NOT RUN | 动作、模块、日期未细分 | 966dbd5 |
| 实时任务概览 | 配置的 P1、P4 试点 | 服务快照 | 仅已配置来源 | task_dashboard 按请求拉取 | TaskSummary | task_dashboard、UI TaskSummary | NOT RUN | P2、P3 无此来源，过期不补零 | 966dbd5 |
| 执行和交付耗时 | 有效工作区 | 工作区回执 | 按各自完成日 | execution_timing 读 service_task_workspaces | 效率分析 | UI EffortBreakdown | NOT RUN | 非全域，机器耗时不可替代工时 | 966dbd5 |
| 平台状态与数据库连接池 | 全局 | 实时探测 | 当前实例 | runtime_status 按请求取实例和连接池状态 | 综合驾驶舱、系统运行监控 | runtime_status、UI SystemMonitoring | NOT RUN | 未证全副本，不能替代历史监控 | 966dbd5 |

### 主线新增能力

| 功能 | 日志证据 | 管理中心统计与待补项 |
| --- | --- | --- |
| 定时提醒、飞书结果通知 | [创建、取消、投递](../backend/internal/core/task_notifications.go)有记录 | 本地候选已接入五品牌投递历史、重试及员工关联审计，任务详情逐条读回。飞书接收不证明已读，真实通讯录和送达待另行授权验证 |
| P4 Rituals 新品核价（候选） | [员工与管理端共用核验](../backend/internal/core/rituals_review_receipt.go)。分开统计一致、差异、资料不完整和待核对。耗时读自任务记录 | 执行完成、原件和报告归档、停止证明对应同一任务后才显示结论。待核实双渠道店铺和公司环境回执 |

<a id="environment"></a>
## 九个可选统计视图与独立业务日趋势

以下每行列出 PostgreSQL `public` 下的存储对象、Core 配置名和查询路径。前三类运行指标共享 runtime_metrics_views。业务日趋势独立于前九项。读取实现见 [业务终态](../backend/internal/core/business_outcomes.go)、[员工活动](../backend/internal/core/employee_activity.go)、[业务异常](../backend/internal/core/business_exceptions.go)、[域观测](../backend/internal/core/domain_observations.go)、[人工工时](../backend/internal/core/human_effort.go)、[运行指标](../backend/internal/core/runtime_metrics.go)、[运行告警](../backend/internal/core/runtime_alerts.go)和[日趋势](../backend/internal/core/business_outcome_trend.go)。

**逐项共同缺口**。固定源码仅能确认读取契约，未核实可信生产作业、真实写入、更新频率、最近成功时间、现场配置或只读权限。表内记录的是生产方应提供的依据与验收条件。按日或窗口是统计粒度，不能据此认定每日刷新。Core 在请求时按范围读取，Portal 切换筛选或刷新时取数。开关关闭、读取失败、覆盖不全和完整空结果须分别验证，不能一律显示为零。

| 功能名称 | 品牌 | 日志状态 | 统计状态 | 数据来源 | 管理中心展示位置 | 测试证据 | 真实SIT状态 | 剩余缺口 | 固定源码SHA |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 业务终态、完成率和品牌结果 | 各品牌及跨品牌 | 需任务终态证据 | 窗口快照 | ops_business_outcome_snapshots · business_outcomes_view · /admin/business-outcomes、/admin/brand-business-outcomes | 综合驾驶舱、品牌运营分析、业务运行分析 | business_outcomes、business_outcomes_pg | NOT RUN | 逐任务去重，ALL 单独产出，completed 除以 confirmed_terminal_count，分母零不算率 | 966dbd5 |
| 业务活跃员工 | 各品牌及跨品牌 | 需员工业务事件 | 窗口去重 | ops_employee_activity_snapshots · employee_activity_view · /admin/employee-activity | 综合驾驶舱、品牌运营分析 | employee_activity | NOT RUN | 按整个窗口去重，跨品牌人数不能求和 | 966dbd5 |
| 业务异常与关注项 | 按品牌、应用 | 需异常明细 | 完整窗口 | ops_business_exception_snapshots · business_exceptions_view · /admin/business-exceptions | 综合驾驶舱、业务运行分析 | business_exceptions | NOT RUN | 核完整性、总数、明细、未知结果、P2 延迟批次和事件缺口 | 966dbd5 |
| 四域覆盖与专属指标 | 按品牌、应用 | 需逐域事件 | 按 P1 至 P4 | ops_domain_observation_snapshots · domain_observations_view · /admin/business-outcomes | 业务运行分析 | domain_observations | NOT RUN | 事件覆盖与指标完整性分验，缺域不得从派发量推算 | 966dbd5 |
| 人工投入与节省工时 | 按品牌、业务域 | 需审批和执行证据 | 逐任务样本 | ops_human_effort_samples · human_effort_view · /admin/execution-timing、/admin/effort-operation-samples | 效率分析、操作样本 | UI EffortOperations | NOT RUN | 按 measurement_date，task_key 唯一、已完成、范围可比，核批准基线减实际人工干预 | 966dbd5 |
| 接口流量、错误和延迟 | 全局 | 需请求监控 | 窗口快照 | ops_runtime_api_snapshots · runtime_metrics_views · /admin/runtime-status | 系统运行监控 | runtime_metrics | NOT RUN | 核请求总量、2xx、4xx、5xx 和 P50、P95、P99 | 966dbd5 |
| 数据库查询量与耗时 | 全局 | 需数据库观测 | 窗口快照 | ops_runtime_query_snapshots · runtime_metrics_views · /admin/runtime-status | 系统运行监控 | runtime_metrics | NOT RUN | 核查询量、错误数和 P95，连接池不能替代 | 966dbd5 |
| 网关、存储、日志与调度 | 全局 | 需基础设施监控 | 窗口快照 | ops_runtime_infra_snapshots · runtime_metrics_views · /admin/runtime-status | 系统运行监控 | runtime_metrics | NOT RUN | 网关、NAS、日志延迟和调度器逐项核 | 966dbd5 |
| 历史运行告警 | 全局 | 需权威告警源 | 完整窗口 | ops_runtime_alert_snapshots · runtime_alerts_view · /admin/runtime-status | 系统运行监控 | runtime_alerts、UI SystemMonitoring | NOT RUN | 精确时段唯一完整快照且明细为空才能判无告警 | 966dbd5 |
| 独立业务日趋势 | 按品牌、应用及域 | 需每日终态 | 按日读取 | ops_business_outcome_daily · business_outcome_trend_view · /admin/business-outcome-trend | 综合驾驶舱、业务运行分析 | business_outcome_trend | NOT RUN | 按 measurement_date 逐日查完成、失败、未知，缺日不补零，不能拆分窗口总值 | 966dbd5 |

### 可信产出与验收

1. 每个来源记录责任方、脱敏原始依据、生成规则、调度周期、上次成功时间及覆盖范围。按同一上海日期、品牌、应用和业务域检查来源、存储、Core 响应、页面数值及明细。缺少任一环节，保留待核状态。
2. 每个已启用应用选择已有的脱敏成功、失败或未知样本。以任务、执行及产物各自的稳定编号核对，重试不重复计业务产出。复查发现业务差异、技术失败与结果待核分别统计。工时样本核对批准基线、实际干预及执行证据，操作明细只展示公开投影。
3. 核对普通员工拒绝访问、撤权或切换对象清除旧数据、重复事件不增量、过期不冒充当前、未接入不显示零。按真实部署版本保存脱敏结果，另列跳过及失败项。不得为核查重放真实任务、发送通知或写入业务数据。

<a id="candidate"></a>

候选业务代码固定于 `b33cd8f1293ff263f77b1808fd3808b9fc6df7c2`，包含下列增量。基线表保留核查起点。正式接入须按各项凭证另行验收。
## 本批候选与固定基线的差异

上方矩阵与优先级均锁定在 `966dbd5`。以下是本地源码变化，测试列仅定位用例。**真实 SIT 全部 NOT RUN**。未以源码、合成样本或历史制品确认上线效果。

| 入口 | 本批从写入到展示的变化 | 测试证据 | 剩余缺口 |
| --- | --- | --- | --- |
| 数据字典与设备 | 平台查询记实际版本和所选入口，员工品牌字典查到空集合也记一次。批准和兑换分别记录，重取凭据与心跳不增加绑定次数。管理中心使用统计和审计明细可核对 | platform_dictionary、field_dictionary、employee_device_bindings、UsageStatistics、AdminPage | 不统计本地筛选、自动取数、安装或导出 |
| P1 合并日报 | 跨品牌创建、换源、存草稿按合并应用记录。原始和修复后的来源组合指向同一合并件时，重复请求不增加创建次数 | combined_daily、UsageStatistics | 不按单店分摊，合并件创建不证明已交付 |
| P2 工作台 | 仅安踏图片保存成功后按员工、品牌和图片编号记一次。相同内容重传、权限拒绝和只有预留记录的上传不增加次数 | anta_images、UsageStatistics | 非素材库全量产出或图片加工量，旧图片重传以首次核实时间记账 |
| P3 新品排序 | 图片复核按批次登记和成功修订分别审计。原件分块、单图记录、重复提交与冲突不增加批次数 | sort_image_review、UsageStatistics | 预览仍无中心事件，未核模型调用及费用 |
| 提醒、文件与数仓 | 状态入账与实际投递分开。文件按服务端请求统计。数仓受理、结果待确认及回查成功按原操作编号追踪 | task_notification_review、files、warehouse、AdminPage | 安装、完整下载、消息已读和数仓现场启用均未证 |
| 总览、品牌与业务运行 | 地址中的应用筛选用于派发、终态、活跃、异常和趋势。没有当期派发时仍保留指定应用。清除应用筛选保留品牌和日期 | AppNavigation、DashboardOverview、BusinessOperations、PlatformDispatches | 活跃、终态与独立逐日视图仍缺正式供数证据 |
| AF/HCO 启动及五品牌会话 | 启动批准、轮询、会话批准及兑换通过 auditReviewGrant 取授权记录的应用，任务、执行、员工和 P4 单列在审计详情。新记录可按应用查询 | automation_audit、automation_audit_base | 旧记录不随代码更正。需分品牌核同应用两任务，验证隔离及重放 |
| 执行与定时复查 | auditExecution 按已存执行记录取应用、品牌、任务及归属员工，保留实际操作人。覆盖提交、领取、取消、续租、事件、收尾、核对和过期等路径。排期创建沿用提交事件附计划编号、计划时间及状态，另记取消、系统派发或受阻原因。工作区过期更新与审计在同一事务内完成 | automation_audit、workspace_service_execution_base | 无有效应用编号仍留空。调度或审计成功不能证明业务成功，未核现场任务生命周期 |
| P1 日报及 P4 结果 | 新事件缺少实测耗时传 null。P1 补发核对员工、品牌、应用、任务、原文与摘要，仅接受原事件回执。P4 复用已待发内容，业务差异发 review.result.difference，执行状态 success，Core 保留 FAIL。review.result 的 partial 在审计明细显示复查结果待确认 | test_admin_report_audit.py、test_audit_delivery.py、TestAdminReportAndReviewUsage、AdminPage | 未接正式补发服务。旧 failed、零耗时及未上报任务需另核，待发事件不得改写 |
| 使用统计 | 保留无参数查询。Portal 按上海日期请求 /statistics/usage?date=YYYY-MM-DD。Core 以发生日及接收截止时间分组，按应用目录标注模块。Core 可按员工、品牌、应用、动作、模块筛选。成功登录人数与可信来源匹配模块的成功 BUSINESS execute 分开，人数按员工去重，业务人数取决于可信配置 | audit_usage_day、UI UsageStatistics | 次数为审计事件数，包含已成功执行且发现差异的复查。目录缺失无法补模块。未覆盖来源不能据此认定零使用 |
| 业务运行分析 → P4 | 选品牌匹配 AF、HCO、BAPE、Rapido 或 Columbia 对应应用。AF/HCO 任务投影补创建和更新时间。列表、汇总及详情按任务创建日核对，支持员工、状态和异常筛选。技术异常与业务差异可重叠，异常总量按任务取并集，包含已有结果但结论未知。采集完整性、结果、归档各自统计，追踪可核的操作回执及审计 | review_collection_summary、review_collection_archive_trace、af_review_collection_trace、UI ReviewCollections | 创建日缺失只计可确认范围并提示部分覆盖。未接入不计零。仍须逐品牌核分页、权限变更、原件与输出、历史日期。创建日不代表业务完成日 |
| 员工机与下载 | 0.3.1 员工端源码已固定于 `d2567bb7c0f01a96ec1fa65ce68b4714d8c472fb`。保留分页快照修复和安装校验，手动与自动启动共用本机锁，同一执行和证明防重复启动。Portal 和构建校验共读 employeeClientReleases.json，下载目标为 0.3.1 | test_review_background.py、test_preserved_af_build.py、test_installer_layout.py、UI employeeClientRelease、test_verify_employee_client.py | 本地复核 47,660,411 字节，SHA-256 为 8bf5c633ee38a4a0ef783e0edc691984f5d2bb1dd46c75f352efb88a7dc2ee9e。112 份源码和契约与固定提交相符，离线清单和解包校验通过。旧 0.3.0 记录只供旧件校验。待核实际制品、安装、启动、版本展示和下载一致性。停止结果未知时需核实原执行，不能承诺跨重启自动恢复 |

九个可选视图与独立日趋势仍按上文逐项待核。business_outcome_coverage 测试限定了工作区投影与历史数据的边界，未提供实际生产作业。有效登录尝试被消耗后，明确失败的回调进入审计和每日事件数，不计入登录人数。未通过浏览器校验、重复回调和提交结果未知的请求不记为失败。静态下载、P2 本地加工、P3 预览、数仓启用和其他未列路径沿用基线缺口。

### 历史影响的只读估算

仅供获准后的 PostgreSQL 16 及以上只读连接使用，**本次未在真实库执行，影响量未知**。先确认 public.audit_events、时间字段类型与权限，使用受限查询窗口。绑定 `$1` 为上海起始日，`$2` 为不包含的结束日，`$3` 为含时区的接收截止时刻。初查选一个已结束自然日。跨版本按实际部署时刻另行切分，不把代码提交日当切换日。查询只返回按日和动作分组的数量，不返回员工、任务、原始详情或凭据。

```sql
WITH scoped AS (
  SELECT (occurred_at AT TIME ZONE 'Asia/Shanghai')::date AS day_cn,
         category, source, action, status, application_id,
         CASE WHEN pg_input_is_valid(details, 'jsonb')
              THEN details::jsonb END AS d
  FROM public.audit_events
  WHERE occurred_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Shanghai')
    AND occurred_at <  ($2::date::timestamp AT TIME ZONE 'Asia/Shanghai')
    AND received_at <= $3::timestamptz
    AND ((category = 'MANAGEMENT' AND action IN (
          'automation.review_start.approve', 'automation.review_start.poll',
          'automation.review_session.approve', 'automation.review_session.redeem',
          'automation.execution.submit', 'automation.execution.cancel',
          'automation.execution.claim', 'automation.execution.reconciled',
          'automation.execution.event', 'automation.execution.closure',
          'automation.lease.renew', 'automation.expiry'))
      OR (category = 'BUSINESS' AND action = 'execute'
          AND source IN ('ops-p1-data', 'ops-p4-review')))
)
SELECT day_cn, source, action, count(*) AS scanned,
       count(*) FILTER (WHERE
          (action IN ('automation.review_start.approve', 'automation.review_start.poll')
           AND application_id IS DISTINCT FROM 'p4-anf-hco-review')
          OR (action IN ('automation.review_session.approve', 'automation.review_session.redeem')
              AND coalesce(application_id, '') NOT IN ('p4-anf-hco-review',
                  'p4-bape-price-verification', 'p4-rapido-review', 'p4-columbia-review'))) AS grant_app_candidates,
       count(*) FILTER (WHERE category = 'MANAGEMENT'
          AND action NOT LIKE 'automation.review%'
          AND coalesce(application_id, '') = '') AS empty_execution_app,
       count(*) FILTER (WHERE category = 'BUSINESS' AND source = 'ops-p4-review'
          AND d->>'event_type' = 'review.result' AND status = 'failed') AS legacy_failed,
       count(*) FILTER (WHERE category = 'BUSINESS'
          AND d->>'event_type' IN ('review.result', 'REPORT_COMPLETED')
          AND d->>'duration_ms' = '0') AS zero_duration,
       count(*) FILTER (WHERE jsonb_typeof(d) IS DISTINCT FROM 'object') AS unverified_details
FROM scoped
GROUP BY day_cn, source, action
ORDER BY day_cn, source, action
```

- 各列可重叠，不相加。应用筛查仅识别超出入口应用集合的情况，集合内错配仍需逐笔核查，旧失败可能来自真实故障，零值可能有测量依据。无行仅说明此范围未命中，不能推断没有业务或没有漏记。无法解析详情的记录须单列。没有写入的动作需要与独立授权、执行、排期和归档台账核对。
- **保持原始审计不变**。先在授权范围内按来源、事件编号和回执核对原执行、绑定、品牌、员工、任务及结论。旧会话缺执行编号时，单凭误填的任务号不能归属。无唯一证据、冲突或无法确认的记录留在待核集合。禁止改写原事件、内容摘要、待发载荷或补造时长，禁止重派任务或重发通知。
- **可逆处理建议，尚未实施**。如另获历史修正授权，先冻结统计窗口、接收截止时刻及原报表摘要。用独立、带版本的只读映射生成对照报表，仅纳入唯一证据匹配项。复核更正前后总事件数、分组移动、去重人数、异常交集及未明数量。审批前沿用原统计。若有偏差，撤回该映射版本并按同一截止时刻恢复原报表，对照原摘要复核。历史数据、业务状态和权限保持原样。

### English summary

This matrix describes source revision 966dbd5 only. Test references identify related files. SIT verification was not run. Nine optional reporting sources and a separate daily trend require verified producers, refresh schedules and end-to-end evidence. No release readiness is implied.
