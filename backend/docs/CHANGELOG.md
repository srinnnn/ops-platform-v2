---
document_id: OPS-CORE-DOCS-CHANGELOG-MD
title: "变更记录"
version: V1.1
status: DRAFT
created_at: 2026-11-05
updated_at: 2026-12-16
maintainer: "待用户指定（角色：ops-core 文档维护负责人）"
applications: "ops-core"
related_adrs: "见文档中心 ADR_INDEX.md"
---

# 变更记录

## 2026-12-16 · 复查助手接入候选

本人可确认当前浏览器和指定任务的定时复查。Rapido 优惠券模拟单会核对最新复核结果、归档和停止凭据后再释放。管理中心依据本人原任务的执行记录核对状态，区分系统阻断和人工取消。

## 2026-12-15 · 管理查询与操作记录（本地候选）

复用现有审计表记录字典查询、跨品牌合并日报、工作台图片保存及排序图片复核批次。查询次数、保存操作和实际业务完成分开统计。未启用历史业务或新增统计视图。
## 2026-12-15 · 飞书通知本地候选

按可信工号关联员工，支持核对、撤销、五品牌按权限通知、发送历史和安全重试。仅合成验证，未发布。

## 2026-12-15 · Rituals 新品核价（源码候选，未发布）

按品牌与应用登记立即核价。飞书同事检索、多人提醒和结果订阅沿用原五品牌范围，不随采集品牌登记扩展。员工与管理端共用归档和停止证明校验。绑定过期后仅允许仍有权限的本人读取已核实历史回执，不续期或重启任务。沿用已有任务、文件和回执表。

## 员工身份显示与登录

超管员工登记状态接口提供工号 ID 和 UAC 回传 ID。登记时加密保存工号，登录后用已验证身份更新。员工授权与绑定依据保持不变。

## 2026-12-07 · 基础员工设备身份本机候选

新增本人UAC批准、挑战兑换、只读本人设备状态和心跳的独立设备身份；默认关闭，保留历史业务门禁。新增0025基础绑定表、普通员工回执读回及关闭配置的兼容路径。不自动注册员工，不存明文凭据，不部署SIT或修改公司数据。

## 2026-12-07 · 公司受控配置的独立验收

公司仓存在实际运行配置时，基础构建额外校验该配置的固定上海 SIT 范围与共享 NAS 双副本；公共源码不包含公司配置时明确记为未运行这项配置验收。通用域名推导测试与可选隔离验收模块的固定域名要求分别验证，保留错误域名和无 NAS 双副本拒绝。未修改运行代码、页面、数据库或上海 SIT。

## 2026-12-07 · 基础候选流水线纳入隔离验收回归

公司与 GitHub 共用的基础验证选择器加入隔离任务和计划时间投影测试，明确要求回执确认、等待续租、停用配置历史读取及计划投影用例存在且被选中。未修改运行实现、迁移或页面；真实 SIT 与通知仍按独立门禁验收。

## 2026-12-06 · 独立基础平台验收应用候选

新增仅固定上海 SIT 范围可启用的合成应用，复用通用任务生命周期、原排期、租约围栏、回执和审计，不接业务 Functions。通知可与创建任务原子登记，仅允许批准的本人绑定。等待确认接受同一真实等待事件内的合法已读版本，保留请求与接受版本审计。默认停止执行及写入；停用后的历史读取和回执仍按持久对象及当前权限核对。无新增迁移、无真实数据操作。

## 2026-12-06 · 公司环境通知密钥角色补齐

修复显式 bee-env 未登记任务通知 secret_ref，导致通知配置在迁移或启动前被拒绝的问题。通知密钥仅接受专用变量 OPS_CORE_TASK_NOTIFICATION_APP_SECRET，不能与 UAC 或根密钥复用引用；读取仍采用只读快照，缺失和非法材料仍拒绝。无通知配置的行为不变；不新增迁移、不改变接口、未修改公司配置或发送消息。

## 2026-12-06 · 员工任务显示名独立保存

新增本人执行显示名读取和受保护写入，保留中文名称、独立版本及审计。0024 仅新增名称表，既有执行、冻结信封、租约和迁移原样保留。列表、详情、搜索和新建提醒采用名称；回执支持读回确认及门禁释放。未开放历史 Functions，未改公司环境或发送真实消息。

## 2026-12-06 · 立即任务提醒及操作回读入口

任务提醒允许省略时间，由服务端立即排队；保留显式未来时间契约。0023 独立保存请求摘要并兼容升级既有 0022 提醒，不改旧表和值，拒绝跨操作键改变原提醒语义。回执 result_ref 仅在当前权限校验后返回 execution_id，支持 Portal 回读及确认释放门禁。未执行公司环境迁移或真实发送。

## 2026-12-06 · 审计概览增加只读管理指标

V2 Portal 可显式请求管理操作事件和权限变更日计数。沿用现有超管权限、数据筛选和快照，原客户端响应和分小时口径保持。公司环境待验。

## 2026-12-05 · 自动化机器耗时合计

管理中心从同一批有效执行耗时回执计算机器耗时合计。没有样本或总和无法按安全整数返回时保留空值，人工工时口径独立。

## 2026-12-05 · 基础镜像关停

Core 基础镜像显式使用 SIGTERM，副本停止时按 Core 的既有流程关闭 HTTP 服务。

## 2026-12-05 · 员工派发记录搜索

本人派发列表支持按任务编号、执行编号或品牌展示名搜索。现有品牌、应用、状态和当前授权继续约束结果，搜索在分页前生效。

管理中心派发汇总按 Core 已识别的来源区分 P1–P4，同品牌和应用可以显示多个模块，执行总数口径保持原样。

## 2026-12-05 · 管理中心耗时统计

分别校验执行和交付耗时及各自的完成时间，保留回执中的有效样本。明确拒绝空的品牌筛选。

效率分析区分已配置耗时发布方但暂无有效样本，以及当前范围缺少可信耗时来源。已有可信耗时回执继续计入统计。

效率统计可按模块和品牌组合筛选。未指定起始日期时，从所选范围最早的有效样本统计至指定结束日期。

## 2026-12-05 · 基础版构建验证

公司流水线校验必跑测试存在且实际入选，覆盖历史复查授权、派发状态分页、无耗时来源、数据库运行探测及共享上传并发限制。

## 2026-12-05 · 数据库运行探测

系统监控返回当前 Core 最近一次成功连接探测的时间。探测失败时，界面显示数据库状态未能核实。

## 2026-12-05 · 基础版历史复查摘要

在原服务与品牌应用范围内，员工凭当前授权和有效任务绑定读取自己的历史复查摘要。使用同一工作站接口和原数据库记录。历史业务执行继续按基础版门禁隔离。

## 2026-12-05 · 共享存储上传与操作回执

已启用上传回执的员工可以在共享文件根上传，双副本共用文件、回执及恢复证据。存储不可用或上传槽已满时，在预留新回执前拒绝。生产运行仍校验实际 NFS 挂载。

## 2026-12-05 · 管理中心运行状态

超管可以查询当前 Core 实例的配置和数据库连接池。尚未接入的历史监控与人工工时以状态和空值返回。沿用现有数据库结构和管理权限。

## 2026-12-04 · 工作站任务入口授权查询

Core 根据员工对指定品牌及应用的当前授权回应 Portal 的任务入口核对。历史工作区配置不会重新开放任何业务入口，基础平台的业务隔离继续生效。

## 2026-12-04 · 员工工作站执行计划读取

员工派发记录可按 `scheduled` 读取尚未派发的计划。匹配现有复查计划时返回已保存的执行时间。创建、派发、领取及旧计划的权限与门禁维持原实现。

## 2026-12-04 · 完整工作站的工作流模板基础

新增员工个人模板和超管发布的公司模板，按品牌应用和当前授权分页读取，支持幂等创建及归档留痕。`0018_workflow_templates` 由显式迁移安装。模板不产生业务任务，基础版历史执行门禁继续生效。

## 2026-12-04 · 管理中心反馈列表按状态查询

Core 管理端反馈列表支持可选 `status`，在读取分页前筛选，避免旧待处理反馈被较新的已处理记录挡在第一页之外。兼容无筛选调用。数据库、权限及处理状态规则沿用原实现。

## 2026-11-26 · OPS_CORE_LOGIN_DIAGNOSTICS_V1 复审修复

会话事务提交结果未知时清理本次未交付给浏览器的会话凭据。故障注入覆盖已提交和已回滚的两种情况，均保留 UNKNOWN 回执，不签发 Cookie。

## 2026-11-25 · OPS_CORE_LOGIN_DIAGNOSTICS_V1

登录和回调增加脱敏诊断，成功会话写入可按员工 ID 查询的受限审计。隔离 Go 全量测试和 vet 通过；Windows loopback 实际服务返回 401，响应请求 ID 在文件日志命中 cookie_missing。真实 UAC、共享数据库和 SIT 发布未执行。

## 2026-11-25 · P4_TOOLKIT_BEFORE_SIGNER_V1

ANF 和 BAPE 的兼容镜像可在固定源码和有效期内先上架新版安装包。上架保持旧 HA 登记和 0012 迁移账本。后续启用只核对已上架安装包的清单和文件摘要，清单仍旧或文件异常时回滚启用事务。品牌授权、文件访问 API 和数据库结构沿用原契约。Go 全量测试、vet 和模块校验通过。Linux 临时目录验证了上架前拒绝、两个品牌的上架和重放、损坏文件拒绝及原 ZIP 保留。上海 SIT 保持上次发布版本。

## 2026-11-25 · ANF/BAPE 工具包随上海 SIT 发布

Core 镜像构建复用固定原版安装包及校验过的增量，重建已通过本地验收的 ANF 工具和共用 Windows 执行端。启用步骤使用现有原子发布器将两品牌清单写入 Core NAS，再提交 0012 和新登记。旧清单变更或工具包发布失败会中止数据库启用。镜像构建的临时目录用同一发布器检查升级及重复发布。

## 2026-11-25 · 上海 SIT 的 ANF/BAPE 短期授权范围

短期授权、兑换与收尾接入精确品牌应用配置和既有 P4 受信工作负载。上海 SIT 启用配置只为 ANF、BAPE 选择这条路径。HA 登记包含所选范围。隔离回归核对了生产授权缺配置时的拒绝、具备受信工作负载时的授权兑换，以及旧登记和范围摘要校验。本变更沿用 0012。

## 2026-11-25 · P4_PORTABLE_REVIEW_CLOSURE_V1

Core 增加按任务授权的 P4 收尾证明登记。已归档结果、同一任务及资源围栏均匹配时，接受对应完成事件并释放店铺锁。覆核覆盖双 Core 实例、同店后继任务、结果冲突、错品牌与跨任务归档、过期、断线、注销、事务失败和事件重放。正式启用仍受可信停止校验门禁，上海 SIT 和员工实际业务未验证。

## 2026-11-25 · ADR023_FIRST_PILOTS_V1 Core 镜像上下文修复

Bee #36 在打包阶段无法读取新的试点安装包目录与组装脚本。调整 Docker 构建上下文，纳入脚本、三品牌清单和 ZIP 分片。使用 Docker 同源的 Moby 匹配器复现原排除问题，并验证 69 项构建输入与无关文件过滤。Bee 新镜像构建待执行。

## 2026-11-24 · ADR023_FIRST_PILOTS_V1 试点工具包发布

Core 将 ANF、HCO 和 BAPE 的两个安装组件分别组装和发布到授权目录。共用的 Windows 执行程序在镜像构建时组装一次。BAPE 改用通过实装启动检查的脱敏 V24 `24-sit1`，正式站点契约通过员工环境单独提供。此版本替换下方用于早期复核的 V24 包。

全量 Go 测试、`go vet` 和依赖校验通过。实际候选包在 Linux UID/GID 700 下完成组装、临时 NAS 首次发布、重复发布和文件摘要读回。SIT 发布及员工业务试跑待执行。

## 2026-11-24 · ADR023_FIRST_PILOTS_V1 P4 试点工具集读取

Core 应用工具集支持 ANF 和 HCO 分品牌读取活动复查工具和 P4 本机执行程序。BAPE 清单可以增加 P4 本机执行程序，已有单件清单继续可用。

隔离双实例验证了安装包下载、跨品牌拒绝、清单范围、文件大小和 SHA-256 校验，以及原碧柔和 BAPE 清单兼容。全量 Go 测试、`go vet` 和 `go mod verify` 通过。

## 2026-11-24 · ADR023_SIT_PILOT_RELEASE_V1 BAPE 分发包

Core 镜像准备了移除历史店铺验价契约与证据的 BAPE V24 Lite 运行包。逐项核对保留的 3,877 个 ZIP 条目，内容与获准输入相符。Dockerfile 的组装和临时 NAS 发布重放通过 UID/GID 700 校验。上海 SIT 工具包分发及员工机实际验价待联调。

## 2026-11-24 · ADR023_FIRST_PILOTS_V1 试点滚动续登记

上海 SIT 可从已启用碧柔 P4 工作区的版本分两轮滚动开通 ANF、HCO、BAPE 和碧柔 P1 工作区。过渡副本维持原有服务。启用副本使用受控的限时请求发布 BAPE 工具包，并原子续登记源码和授权摘要，复用已有 0010/0011 账本。

### P4 可携带授权兼容发布

新增上海 SIT 可携带授权的兼容启动与限时启用模式。兼容模式保留现有试点服务，启用事务同时登记 0012 和新源码。隔离事务、模式及重启测试通过。实际 Bee 发布仍待核验。[滚动切换步骤](SIT_PORTABLE_REVIEW_ROLLOUT.md)

本地回归覆盖旧契约复算、拒绝错误登记和重复凭据、表结构缺失、工具包发布失败、过渡副本连续就绪、重复启用及错误启动参数。全量 Go 测试、`go vet` 和 `go mod verify` 已通过。上海 SIT 发布和业务验证另行登记。

## 2026-11-24 · ADR023_FIRST_PILOTS_V1 工具分发

Core 复用 NAS 目录、文件摘要、当前员工权限和下载审计，为 BAPE 提供品牌应用级目录和下载。隔离双实例验证目录、字节校验及跨品牌拒绝。批准的 V24 ZIP 已在临时目录演练首次发布和重复发布。

## 2026-11-24 · OPS_CORE_BEE_WORKSPACE_ROLLOUT_V1 工具包诊断

上海 SIT 的首次工作区启用在工具包发布步骤失败，数据库尚未进入 0010 和 0011 迁移。恢复至两个已就绪的过渡副本。镜像构建新增与 Bee Pod 一致的非 root 身份演练，启动期间只输出工具包的固定步骤码供发布排查。

Jenkins #33 在基础镜像内复现 BusyBox `mv` 不识别 `-T`。使用清单的固定文件名和同卷目标目录完成原子重命名，继续使用发布锁、清单预期摘要与读回校验。

本地全量 Go 测试、`go vet`、依赖校验及非 root Linux 工具包发布、重放和冲突演练通过。

## 2026-11-24 · BIORE_UPLOAD_TASK_V2

为碧柔任务新增按归档操作 ID 读取原表内容的 Core 接口。读取复用工作负载短期凭据，并校验当前任务绑定、员工操作权限、原表回执及真实文件摘要。P4 可在预览、员工机领料时读取同一份 Core 原表。接口复用现有文件模型和存储，更新 OpenAPI 和 API 契约。

隔离测试覆盖已绑定任务在派发前的跨实例读回，以及错任务、结果包、过期、撤权和文件损坏。Go 全量测试、`go vet`、`go mod verify` 和 Windows 构建通过。真实上海 SIT 的文件联调待发布验证。

## 2026-11-24 · OPS_CORE_SIT_SHARED_NAS_V1

上海 SIT 镜像配置复用已有 NFS 卷。Core 在数据库续登记前检查挂载、写入、同卷重命名、硬链接和读回。限时续登记支持从当前上海 SIT 镜像切换本次 NAS 配置，其余旧配置仍逐项纳入原摘要校验。沿用现有 PostgreSQL 连接和迁移账本。P4 自动归档继续依赖单独的工作负载认证、任务绑定和业务验收。

本地 Go 全量测试、静态检查和依赖校验通过。回归覆盖错误挂载先于续登记失败、旧登记摘要匹配、其他配置变更被拒绝及后续版本保留 NAS 配置。真实上海 SIT 读回登记在中央功能台账。

## 2026-11-23 · OPS_CORE_SIT_LOG_ROTATION

上海 SIT 的 `bee-start` 将轮转归档写到 BEE 每 Pod 日志卷内的 `.archive/`。复用 Pod IP 时，Core 可以把跨日旧日志在原挂载点内归档并继续启动。启动遇到轮转、写入、同步或关闭文件失败时，输出对应的固定错误码。BEE 活动日志采集路径沿用现有约定。

隔离 Linux 使用不同挂载点复现旧版 `LOGGING_ROTATION_FAILED`。同一测试在修复后通过，旧日志内容原样保留，新日志包含 `started`。Linux 日志模块测试、Windows Go 全量测试、`go vet` 和 `go mod verify` 通过。公司 BEE 上的修复版发布和轮转采集验收待执行。


## 2026-11-23 · OPS_CORE_P1_P4_SIT_V1

实现 P1 PostgreSQL 字典版本库、共享业务容器任务凭据、P4 服务归档及 P1/P4 看板。保留员工字典及下载入口，增加 `0009_field_dictionary` 显式迁移。共享凭据首次信任和真实任务绑定仍待接入。

本地 PostgreSQL 双连接验证导入、发布、并发 CAS、历史回读和回退。合成身份与临时共享目录验证 P4 两文件上传、摘要校验、幂等回读、跨实例下载及撤权。任务看板使用隔离 HTTP 样本验证部分成功和零值与未知语义。公司数据库、UAC、真实 NAS 和 SIT 端到端本轮未执行。

## 2026-11-20 · OPS_CORE_SUPERADMIN_UAC_ENROLLMENT

有效超级管理员可在新增员工时登记小写 UAC 登录名，也可给已有员工补登记并查询绑定状态。原有受控维护入口和首次登录回调共用登记数据。新增、补登记、授权校验和审计在相应事务内完成，兼容仅传姓名的旧请求。

本地合成 OIDC 回调验证通过：正确账号绑定到原员工，错误账号被拒绝。Go 全量测试和 go vet 通过。隔离 PostgreSQL 16.15 与 MySQL 8.0.46 双连接竞争同一账号，两个引擎均返回一次 201 和一次 409，只留下一个员工及其登记。已验证 CSRF、普通员工拒绝、重复提交和冲突回滚。

## 2026-11-20 · OPS_CORE_SIT_LOG_RECOVERY

Core 的 BEE SIT 启动入口等待并校验平台发布的每 Pod 日志链接，使用实际挂载目录持锁写入。已有部署可用限时版本续登记，事务核对原契约后更新源码版本并记录一次审计。数据库表结构和 HTTP API 沿用原契约。

隔离 Linux 环境复现旧镜像的日志启动失败。修复后，预先创建及延迟创建的合法链接均能打开日志文件，错误目标被拒绝。PostgreSQL 16.15 隔离测试验证两个进程同时切换版本只发生一次写入，员工、域账号、身份映射、首管门禁与迁移记录的内容及行版本一致；移除续登记变量后就绪探针仍返回 200。全量 Go 测试及 go vet 通过。

## 2026-11-20 · OPS_CORE_SIT_FIRST_ADMIN

已建表且无员工的上海 SIT 新增一次性首位超管预登记。以经确认的小写工号及相同 UAC 登录名登记，复用原有回调绑定身份机制。PostgreSQL 16.15 隔离升级验证通过，覆盖两个并发进程、拒绝存量员工、错误旧版本、注入事务故障回滚、重复请求和移除配置后的就绪状态。HTTP API 与数据库 schema 沿用原契约。

## 2026-11-20 · OPS_CORE_SIT_FIRST_INIT

镜像新增 `bee-start` 发布入口。上海 SIT 首次初始化按版本、目标库和时限显式开启，通过一次 PostgreSQL 事务完成建表及登记。普通 `serve` 保持原有语义，HTTP API 和数据库表结构沿用现有契约。

本地 PostgreSQL 16.15 实测两个并发首发进程均通过就绪探针，只有一个获得新建回执。中途注入 DDL 故障后库中未残留表；半成品、缺契约和不匹配契约均拒绝写入。撤销请求后普通重启通过，迁移和契约行版本保持一致。全量 Go 测试与 go vet 通过。目标 BEE 环境尚待发布验证。

## 2026-11-19 · OPS_CORE_BEE_READY_PROBE

新增 BEE 默认就绪地址 `GET /customize_health`，沿用 `GET /health/ready` 的 HA 和数据库检查。修复前新路径返回 404；修复后离线 Go 测试通过，覆盖数据库可用时的 200 与数据库关闭时的 503。SIT 探针结果待新镜像部署验证。

## 2026-11-19 · OPS_CORE_BEE_ACR_REGISTRY

Core 构建改向阿里云上海 VPC 仓库推送应用镜像，并从同一标签拉取核对镜像 ID。基础镜像仍来自公司 Harbor。实际 Jenkins 打包脚本的 6 项离线回归通过；公司节点推送、读回和 SIT 运行待验证。

## 2026-11-18 · OPS_CORE_BEE_SECRET_PROVIDER_V1

基于 PR #50 合并 main `73addb6dcdd5ef1d51ac96178b1756be9c16dc63`，新增显式 `bee-env` 静态凭据 provider。配置只保存引用和受限 BEE 变量名，进程启动形成只读快照；不从环境自动选后端。缺失、错配或非法材料拒绝，不回退 OSVault 或随机生成替代密钥。服务、维护 CLI 与 NewApp 默认工厂统一读取。默认 OSVault 及旧配置省略字段的 JSON 形状保留。

BEE 必须复用现有 HASecret AES-GCM 动态认证材料存储。新增显式 `ha.deployment_environment=sit`、`replicas=1` 的单实例 SIT 配置；继续使用 production 模式与真实数据库/身份、八阶段迁移、明确登记及根密钥指纹门禁。原省略环境或显式 production 仍要求两副本。没有新增表、API、依赖、冻结 Envelope 或权限；Jenkinsfile、Dockerfile 和 .dockerignore 未改。

首轮 Go 1.26.2 Linux 禁外网全量回归 **298 项顶层 PASS / 5 SKIP / 0 FAIL**；5 项跳过为四个被父测试调用的子进程入口和需要专属容器网络的旧监听测试。vet、mod verify 和 OpenAPI/Envelope 字节对照 PASS。独立复核后将相同的原始值校验抽为纯函数，新增 1 项测试覆盖 Windows 环境 API 无法表达的非法 UTF-8/NUL/超长值；实际 Windows provider 定向 6 项顶层、48 项子测试 PASS。最终固定源码回归和 Windows/Linux 构建结果随本轮交付报告登记，不把首轮结果冒充修改后的完整回归。

新增验证覆盖映射与脱敏、CLI 迁移/登记/续登记/清理和 HTTP 启停、合成 TLS OIDC 跨重启登录/回调/刷新/退出、三独立进程密文读回/删除、落盘无明文、错误根密钥/密文/数据库拒绝及生产限制。全部使用隔离 SQLite 和随机合成密钥，不读取已保存的 BEE 真实秘密；本地版本命令不作为真实服务上线证明。

README、ARCHITECTURE、DATABASE、DEVELOPMENT 和 BEE 非秘密配置片段已更新。API_CONTRACT 为 DOCS_NO_CHANGE：HTTP 路由、请求/响应、错误 Envelope 与授权语义没有变化。SIT 数据库尚未分配；真实 MySQL/PostgreSQL、BEE 新构建、UAC、SIT/生产部署与 LIVE 均 NOT_RUN。根加密密钥自动轮换未实现，禁止删除契约或丢弃历史密文绕过指纹。交付停在功能分支及 Draft PR，后续合并与构建需单独批准。

## 2026-11-18 · OPS_CORE_CONTAINER_LISTENER_V1

基于 PR #49 合并提交 `e8c0fcc9b4adc218d135ac6d1c24ef7809384c49` 增加显式非回环监听。CLI 默认仍为 `127.0.0.1:8000`；Dockerfile 的 CMD 使用 `-listen 0.0.0.0:8000 -allow-non-loopback`，并声明 `EXPOSE 8000`。非回环只允许 local/production 配置且关闭本地适配器；地址只接受数值 IP（localhost 固定归一化），无效端口、DNS 主机名和测试模式在依赖初始化前拒绝。现有 HTTP 鉴权、启动门禁和关闭流程复用。

Linux Go 1.26.2 离线全量回归 287 项顶层 PASS / 3 SKIP，vet、mod verify PASS；随后新增 CLI 参数贯通测试，cmd/core 20 项顶层 PASS（比全量运行新增 1 项）。隔离 Docker 内部网络实测回环不可通过容器 IP 访问、通配地址健康路由可达、匿名及伪造身份头访问受保护接口返回 401、关闭后端口释放。测试使用合成 SQLite 与真实 HTTP handler，不等于生产 CLI 的 OSVault/数据库启动验证。固定 SHA 构建和产物哈希随交付报告提供。

README、ARCHITECTURE、DEVELOPMENT 已同步监听配置、回退方式与目标平台验收边界。API_CONTRACT、DATABASE 为 DOCS_NO_CHANGE：API、冻结 Envelope、权限和数据库结构均未改变。Jenkinsfile、依赖与 OSVault 未改；BEE 新版本构建、SIT/生产部署、真实 UAC、公司数据库与 Secret 集成均 NOT_RUN。本轮不追加公司安全扫描。

## 2026-11-13 · PR #36 预登记撤销与更正

使用已核验的运维身份按原登记版本撤销未绑定的域账号。释放占用与写入审计同事务提交，旧版本的并发登录会被拒绝。更正通过重新登记完成。隔离验证覆盖审计失败回滚、原账号占用释放、已绑定拒绝、跨连接池的撤销与首次绑定竞争。固定 SHA 的验证结果随 PR 交付记录提供。

## 2026-11-13 · PR #36 域账号摘要和登记审计整改

将登记摘要改为使用 OS 凭据库密钥的版本化 HMAC-SHA256。轮换后按历史版本匹配，HA 核对密钥一致性。登记命令通过 OS 身份和 Core 有效员工白名单确定审计操作者。回归覆盖密钥错配、旧登记重放、登记审计和隔离双库 0006 → 0007 升级，实测结果绑定到本轮固定 SHA。公司 SIT 首次登录留待单独验收。

## 2026-11-13 · UAC 域账号首次绑定

按 IT 确认使用 `preferred_username` 作为域账号。通过运维命令给已有员工预登记，首次登录由 Core 核对后绑定 `iss + sub`。新增显式 0007 迁移及可选配置，沿用现有员工权限、登录端点与审计机制。

## Core 冻结期 P1 缺陷修复

OIDC 最终激活事务原子替换会话标识，确认提交后才签发新 Cookie，沿用原到期时间和 CSRF 绑定。提交回执丢失时，旧 Cookie 无法继续访问，原刷新不会自动重放。

数仓写入收尾及读回确认保留已提交的 `COMMITTED` 和回读引用，并发确认只写一次确认审计。故障回归使用合成 OIDC、合成数仓和隔离数据库，未调用公司 UAC 或真实数仓。

## 操作回执缺失请求摘要的重放修复

上传同键重放在读取文件体前核对持久回执。缺少请求摘要的 NOT_APPLIED 返回 409 IDEMPOTENCY_CONFLICT，PENDING 和 UNKNOWN 保持未决，COMMITTED 返回 503。管理写入缺少摘要时拒绝重放，已有摘要继续执行原请求匹配。回归覆盖终态上传重放和管理摘要缺失，并接入 MySQL、PostgreSQL 隔离验证。

补充 Core #34 复审项。COMMITTED 缺少请求摘要时，上传和管理写入的重放均触发脱敏维护告警。跨连接池验收覆盖旧键拒绝、永久防重放记录保留、新键上传成功和成功回放只保留一条文件业务记录。

## 操作回执 UNKNOWN 持久化修复

提交结果未定时，Core 在门禁及回执行锁下持久化 UNKNOWN 并提升执行代次。确认和新写入继续受门禁限制。若主库回读已确认提交，保留 COMMITTED。文件租约过期时先提交 UNKNOWN，再由协调任务核对存储证据；证据不足或依赖失败时保留 UNKNOWN。数据库结构和执行 Envelope 沿用既有契约。

## 操作回执实施阶段二

新增本人回执查询、显式确认、员工门禁、执行代次、历史键双查及回执保留任务。管理写入和 Multipart 文件上传分别由配置控制，受保护路径复用原业务处理及审计。隔离引擎及 Portal 验收结果以本次固定提交的统一验收记录为准。

## 操作回执实施 M0 · 数据库底座

日期 2026-11-12。基线 `84ee0422ecf0f4ee9161821853ad7b94d2d580b2`。

新增实施目标卡和 `0006_operation_receipts` 迁移，持久化员工门禁、在线回执、永久防重放和最小归档的表结构。迁移与 HA 校验检查账本、列、主键和关键唯一索引。隔离 SQLite 定向测试覆盖 0005 升级、旧幂等记录保留、重复迁移、约束冲突、部分结构及账本写入失败回滚。

业务状态机、受保护写路由、恢复及确认 API 留待下一阶段。MySQL、PostgreSQL、Portal、发布与生产验证均为 NOT_RUN。

## Core 可靠性 A 批次 R4 · 提交清理复核与可观测收口

日期：2026-11-11；BASE_SHA：f3006cfca1d83a054ea035fd9acc0c7ddfde7265

已提交记录的清理不再只看文件是否存在：`clean` 读取对应 `FileRecord` 后交给 `verifyPublishedUpload` 复核 SHA256，封存副本存在时还要求与正式路径 `SameFile`；内容被篡改、记录不可读或证据不一致一律保留意图并返回 `FILE_INTEGRITY_ERROR`，不再为释放槽位删除异常记录。新增 `TestRecoverKeepsIntentWhenCommittedFileHashChanged`。

进程级上传并发槽位从请求进入时移到与数据库槽位相同的 `reserve` 回调，元数据与授权预检通过后才申请，所有退出路径统一释放；未授权请求不再占用内存容量。新增 `TestUnauthorizedUploadDoesNotTakeCapacity`。

维护失败日志从“只写固定事件”改为封闭脱敏明细：`OnMaintenanceFailure` 传入 `MaintenanceFailure`，日志记录只允许 `operation`、`storage_key`、`error_code`、`failure_count`、`recovered_count`，经白名单校验后写入，底层错误文本不落盘。新增 `LogMaintenance` 与 `TestMaintenanceDetailIsClosed`，并同步 `LOGGING_POLICY_V1`。

遗留（非阻断，单独登记）：恢复扫描每次从头开始，未持久化游标；当前最多 256 个目录、失败目录可在下次运行重试，但连续失败的目录簇可能长期占据扫描窗口。后续可改为稳定排序加游标或轮转。

`gofmt`、`go test`、`go vet`、`go mod verify` 与 Windows 构建在本环境仍为 NOT_RUN（Go 工具链不可用）；MySQL、PostgreSQL、NAS、两副本升级演练与 Portal 联调同样 NOT_RUN。

## Core 可靠性 A 批次 R3 · 恢复归属证明与预检顺序

日期：2026-11-11；BASE_SHA：0d509328556a92e8773817418b51b492da93dc75

过期意图在暂存目录消失且没有 `FileRecord` 时不再直接释放槽位：只要正式存储键仍存在，就视为无法归属本次上传，保留意图与文件并上报 `FILE_INTEGRITY_ERROR`；只有正式键也不存在才释放。清理已发布键的非提交分支同样要求封存副本存在且 `SameFile` 成立，否则保留文件与意图。新增 `TestRecoverKeepsIntentWhenUnrecordedFileExists` 覆盖该路径。

`renew-ha-contract` 的 `checkHASchema` 现在调用 `validateFileUploadSchema`，除 ledger 与表存在外还校验列、槽位主键与存储键唯一索引；新增 `TestRenewHAContractRequiresUploadIntentKeys` 在删除唯一索引后要求续登记失败。

上传槽位预留从请求进入时移到权限预检通过之后、写暂存文件之前，未授权或元数据顺序错误的请求不再占用槽位；`TestUploadRequiresMetadataBeforeFile` 增加“未生成意图行”断言。恢复扫描单次上限为 256 个暂存目录，未完成部分由下次运行继续，失败信息统一带存储键或目录名前缀。CLI `-command` 帮助文本补入 `renew-ha-contract`。

`gofmt`、`go test`、`go vet`、`go mod verify` 与 Windows 构建在本环境仍为 NOT_RUN（Go 工具链不可用）；MySQL、PostgreSQL、NAS、两副本升级演练与 Portal 联调同样 NOT_RUN，未创建正式候选。

## Core 可靠性 A 批次 R2 · 审核整改

日期：2026-11-11；BASE_SHA：70351477de21c125a71b597a904898ba82f8d506

`renew-ha-contract` 在事务内先校验 ledger 与实际表结构，未完成 0004 或半迁移时拒绝续登记；同时拒绝签名或加密指纹变化，避免把既有共享密文留在未登记密钥下。新增 SQLite 测试覆盖 0003、半迁移、缺表、密钥指纹变化四种拒绝路径。

过期意图在暂存目录消失时不再直接删除：存在 `FileRecord` 时先核对正式文件存在且 SHA256 一致，不一致保留意图并上报 `FILE_INTEGRITY_ERROR`。上传、回收与清理失败不再丢弃，通过 `OnMaintenanceFailure` 触发结构化 `dependency_failed` 事件；serve 启动与周期回收同样记录失败。

上传在读取文件体前完成品牌、应用与 `file.upload` 权限预检，multipart 元数据必须先于文件部分；读体超时返回 408 `UPLOAD_TIMEOUT`；并发谱系唯一约束冲突返回 409 `REVISION_CONFLICT`。serve 在本地/测试模式启动前探测同卷 rename 与硬链接能力，不支持时拒绝启动。

新增 `file_upload_precheck_test.go` 与回收、续登记测试；`gofmt`、`go test`、`go vet`、Windows 构建在本环境均为 NOT_RUN（Go 工具链不可用），MySQL、PostgreSQL、NAS 与两副本升级演练仍为 NOT_RUN。

## Core 可靠性 A 批次补充 · 槽位回收与 HA 契约续登记

日期：2026-11-11；BASE_SHA：417944ea009edfd2bd97b98af2ce088d127e6fd4

上传槽位耗尽时先回收过期意图再重试预留；serve 在本地/测试模式启动及每分钟执行有界回收。回收只处理到期意图：暂存目录已消失时释放槽位，目录仍存在时按封存副本归属核验后清理，避免崩溃或提交 UNKNOWN 后槽位永久占用。

新增 `--command renew-ha-contract`：在停机 migrate 后原地更新唯一 HA 契约行，不新建第二行，拒绝改变数据库指纹或 cluster ID。写入 0004 后旧副本无法继续服务，HA 升级不存在滚动窗口，顺序为停止旧副本、migrate、续登记、启动新副本。

SQLite 测试覆盖槽位回收、在期意图保留、暂存目录清理、契约续登记与拒绝重指向；MySQL、PostgreSQL、真实 NAS 与两副本升级演练本轮 NOT_RUN。

## Core 工程修复 · 数据库请求取消

HTTP 数据库调用继承请求 Context，覆盖通用认证、管理读取与 Cursor 消费、HA 检查及共享凭据、OIDC 和数仓受理。提交前已知取消会回滚，提交回执不确定仍使用 UNKNOWN。数仓外部写入后的状态记录和 HA 数据库临时凭据清理采用独立的五秒时限。数据库连接建立后，命令行维护与 HA 启动检查使用进程生命周期 Context。

## Core 工程修复 · 配置规范化

加载配置、构造 App 及计算 HA 契约摘要时显式填充既有默认值。Validate 检查默认值及输入，不修改调用方配置。SQLite test 模式启用外键失败时拒绝启动。OIDC 临时凭据清理失败使用既有脱敏事件和请求 ID。开发说明登记非 HA Cursor 的重启规则及日志字段提案。

## Core 工程修复 · 审计读取分层试点

审计 GET 复用原认证入口，分离筛选校验、读取编排和 GORM 查询函数。保留权限、排序、字段及 Cursor 语义。本机遗留开发产物已记录在开发说明，保留原文件。

## Core 工程修复 · 权限查询错误分类

员工、品牌、应用、成员关系及角色查询发生数据库故障时，沿用脱敏的 DEPENDENCY_UNAVAILABLE 响应。应用列表和自动化领取继续跳过明确拒绝的条目，数据库故障由请求返回。品牌隐藏规则、授权范围和错误信封沿用既有契约。

## Core 工程修复 · 本地文件盘点

新增只读本地文件盘点命令，批量对照 FileRecord，输出等待人工核对的未索引存储键。历史文件及证据原样保留。审计 SQL 限量分页等待 Cursor 兼容方案。

## 2026-11-10 · OPS_CORE_COMPLETE_DELIVERY_V1 / M5并行

从main c7b6661独立工作树开发，用户明确双节点先测本机两独立进程共享隔离SQLite。复用原HA进程fixture，新增测试专用loopback健康选择/LB，验证两节点分流、Node1 kill后Node2继续Session/幂等/未消费Cursor、墓碑重启不复活、撤销跨节点一致、审计不重复。独立断回应故障夹具验证已转发写不自动重放给第二节点，503保持未知边界。生产代码/公共API/权限/模型/迁移/Envelope未改，无新Redis或依赖。

两项新增定向测试通过；最终固定SHA全量回归/vet/modverify/Windows构建/hash由外部报告记录。真实MySQL/PG、公司LB/物理双机/NAS/UAC/ELK均NOT_RUN，SQLite不证明真实数据库HA；不部署/不创建RC/不合并，独立DraftPR后停审。当前批Skill固定身份/原validator与独立完整测试均通过；本分支仅测试与文档，不将其他分支或M1未合并内容混入。

## 2026-11-10 · OPS_CORE_COMPLETE_DELIVERY_V1 / M8并行准备

用户授权M2–M8独立分支并行，真实UAC/数据库/NAS暂缓，本机双进程SQLite作为当前M5范围。M8从实际main c7b6661独立分支准备固定source/hash/原始证据/审查合并/候选源码祖先绑定工具和综合矩阵；未把各未合并分支加成最终综合通过。新标准库工具不运行真实集成、不fetch/merge/修改Git，不授予Release；有效但未完成前置返回3/BLOCKED。七项单测含错误绑定、延期/未合并、合成全绿仍不授予生产和真实临时Git祖先，初轮通过；最终固定SHA结果外部绑定。原Go业务/API/权限/模型/迁移/OpenAPI/冻结Envelope和依赖不改。当前Skill固定身份/原validator及独立完整162项测试通过。真实综合验收、RC/部署/LIVE未执行，独立DraftPR后停审。

## 2026-11-09 · OPS_CORE_BACKEND_V1 · Go 后端

用户在执行完整Core规划后进一步明确“中台后台要用go来写”。据此从已合并V1.1基线4df1765013157c64d9c1f3010d27a3a8f8f7201e新建feature/ops-core-backend-go-v1，独立实现Go服务；前轮Python提交2aa35abd4744d36b7d2f0d42d86771a89cae12a2保留在原本地分支，未作为Go交付或继承其测试结论。

实现net/http/GORM工程、22类模型及初始迁移登记；UAC授权码+PKCE/RS256/nonce/state/会话/CSRF/轮换/退出/可信身份绑定；员工、品牌、四级权限、角色、应用目录；审计统计；文件版本/hash/受控下载；合成数仓数据集授权/查询/持久ACCEPTED/UNKNOWN回读；资源注册/员工绑定/心跳/领取/租约/fence/账号锁/取消/撤销/过期协调/迟到证据/可信恢复及独立关闭验证。MySQL/PostgreSQL驱动及配置分别实现，一环境选一种，SQLite仅test。

实际Go验证：go test -count=1 -json ./... 为44项PASS（含子测试）、2项SKIP（真实MySQL/PostgreSQL未配置）；go vet PASS；go mod verify PASS；冻结Envelope内嵌及文档副本SHA256保持e4bee2a5dde9696b60c252c713927ba462f46feec751744fde1269838504ed5c；接口清单由Go源码生成。测试使用合成HTTPS OIDC和隔离SQLite，不代表真实公司接入。二进制源码绑定、干净构建、HTTP smoke与SHA256以本轮交付记录为准。

独立审查修复关闭后旧领取重放、UNKNOWN缺少可信恢复、刷新/退出竞态、生产合成身份绑定及PostgreSQL查询参数密码旁路；新增对应回归。Go最终本地代码复审未发现剩余P0/P1。未把本地策略或代码提升为完整运行契约/IT/Owner/Consumer签署。

同步README、架构、API、数据库、开发、目标卡、OpenAPI和冻结报文副本；Go模块锁定go.mod/go.sum，新增配置示例/检查脚本。官方Go便携工具链经SHA256校验；默认模块源DNS不可达后经授权使用goproxy.cn，未关闭TLS或模块校验、未改系统网络。

状态分别报告：Go LOCAL_CODE_BUILD与真实数据库兼容分开；真实UAC/NAS/数仓/Runtime NOT_TESTED，正式RELEASE_CANDIDATE待必要环境证据，PRODUCTION_DEPLOYED/LIVE=NOT_RUN。仅功能分支提交推送，不合并/发布/部署、不修改其他仓库或生产数据。以下历史条目保留。

## 2026-11-05 · V1.0 文档基线
新增 AGENTS、README、应用技术文档和 .gitignore。无业务代码、数据库变更或部署。验证记录见初始化交付报告。

## 2026-11-05 · OPS_PLATFORM_GOVERNANCE_REMEDIATION_V1（待 PR 审核）
补齐全局 AGENTS 完整正文的八步必读链、Private 读取失败阻断和阶段/授权核对；同步 README。无业务代码、无部署、无项目阶段提升，文档仍为 DRAFT。另补充 core API 契约设计草案与开发准入流程。

## 2026-11-09 · OPS_PLATFORM_GOVERNANCE_ALIGNMENT_V2（PR #1 修订，待复审）
修正 AGENTS、README 和应用架构的当前权威引用为文档中心 main 上 V1.1 正式规划；按索引同步 BASELINE / CONFIRMED_BY_USER，DEVELOPMENT 和 RELEASE 仍 NOT_GRANTED；保留八步实读链及全局 Skill 门禁、Private fail-closed、API 消费者兼容与数据库边界。同步 core API 草案依据和 DEVELOPMENT 的旧阶段表述，不改变接口设计。文档中心与 PR #2 只读，未开发业务或合并 PR。验证结果在本 PR #1 本轮静态检查记录中登记；文档静态 PASS 不代表业务 T1-T4 运行测试 PASS。

本轮实际验证：统一文档静态检查 686 项 PASS，包含六仓历史问题复现、V1.1 main 目标/锚点实读核对、阶段/授权一致性、八步链、修改范围与敏感特征检查；增量及完整 PR diff 的 git diff --check 均 PASS。业务 T1-T4 运行测试未执行，部署/LIVE 未开始；此结果不代表最终 ChatGPT 复审通过。

## 2026-11-06 · OPS_PLATFORM_V1_1_FULL_ARCHITECTURE_ALIGNMENT（文档候选）

将当前架构与治理阅读引用指向文档中心 V1.1 候选，登记用户“全部代码未开发”的真实现状及协议未冻结/阶段待确认；补充本应用 Runtime/资源/业务职责边界和实现前置。未复制全局架构/Skill，未修改 ADR、业务代码、数据库或部署；业务实现 NOT_STARTED，T1-T4 NOT_TESTED。
验证：Python 标准库静态检查 PASS（7 份 Markdown 元数据、56 项相对/候选路径及锚点）；git diff --check PASS，仅修改 Markdown。候选链接按本地文档中心内容核验，远端存在性由主 agent 推送后单独回读。CORE-01 至 CORE-16 的接口正文逐项与起始 HEAD 比较完全一致。未运行应用或业务测试，文档检查不能替代集成或 LIVE。提交与 PR 由主 agent 完成后绑定交付记录。

## 2026-11-06 · BASELINE 与执行协议方向澄清

用户明确当前阶段为 BASELINE：先评审并冻结契约，再决定开发范围；采用 V1.1 正文 EMPLOYEE_AGENT / SERVER_WORKER / SERVER_EPHEMERAL_BROWSER 与 payload_ref。更新当前入口、API 和开发说明中的过时阶段/枚举待裁决表述；细化 schema 仍为 DRAFT / NOT_FROZEN，未授予 DEVELOPMENT 或发布权限。历史治理和先前本轮条目保留。无业务实现、ADR、数据库或部署变更；T1-T4 仍 NOT_TESTED。验证：21份 Markdown（本仓7份）元数据检查 PASS；本仓 56 项相对/候选路径与锚点检查 PASS；git diff --check PASS；历史 CHANGELOG 原条目保留检查 PASS；当前状态过时表述检查 PASS。候选链接按本地文档中心核对，不冒充远端验证。


## 2026-11-06 · Envelope 有限冻结状态同步

按用户批准同步协议1.1-draft.1的 Envelope 结构有限冻结，引用中央唯一冻结记录、Owner 登记、消费者确认矩阵及剩余门禁。ENVELOPE_STATUS=FROZEN_AFTER_APPROVAL；FULL_CONTRACT_STATUS=NOT_FROZEN；AUTH/LEASE/DATABASE/B2_SECURITY=PENDING；CONSUMER_CONFIRMATION=PENDING。岗位已指定，实际姓名 OWNER_UNCONFIRMED，未代替任何负责人或消费者签署。保留历史条目，未改已审核协议文件或扩展冻结至 ARM 新 API/运行语义；当前 BASELINE，无业务开发、ADR、数据库或部署变更，T1-T4 仍 NOT_TESTED。

验证：本仓7份Markdown元数据、70项相对/中央候选路径及锚点检查PASS；git diff --check PASS；历史CHANGELOG原条目保留检查PASS；原已审协议文件SHA256仍为271ee042688d391745decb15b270e60ddae3576e637ccbdc1ddc3b4c55e46feb。候选路径仅按本地文档中心核验，远端回读另报。

## 2026-11-09 · OPS_PLATFORM_V11_PR2_REBASE_ALIGNMENT（待独立复审）

将 PR #2 的三个 V1.1 独有提交 rebase 到已合并 PR #1 的最新 main；保留原治理规则、八步实读链、Skill 1.6.3 门禁和全部历史记录，冲突按文件保留当前治理正文并接续 V1.1 专项内容。中央引用统一使用已合并的文档中心 main，纠正旧候选分支和未合并叙述；上列 2026-11-06 记录为当时历史状态，不作为当前阶段或批准结论。当前 BASELINE / CONFIRMED_BY_USER，DEVELOPMENT / RELEASE 均 NOT_GRANTED；有限 Envelope 结构冻结不等于完整运行契约、安全或生产批准。未变更业务代码、接口字段或实现、数据库、SSO、ADR 状态、部署、main 或原治理分支。

本轮验证：逐文件完整 diff 审查、文档元数据与中央 main 路径/锚点静态检查、敏感特征检查及 git diff --check 通过；原 CORE 契约正文（如适用）、main 治理正文和历史 CHANGELOG 已核对保留。仅为文档验证，T1-T4 业务运行测试 NOT_TESTED；LOCAL_BUILD=NOT_STARTED，RELEASE_CANDIDATE=NOT_CREATED，PRODUCTION_DEPLOYED/LIVE=NOT_RUN。推送、远端 SHA 回读和 PR 描述由主任务统一执行后单独报告，不将本地 commit 当远端完成。

## 2026-11-09 · OPS_CORE_GO_BACKEND_REFINEMENT_V1（仅静态整改）

从功能分支0f98537d8e748108fc6a23444c1b0315266f5ad0出发，以保留双方父提交的merge同步最新main9e4392a5207a8333515fa953310f7e1d6d7448fd，解决README/架构/开发三处文档冲突，保留全部Go实现与历史。继承ADR-019 APPROVED语言分层：Core Go、P1-P4 Python、Portal仅前端。安全同步提交为0dcde68（完整身份以Git记录为准）。

清理AGENTS中已被2026-11-09中心DEVELOPMENT授权取代的旧当前状态、治理任务限定和“尚未开发”指令；按中心main f8f9f9270d47e39f37822a31e59cf52a28a68cba / DOCUMENT_INDEX blob e4af8b0aca043d2ea827c11a0aa4a2c47370593a登记DEVELOPMENT/GRANTED、RELEASE NOT_GRANTED及独立外部门禁。新增本轮禁止任何测试/构建/连接/启动和推送后停止的具体约束。

统一MySQL/PostgreSQL配置字段，移除开发者绝对文件路径与未经批准的公司UAC域名/回调假设；本地存储改为相对进程工作目录的./var/core/files，新增/var/忽略。秘密只保留占位的OS凭据引用；补充源码注释说明路径基准、单方言边界及显式迁移入口，不改变运行行为、模型、HTTP契约或冻结Envelope。

补齐M0 Go技术选型与依赖用途/最低版本/锁定策略；go.mod/go.sum保留，不升级/降级、下载或安装依赖。数据库文档区分当前行锁/幂等实现与真实引擎证据，纠正数据库时间精度、迁移身份检查和错误映射的过度概括，未变更待确认业务语义。同步README、架构、API、数据库、开发、唯一目标卡和静态整改报告。

本轮仅实际执行代码/配置/文档阅读、静态清单及完整Git diff审查；未运行任何测试、go vet/build/mod download、数据库连接或迁移、SQLite验证、UAC/OIDC/API smoke、服务、Docker或部署。TEST_EXECUTION/MYSQL_INTEGRATION/POSTGRESQL_INTEGRATION/UAC_INTEGRATION=NOT_RUN；LOCAL_BUILD=NOT_RUN；RELEASE_CANDIDATE=NOT_CREATED；PRODUCTION_DEPLOYED/LIVE=NOT_RUN；RELEASE=NOT_AUTHORIZED。历史Go测试/构建结果仅绑定0f98537，不能作为本轮通过证据。功能分支代理推送与最终本地/远端SHA由收尾记录回读；不合并PR，推送后等待ChatGPT固定SHA完整Diff复审。

## 2026-11-09 · OPS_CORE_GO_BACKEND_REFINEMENT_V1_FINAL_STATIC_FIX

以 ccfb15945d3d26845c941a6ae23678359af7aa72 为基线，仅将 M0 技术选型中两处开发机绝对路径改为环境无关的工具链安装目录、Go Module 缓存目录（以开发环境 GOMODCACHE 配置为准）及相对定位方法。保留 VERSION 文件内容、依赖调查来源、版本、哈希和全部技术结论；检查整改报告及其他共享文档，未发现需修改的同类开发机路径。其余文档 DOCS_NO_CHANGE：不涉及其内容或使用行为。

本轮仅静态文本与 Git Diff 检查；未改 Go 源码、go.mod/go.sum、数据库模型、UAC 设计或授权。CODE_REVIEW/CONFIG_REVIEW/DOCUMENT_REVIEW=COMPLETED（仅静态）；TEST_EXECUTION/MYSQL_INTEGRATION/POSTGRESQL_INTEGRATION/UAC_INTEGRATION/LOCAL_BUILD=NOT_RUN；RELEASE_CANDIDATE=NOT_CREATED；RELEASE=NOT_AUTHORIZED。逐文件提交，通过指定代理推送并回读远端 SHA 后停止，等待 ChatGPT 对新 SHA 复审；不合并 main，不构建、不启动、不部署。

## 2026-11-09 · OPS_CORE_LOCAL_VALIDATION_V1

用户新授权以956e7bebdecc38e90a3a4179a4eb4d87919602c4执行本地测试/静态检查/构建/loopback合成验证。初始HEAD/远端一致且干净，main仍9e4392a；保留历史，不合并main。使用既有Go1.27.3，GOTOOLCHAIN=local、GOPROXY=off、只读锁依赖、Windows/amd64、CGO=0；不下载安装、升级、降级或tidy。每次进程清空真实数据库测试配置入口，不接真实外部系统。

基线44项测试PASS含子测试、2项真实引擎SKIP，vet/mod verify通过。补8个顶层测试：4个真实TCP合成身份/文件/数仓/ARM链路与4个OIDC安全组，覆盖恢复原browserCookie后的state重放、兑换失败消费、attempt过期、aud/同kid错签名/算法拒绝；全套工作源码55项PASS含子测试、2项SKIP。未删改旧断言、业务源码、模型、依赖或API语义。原StateOneUse缺cookie的覆盖局限由独立新增测试补齐。额外负例确认数仓自管鉴权handler匿名401/无权限403不会写入适配器。

服务与OpenAPI工具预编译成功，临时产物与原OpenAPI/冻结schema逐字节一致；独立二进制在专属SQLite test库完成loopback健康、匿名/伪造身份拒绝、缺OIDC配置拒绝并正常退出0。最终固定提交的干净源码重新执行测试/静态检查/构建、临时比较与二进制运行；实际SHA、产物哈希、覆盖率、命令日志和远端读回由最终本地交付记录绑定。产物不提交Git，不创建正式候选。

失败现场保留：初次PowerShell覆盖率参数展开错误导致整次命令失败，修正调用后重跑；静态路由规则提示数仓直接handler需人工审查，读完整鉴权事务并补网络负例后关闭。未屏蔽测试或降低断言。共享文档保持环境无关路径，历史静态状态与当前本地授权分开；完整结果及未覆盖项见LOCAL_VALIDATION_V1_REPORT.md。

真实MySQL/PostgreSQL/UAC/NAS/数仓/Worker均NOT_RUN；RELEASE_CANDIDATE=NOT_CREATED，PRODUCTION_DEPLOYED/LIVE=NOT_RUN，RELEASE=NOT_AUTHORIZED。功能分支逐文件提交、指定Git代理推送/回读后停止等待独立审核，不进入真实集成或生产。

## 2026-11-09 · OPS_CORE_CONTRACT_GAP_REMEDIATION_V1

从远端main/独立审核源码0254aeca3edcf2ea475f8f76afb2def7ee9f6ec7新建fix/ops-core-contract-gap-v1，保留原功能分支和历史。修复core.go内Auth与requireAdmin将员工数据库查询故障误报401/403的问题，仅ErrRecordNotFound和实际停用/无权限保留原拒绝语义；运行异常经既有错误处理返回脱敏503，响应Envelope不变，不扩大管理员权限。

新增auth_dependency_test.go，先复现四个故障叶子用例失败，再以同一断言验证修复。覆盖正常管理员/员工、停用/不存在、通用包装器第一次读取和管理员第二次读取故障、关闭测试数据库及错误结构/泄漏检查。全套go test -count=1 -json ./...：78 PASS（含子测试）/2 SKIP/0 FAIL；go vet及go mod verify通过。两项SKIP均为真实引擎；没有外部真实集成。临时生成OpenAPI/冻结schema与仓库原字节比较，结果见交付证据；未改路由与冻结执行Envelope。

新增完整READ_CONTRACT_GAP_MATRIX及A/B读取提案。中央API Owner和消费者确认仍PENDING；未注册任何新GET，明确CONTRACT_DRAFT / BLOCKED_EXTERNAL_CONFIRMATION / NOT_IMPLEMENTED，不把Portal需求当冻结授权。同步README/API/架构/数据库/开发文档；模型、迁移及依赖DOCS_NO_CHANGE（结构未变）。真实数据库/UAC/NAS/数仓/Worker/生产NOT_RUN；不创建RC、不合并、不部署；固定SHA及Draft PR由最终Git回读记录绑定，等待ChatGPT独立审核。

补充同根因调用链：mgManage/mgGrant 只对明确 PERMISSION_DENIED/403 进入原委托分支，数据库异常直接传播。新增三个故障注入叶子，修复前分别误报403、继续查询和返回201；修复后503且无Grant持久化，原成功/委托权限由全套回归覆盖。fallback-before.txt保留失败，final-targeted.txt保留修复后结果；最终全套78 PASS（含子测试）/2 SKIP/0 FAIL。

## 2026-11-09 · OPS_CORE_MANAGEMENT_READ_API_V1

从实际main9f9d4282792ed6092db17f9f9df0a50aa9099f7e新建feature/ops-core-management-read-api-v1。实读中央main640d85b713ef62084128727223c4100b2f263ed5中的APPROVED V1.0契约、索引及三角色专项批准（SINGLE_OWNER_THREE_ROLES），不再等待其他人员；中央记录已存在，本轮只改Core。

新增management_read.go三GET：A应用目录LEFT JOIN品牌配置，区分application_active/configured/enabled/真实revision；B1按批准单对象返回真实品牌成员或null投影；B2四模块独立revision/null/父成员及epoch有效性。无模型/迁移/依赖/OIDC/原写接口/requireAdmin/authorize变更；既有模型无法安全表达的委托管理视图fail-closed，当前仅原有效超管读，不假称全部委托范围已支持。

新路由沿既有HMAC分页签名/limit/items规则扩展：A数据库keyset有界LIMIT，B2固定四模块，原mgPage不变；签名上下文和每App有界nonce一次性消费拒绝重放，期限5分钟/10000项、满载503，重启或跨实例继续失败并重新第一页。无业务数据库或审计/幂等写入，无外部adapter调用，不承诺跨页快照/生产多副本cursor。

新增management_read_test.go及pager测试，覆盖三接口正常/未配置/停用/旧epoch/父失效、跨品牌/普通与委托拒绝、数据库查询及JOIN故障503、无写入、A/B2分页末页/上下文绑定/重放/撤权、并发更新的真实版本以及nonce原子消费/容量/到期回收/跨实例拒绝。工作源码全套110 PASS（含子测试）/2 SKIP/0 FAIL；go vet和go mod verify通过。SQLite单连接交错不是MySQL/PostgreSQL并发证据，nonce并发测试不是Go race检测。

Skill原validator81文件PASS，完整162项测试159通过3因主机symlink限制跳过，0失败。临时OpenAPI核对新增3GET/查询参数/响应schema，原50路径完全不变；现53路径/59方法组合，冻结Envelope原字节保持。更新API/缺口矩阵/架构/开发/README/本轮目标与证据，所有历史记录保留且专项批准范围分开。数据库结构未变，DATABASE.md无需同步改表说明。

最终固定SHA从git archive隔离源码复验、Windows/amd64编译、产物hash与远端读回见本轮外部交付记录；不在文档自引用最终SHA。不修改Portal或文档中心，不连真实MySQL/PostgreSQL/UAC/NAS/数仓/Worker；RELEASE_CANDIDATE=NOT_CREATED，PRODUCTION_DEPLOYED/LIVE=NOT_RUN，RELEASE=NOT_AUTHORIZED。逐文件提交、指定Git代理推送、Draft PR后停止等待固定SHA独立审核。

## 2026-11-10 · OPS_CORE_DATABASE_PORTABILITY_HA_V1

实读PR6正式合并62a07aa26cf3a66ca90add0234096d9541de78f4，从实际main新建feature/ops-core-database-portability-ha-v1；原73ffacc功能历史保留。中心main b3455468bf777c26d9637525e77f61893f2cf9e6的ADR020/公共DATABASE APPROVED及DEVELOPMENT授权已核对，本轮仅Core本地代码/测试准备，无其他仓库/生产写入。

先建立DATABASE_PORTABILITY_GAP_MATRIX及唯一目标卡，复用GORM/Session/幂等/审计，三子agent隔离Cursor、HA Session及数据库CAS/suite开发，root统一迁移/CLI/整合。方言层MySQL datetime(6)/LONGTEXT/UTC、PG UTC及ID字节排序；真实引擎事务显式ReadCommitted，幂等原子预留先于锁、revision带PK/旧版本UPDATE不upsert；提交回执丢失返回UNKNOWN且不重试。新增0002_core_ha显式升级、未知/部分迁移拒绝、专用连接advisory lock，无启动DDL或破坏性down。

所有分页签名key改App配置，管理新cursor删除内存nonce，独立DB事务唯一台账+owner确认跨进程防重放；GET只写运营消费台账，不写业务/审计/幂等，TTL5分钟，显式cleanup-auth清理。HA预登记contract绑定DB/source/schema/config/key/storage，启动/每请求只读核对，未来ledger也拒绝；Session沿原DB，transient秘密引用用AES-GCM共享密文store及OS根密钥，生产无HA/localadapter拒绝。并非物理共享库/共享挂载证明，密钥轮换/生产容量另审。

错误分类先以新故障断言复现callback/logout/refresh/mapping误401/404及共享Vault故障误401，再最小修为503，state/刷新消费终态不复活；合成OIDC验证覆盖provider验签后查询异常。MySQL TEXT容量/精度和未来schema门禁经复核补齐。两独立测试进程记录PID，覆盖cursor竞争、幂等同键并发、revision竞争、审计读回、共享Session/密文、kill接续/重启/撤销、错配置/DB目标拒绝和两个pool断连503；只停止测试自建子进程。

工作源码全量167 PASS（含子测试）/5 SKIP/0 FAIL；5项为旧真实数据库2、新真实数据库2和仅子进程运行的fixture入口1。vet/modverify通过，临时OpenAPI与冻结schema逐字节相同；powershell runner仅语法检查，未连接引擎。Skill1.6.3固定manifest/原validator81文件PASS，完整162项159PASS/3主机symlink限制SKIP/0FAIL。最终固定SHA干净源码测试、Windows服务/生成工具构建及产物SHA256由外部交付记录绑定，不在源码自引用SHA。

失败证据保留：新增pager变量声明编译错误已修；首轮双进程SQLite延迟写事务出现503、子测试cleanup过早结束重启节点，修正专属fixture采用显式immediate事务及父级生命周期后原断言通过；commit回执故障fixture指针/Session隔离错误已修，不弱化UNKNOWN断言。OIDC before/after与静态复核如实独立。

真实MySQL/PostgreSQL入口未提供，分别NOT_RUN；SQLite两个独立Core测试进程不替代真实数据库HA/隔离/网络断连证据。NAS/UAC/数仓/Worker/生产NOT_RUN；REDIS_DEPENDENCY=NONE；RELEASE_CANDIDATE=NOT_CREATED；RELEASE/部署/LIVE未授权。源码/脚本/配置/文档逐文件暂存、完整diff/secret复核、代理推送/远端读回/Draft PR后停止，等待ChatGPT对固定SHA独立审核。

## 2026-11-10 · OPS_CORE_CURSOR_CONTRACT_ALIGNMENT_V1

中央管理读取契约V1.1已正式合并36c12d5067af2f6288642bb99a25ab9dc4f5daf9，blob0fcca2ccb08626c64c82650f4c383549d3deb843为APPROVED。实读Index/Owner/Consumer，确认一人三职对唯一cursor_consumptions运营写例外批准；仅Core原PR7分支继续，原HEAD4b55c87与base62a07aa核对，PR仍Draft未合并。本轮不同于ADR020架构方向自动授权，明确由V1.1第十三节授权GET运营写。

原地更新API/架构/数据库当前管理读取说明，删除旧“无任何数据库写入”、内存nonce/mutex/10000上限/跨实例失效当前描述，六项业务只读/唯一运营写边界明确；区分确定未提交可恢复重试、已提交后SELECT503保留消费、commit未知UNKNOWN先核实不猜测/重放。README/开发说明及旧PR6目标卡入口同步标注当前V1.1和历史证据范围。没有更改业务字段/路径/权限、数据库适配、Session、幂等、revision、HA配置、模型/迁移/依赖或冻结Envelope。

唯一生产微调为after将合并条件拆为签名/TTL/上下文三段，满足契约明示顺序，仍在独立运营事务之前拒绝且错误码不变。补充cursor_contract_v11_test.go，18项要求映射于唯一目标卡；正常消费/全业务表快照（含审计/幂等）、拒绝0台账、owner回读错误及错归属rollback、HTTP UNKNOWN不SELECT/不自动重试/不删除、TTL5分钟、GET不清理与过期清理保有效/失败不扩权覆盖。CleanupAuth仅临时合成SQLite单元方法调用，cleanup-auth CLI NOT_RUN，无新增真实清理授权。

工作源码全量197 PASS（含子测试）/5 SKIP/0 FAIL；5项仍为旧/新真实数据库四项及仅子进程运行的辅助入口。既有两个独立Core测试进程并发消费/replay/故障接续回归通过，范围仅SQLite合成。vet/modverify通过；OpenAPI无结构变化，仅静态核对三个路径/DTO/query/schema和原字节，不运行生成器、不覆盖文件；冻结Envelope原字节保持。最终固定SHA干净源码测试/Windows构建/哈希与Git回读由外部记录绑定，不使用旧结果冒充本轮。

新增UNKNOWN测试首轮因注入fixture使用Initialized GORM会话保留前次查询条件误404，保留targeted-v11.log；在注入pool后恢复clone-on-query，原HTTP503/UNKNOWN、一次消费/零结果SELECT断言通过，未改变消费实现或降低断言。Skill完整实读/固定MANIFEST/必需哈希与原validator81文件PASS，162项完整测试159PASS/3主机symlink限制SKIP/0FAIL，原始日志保留。两子agent文档/测试隔离开发、root统一验证与交叉静态复核，不将子报告累加为测试PASS。

MySQL/PostgreSQL分别NOT_RUN，不创建数据库/Redis资源，不执行真实迁移或cleanup-auth、不连接UAC/NAS/数仓/Worker或生产。RELEASE_CANDIDATE=NOT_CREATED、PRODUCTION_DEPLOYMENT=NOT_AUTHORIZED、LIVE=NOT_RUN。逐文件暂存/diff与敏感复核/代理推送/远端读回/更新原DraftPR7后停止，等待ChatGPT对新固定SHA第二轮独立审核，不自动合并或宣称正式Core完成。

## 2026-11-10 · OPS_CORE_COMPLETE_DELIVERY_V1 / M0–M1

实读PR7正式MERGED、第二轮固定HEAD独立COMMENTED复审关闭P1，main合并SHA c7b66613a6e4f736c87604bcbadbf480c7bff0c7冻结为CORE_BASELINE_SHA。无GitHub status/workflow记录，不冒称CI通过；从实际main建立feature/ops-core-elk-logging-v1，旧分支与提交保留。中心main36c12d5 DEVELOPMENT/GRANTED及ADR019/020、管理读取V1.1、公共服务与剩余门禁复核；只改Core日志范围。

本批重新完整读取Skill1.6.3，固定MANIFEST/必需references23/24/25及原validator哈希匹配；原validator81文件PASS，完整162项159PASS/3主机symlink限制SKIP/0FAIL（158.446s）。root、elk_logger、elk_docs隔离文件开发、统一整合测试；包测试的REGISTERED_DAILY_FAILED是预期fixture输出而非本交付登记失败。

新增独立logging包，精确分级JSON文件、显式时区毫秒格式、prod禁DEBUG、受控事件/requestID白名单、目录OS独占锁、日期/大小写前轮替、同卷非覆盖原子rename、重启append/损坏或超限旧文件拒绝。无自动删除/修复、copytruncate、跨卷复制或备用目录。Windows LockFileEx/MoveFileEx与Linux flock/Renameat2使用已有锁定x/sys0.27.0，go.mod仅由indirect改为direct，无版本或go.sum变化。未重写数据库、Session、幂等、revision、HA或业务审计。

CLI serve接入生命周期与HTTP受控结果日志、net/http自由文本诊断安全适配。原始错误、URL/query/body/header/Token/密码不入文件；命令错误只输出固定码。生产serve缺日志配置拒绝、本地日志不能用于production；日志失败不篡改已提交响应，触发HTTP最多10秒宽限停止，关闭文件/锁/连接；底层OS文件I/O阻塞的恢复仍需真实存储平台处置。原三GET/权限/错误Envelope、OpenAPI与冻结文件不改。

用户后续明确“没有，这个我们可以根据日志文档自定，他们就是抓取”，据此不增设额外运维审批；项目选定ops-platform/ops-core、Asia/Shanghai、100MiB阈值、受控event/request_id、同卷唯一归档和14天外部维护保留目标。后者未自动执行，不声称已有保留任务；物理挂载/部署形态/collector跟随和真实采集仍PENDING/NOT_RUN。新增策略、运维确认、差距矩阵、M1目标及总控增量报告，保留M2–M8独立批次门禁。

工作源码全量233 PASS（含子测试）/6 SKIP/0 FAIL：原Core197 PASS/5 SKIP，日志30 PASS/1子进程helper SKIP，入口6 PASS；vet/modverify通过。四个真实引擎入口与两个仅子进程helper跳过。实际临时目录日志双进程隔离、共目录拒绝及kill后重新获取锁通过；权限拒绝、磁盘短写/Sync为明确故障注入，不是Windows原生ACL或真实磁盘满实测。loopback完整serve/健康/日志/优雅停止/锁释放、原HTTP拒绝Envelope保持通过。

初期按原任务设置运维确认引用必填，用户放权后调整为可选追溯，并新增正式配置纯校验测试，不写公司目录。归档早期hardlink方案静态复核后改为非覆盖原子rename以避免双链接窗口；最终测试按实际实现运行，未降低断言。固定SHA干净源码回归/编译/产物hash、静态字节检查、完整Diff/敏感审查和远端读回由本批外部交付记录绑定。

真实MySQL/PostgreSQL/UAC/NAS/数仓/Worker/ELK/公司单副本/真实双节点均NOT_RUN，SQLite与本地日志双进程不替代公司验证。RELEASE_CANDIDATE=NOT_CREATED、PRODUCTION_DEPLOYMENT=NOT_AUTHORIZED、LIVE=NOT_RUN、RELEASE=NOT_AUTHORIZED。M1独立DraftPR后停止ChatGPT审核，不合并、不自动进入M2、不更新CURRENT或清理旧成果。

## 2026-11-10 · OPS_CORE_REQUEST_ID_FIX_V1（M1 独立审核整改）

针对固定SHA f7cd0c5fb0ba15ed1192cf3fa46329577182e33b 的审核意见，将request ID唯一生成点移至App.ServeHTTP，通过私有请求context传给所有响应/错误入口。X-Request-ID、error.request_id和现有Header读取式日志统一；客户端同名Header不被采纳。健康、HA前置拒绝、Auth、管理读取、OIDC及数仓响应传递同一请求；不改变权限、HTTP状态、业务/数据库语义或冻结执行Envelope。

扩展现有真实Core+日志文件组件验收：200/401/403/503、日志/Header/错误三方ID、不同请求不重复及合法32位hex伪造ID拒绝。原实现先失败复现，修复后定向PASS；工作源码全量go test -count=1 -timeout=120s -json ./...为234 PASS（含子测试）/6 SKIP/0 FAIL，vet及mod verify PASS。首条尝试未显式配置既存Module缓存，GOPROXY=off拒绝查找；随后使用已存在的专属缓存，无下载/依赖变化。六SKIP为四真实引擎入口与两子进程helper；本地测试不是GitHub CI通过。

更新API/架构/开发及当前M1目标卡。DOCS_NO_CHANGE：README使用方式未变；DATABASE无表/索引/迁移变化；中心架构/ADR无变化。固定提交导出、干净复验、构建哈希和远端SHA由外部本轮交付证据绑定，不自引用最终SHA。PR8保持Draft；真实ELK、永久挂载、MySQL/PostgreSQL、UAC、真实双副本与生产仍未验证；RC未创建，不合并、不部署、不进入M2，不更新CURRENT或清理历史。

## 2026-11-10 · OPS_CORE_MYSQL_INTEGRATION_V1 准备

从实际main c7b66613a6e4f736c87604bcbadbf480c7bff0c7的独立M3分支，复用已锁定驱动和LoadConfig，新增纯离线cmd/mysql-readiness与目标/脱敏/无拨号测试。当前定向测试通过，原始命令输出在对应批次证据目录，固定SHA回归由总控绑定。用户暂缓真实数据库测试，因此没有连接、实例创建、凭据读取、迁移或实际集成。新增报告明确逐项真实验收仍NOT_RUN、既有suite的覆盖与未覆盖项；不修改业务源码/模型/迁移/权限/Envelope/依赖。独立DraftPR后停审，不合并、部署、RC或LIVE。

## 2026-11-10 · OPS_CORE_ELK_LOGGING_M1_ROUND2

从76bf0981bb4a0375de00e7145b82c4914d8954e5，以merge 28022017d9a7705128322a49da38c7a6bfc81726同步实时main c617437a9ac46999c22808a5e3e851274a6113a1（PR11）。README保留main PR7段与双方M1/M3入口；CHANGELOG/DEVELOPMENT接续双方完整章节，PR11源码/测试/报告不改。原request_id实现及200/401/403/503和伪造ID断言保持原字节。

R2先以新断言复现任意宿主绝对归档被接受，同时记录Windows原IsAbs拒绝合法Linux规范配置。最小修复按配置字段计算唯一正式ArchiveDir，原始值和path.Clean均须等于规范Linux路径；拒绝穿越/点路径/重复分隔符/尾斜杠/大小写和Windows盘符UNC别名。LocalOnly保留原生自定义路径及分离约束；正式Linux路径在Windows只允许纯校验，不创建当前盘目录。无轮替/锁/业务逻辑/权限/身份/数据库/依赖变更。

新增四环境正反例、清理后同义穿越、校验失败无创建、LocalOnly及两个真实配置片段的纯校验；定向通过后全量重跑，最终数量/原始日志/命令退出码、双平台产物SHA256及源码SHA由外部固定记录绑定，不用历史234结果替代。同步策略/环境确认/差距/目标卡/开发与README；API/架构/数据库DOCS_NO_CHANGE（结构与使用契约未变）。真实MySQL/PostgreSQL/ELK/UAC/NAS/永久挂载/真实双副本仍NOT_RUN；不合并PR、不创建RC、不部署、不进入M2，原PR8保持Draft等待独立复审。

## 2026-11-10 · OPS_CORE_BRAND_MANAGEMENT_V1

从实时origin/main c7b66613a6e4f736c87604bcbadbf480c7bff0c7新建feature/ops-core-brand-management-v1独立worktree；实际核对PR7 merged与同一merge SHA，不继承ELK/UAC/数据库并行分支。中央main36c12d5登记DEVELOPMENT/GRANTED及ADR019/020/管理读取V1.1实读。Skill1.6.3固定MANIFEST f70b17c209046cd9adce02cc3fccccc59bdd7eec83ff5c8aa1f9505a4bef6b59、关键文件hash、原validator81文件PASS；完整162项159通过3主机symlink限制跳过，无失败。

复用Brand/Name/ID、requireAdmin、品牌成员、epoch、CAS、幂等/事务与审计；扩展可空正式名、多别名、核实状态与搜索、单品牌详情。旧name/status保持，新增display_name/brand_status兼容映射，写冲突拒绝。名称/别名通过唯一归一化哈希保留+owner回读保护，并按排序获取保留避免不同顺序锁冲突；组合别名只精确关联两个指定独立品牌，不生成组合品牌，不模糊合并。新增四类品牌审计及前后摘要/revision/request_id；GET不写修改审计，事务审计失败回滚业务及保留词。

0003_brand_master为显式品牌schema增量，旧数据先冲突/合法性预检，PENDING回填，不改ID/revision/epoch/关联；无候选导入、真实数据清理或自动权限。候选JSON及Schema准确26条，妮维雅排除，official_name均null、VERIFIED仅负责人确认，不虚构官方核验。用户针对两条ledger限制另行明确授权ha.go最小schema兼容例外；严格完整三版本+新增品牌结构，缺失/未知仍拒绝，不改Session/Cursor/双副本机制。现有双进程测试仅将brand.create断言同步为要求的BRAND_CREATED，不降低并发/回读断言。

开发过程失败保留：迁移尚未集成时首轮品牌POST因缺claims表503；集成后修复。停用epoch后的新测试误期望403，改为原隐藏策略404，权限代码未改。全量首轮双进程审计断言使用旧brand.create失败，按品牌新审计契约更新后复验。相关日志位于外部artifact目录。

工作源码全量Go回归通过、vet通过；modverify、固定SHA干净archive复验、构建、OpenAPI生成比对及hash见外部固定源码交付记录（最终SHA与PR在Git/外部报告绑定，不写自引用）。文档同步README/ARCHITECTURE/API_CONTRACT/DATABASE/DEVELOPMENT/CHANGELOG及专项目标/差距；OpenAPI仅品牌三路径变更，冻结执行Envelope原字节不变。未新增依赖、适配器、CI，不修改其他仓库。真实MySQL/PostgreSQL、UAC/NAS/数仓/Worker均NOT_RUN；本地组件结果不是生产兼容证明。RELEASE_CANDIDATE=NOT_CREATED；PRODUCTION_DEPLOYED/LIVE=NOT_RUN。最终逐文件暂存/完整diff/敏感扫描、commit/push/远端回读、独立Draft PR后停止等待ChatGPT审核，不合并或部署。

品牌复核增量：正式名称A→B解码到新指针，审计before保留A；aliases仅接受数组，显式null拒绝422，省略不变/默认[]。新增不同品牌并发争抢同一归一化名称/别名断言，仅一方成功，败者不遗留品牌/名称保留/创建审计。

## 2026-11-10 · OPS_CORE_BRAND_MANAGEMENT_V1 PR9 R1/R2/R3 整改

在原feature/ops-core-brand-management-v1独立worktree从固定f43896eabf9c8afae7a150b165b10dd21521e623继续；实读PR9完整Diff、远端main c7b6661与中央main36c12d5，初始HEAD/基线/clean一致。Skill1.6.3固定MANIFEST/关键文件hash/原validator81文件PASS；本轮完整162项159PASS/3主机symlink限制SKIP/0FAIL，日志保存，不改Skill。

R1先复现客户端合法X-Request-ID进入审计、Header与错误Envelope ID不一致；HTTP入口一次生成服务端ID，以私有context和请求级ResponseWriter传递，error/respond及品牌审计取同值，忽略输入Header及内部附带Header覆盖。app.go只增加初始化一行；旧Envelope字段/业务码/事务、权限和幂等不改。新增创建/修改（含同请求两条审计）、伪造/独立ID、错误/早期HA错误、普通健康/默认路由与直接错误helper测试。

R2只追加华润零售→华润、Columbia→哥伦比亚，Schema要求两别名，26个品牌/其他字段/组合关系不变。新增缺别名校验失败及四种名称同ID无重复搜索测试，无自动候选导入/ID/授权。R3先复现6种坏Schema旧校验误通过，再检查key_hash实际单列主键：SQLite读取PK ordinal，MySQL读ColumnTypes及PRIMARY索引，PG读锁定驱动的约束元数据；缺失/错误/复合/未知均拒绝，不修Schema。中途负例暴露SQLite锁定DDL解析器漏带空白的复合PK后续成员，改用真实PRAGMA信息后通过，失败日志保留。未改HA版本链、Session/Cursor/双副本机制、数据库适配器或依赖；ha.go字节保持。MySQL/PG metadata合成用例不代表真实引擎通过。

本轮原始前后失败/成功日志和最终固定SHA干净归档验证、命令/退出码、Windows/Linux CGO0产物哈希、OpenAPI/冻结Envelope/未授权文件字节核对保存在D:/AI_DEV/artifacts/ops-core/brand-management-v1-pr9-r1-r3。工作树全量回归与最终固定源码结果分别记录，不用旧测试替代。Linux仅交叉编译，未在目标系统运行。README及中央DOCS_NO_CHANGE：无新增入口/安装用法/全局架构决策；更新受影响API/架构/数据库/开发/唯一目标卡和本CHANGELOG。真实MySQL/PostgreSQL均NOT_RUN，无其他应用/并行任务写入、公司接入/RC/部署/LIVE。仅原分支逐文件提交、推送/远端读回、更新原DraftPR9后停止，等待ChatGPT第二轮独立审核。

## 2026-11-10 · OPS_CORE_PR8_ADAPT_PR9_V1

原PR8 head51eea9ea与main cb493863安全merge，保留PR9品牌/0003迁移/Schema/OpenAPI及完整历史。冲突逐文件处理，API/架构/CHANGELOG/开发说明保留双方有效章节；Core源码以main原请求ID实现为准，仅保留M1配置字段及校验。删除PR8 requestIDKey/withRequestID/requestID、error/respond额外请求参数和相邻传递；request_id.go、beginRequest、serverRequestID、品牌审计及业务权限/revision与HA/UAC/数据库实现不改。

ELK包装继续只采集HTTP状态并读取Core响应Header，未新增ID生成/覆盖。新增六组组合集成测试，通过真实App.ServeHTTP和日志中间件覆盖200/401/403/503、客户端伪造、创建/修改的双审计、Result.Headers覆盖、并发、HA前置拒绝与日志失败后已提交响应保留。原日志实现/严格归档/锁与轮替原字节保留。定向已通过；最终固定源码全量结果、命令/退出码、Win/Linux产物与OpenAPI/Envelope/业务字节核对由本轮外部记录绑定，不复用旧SHA计数。

同步当前API/架构/开发/目标卡，README与DATABASE不需额外修改（main内容保留、没有新增使用/数据变更）。只更新原DraftPR8；不改其他分支、不合并、不创建RC、不部署、不进入M2。真实接入全部NOT_RUN；等待ChatGPT固定SHA独立审核。

## 2026-11-10 · OPS_CORE_MAIN_REQUEST_ID_REMEDIATION_V1

基于实时main `c0103f1126de7d90bb4d8aa241ae12d32e9a4eda` 建立独立修复分支；保留PR9的request_id.go、App.ServeHTTP入口/响应封装及已合并日志实现原字节。先以实际App.ServeHTTP+serviceLogs.handler复现三处armUnknown错误ID不一致及并发失败，再只给armUnknown及三个调用点传入serverRequestID，并将同值写入automation.expiry审计details。HTTP503、OUTCOME_UNKNOWN/UNKNOWN/retryable=false、事务、资源隔离和账号锁逻辑不变；无新路由/字段结构、权限、模型/迁移或依赖变化。

新增cmd/core/automation_request_id_integration_test.go：领取已有过期租约、幂等返回后再次检查租约过期、续租过期；覆盖服务端ID/伪造输入拒绝、Header/Envelope/真实JSON文件日志/审计关联、6并发隔离、UNKNOWN持久化及账号锁保留。第二领取路径用一次性GORM查询回调注入两次读取间的租约过期，只作用于合成fixture，不改变生产时钟或业务实现。定向测试已通过；完整回归、vet/modverify、固定SHA干净Windows构建/Linux交叉编译、临时OpenAPI及冻结Envelope核验由本轮外部交付记录绑定，Linux编译不代表Linux运行。严格先修复及定向验证后更新README过期main基线与本条记录。

DOCS_NO_CHANGE：API_CONTRACT/ARCHITECTURE已规定同一服务端请求ID，本轮只是兑现既有契约；DATABASE/DEVELOPMENT无结构或开发入口变化；中央文档/ADR不受影响。真实MySQL/PostgreSQL/UAC/NAS/数仓/Worker/ELK采集均NOT_RUN；逐文件审查/提交、指定代理推送回读、独立Draft PR后停止等待固定SHA复审，不改main、不合并、不创建RC或部署/LIVE。

## 2026-11-10 · OPS_CORE_COMPLETE_DELIVERY_V1 / M2

从main c7b66613a6e4f736c87604bcbadbf480c7bff0c7在独立worktree并行开发M2。用户明确UAC需其BEE申请并暂不真实测试，本批新增默认离线配置验证、显式批准通信预检工具，保持原OIDC适配/权限/Session/模型/迁移/依赖/OpenAPI/冻结Envelope不变。TLS证书验证、无重定向/凭据/body、阶段超时/响应上限、同源HTTPS端点策略与脱敏状态报告具合成TLS/CLI回归；真实DNS/TCP/TLS/Discovery/JWKS/登录全部NOT_RUN。当前Skill gate原validator与完整suite通过，最终固定SHA测试、构建hash及DraftPR由外部交付记录绑定。不合并/部署/RC/LIVE。

M2工作源码实际验证：go test -count=1 -timeout=120s -json ./... 为233 PASS（含子测试）/5 SKIP/0 FAIL（原Core197/5，预检29/0，CLI7/0），go vet ./... PASS。五SKIP为四个真实引擎入口和仅子进程helper；真实UAC全阶段NOT_RUN。原始输出及命令记录见本批外部agent-tests.log / agent-vet.log；最终固定SHA复验由主agent记录。

M2复核修复：初始client.Do错误统一TLS FAIL，合成TLS已成功但响应头超时的新增断言先FAIL（保留tls-header-timeout-before.log）。最小增加并发安全httptrace握手状态，只在真实观测握手失败时记FAIL，已验证握手保持PASS，未观测为UNKNOWN；Discovery失败单独记录，固定脱敏错误码不变。定向证书拒绝/延迟头断言复验通过，最终全量结果见agent-tests-final.log；没有真实网络联调。

总控交叉复核补充：TLS成功仅由实际请求连接GotConn的已验证tls.Conn证明，HTTPS代理外层握手不单独证明源站TLS；新增outer-proxy trace负例通过，不联系真实代理/UAC。

## 2026-11-10 · PR #10 P1整改

保留历史合入main c617437a9ac46999c22808a5e3e851274a6113a1。安全复现：注入失败transport确认旧路径仅凭任意ref即尝试调用，断言FAIL且未真实触网；现公开Check/CLI无条件禁用execute，runner迁到测试文件保留原loopback TLS断言；补外网/私网/link-local/loopback/解析变化目标拒绝，原OIDC与权限不改。真实UAC NOT_RUN，固定源码验证与普通推送回读由本轮交付记录绑定。

## 2026-11-10 · PR10_SECOND_REVIEW_ALIGNMENT_V1

针对独立审核issuecomment-6766732532，原PR10分支从a24bdf827acc463d39a295602af5202288df5eed以保留历史merge同步实时main e1584230675b8deddb37cadd936214cd09033a75。保留当前main的品牌/日志/request_id修复及PR10已审核的离线代码。原c617同步记录仅为历史，不代表当前main。直接修正UAC报告A2/A3/调用链/使用段、DEVELOPMENT M2段、README/ARCHITECTURE当前描述；公开CLI/Check始终离线，execute/ref不授权真实通信，私有TLS/Discovery runner仅供合成测试。未来开放需另行实现可信目标准入并授权，不通过补填ref启用。

无新增源码/测试/依赖/模型/迁移/API/Envelope修改（同步main引入其既有代码除外）。本轮固定SHA重新执行全量Go测试/vet/modverify、Windows服务/UAC/OpenAPI构建及临时生成/冻结字节核验，实际结果由本轮外部交付证据绑定，不复用旧269计数。真实UAC/数据库/NAS/ELK等NOT_RUN；普通代理推送更新原Draft PR10，等待第二轮固定SHA独立审核，不合并、RC、部署或LIVE。API_CONTRACT/DATABASE无契约或模型变化，DOCS_NO_CHANGE。

## 2026-11-10 · OPS_CORE_POSTGRESQL_INTEGRATION_V1 准备

从实际main c7b66613a6e4f736c87604bcbadbf480c7bff0c7的独立M4分支，复用已锁定驱动和LoadConfig，新增纯离线cmd/postgres-readiness与目标/脱敏/无拨号测试。当前定向测试通过，原始命令输出在对应批次证据目录，固定SHA回归由总控绑定。用户暂缓真实数据库测试，因此没有连接、实例创建、凭据读取、迁移或实际集成。新增报告明确逐项真实验收仍NOT_RUN、既有suite的覆盖与未覆盖项；不修改业务源码/模型/迁移/权限/Envelope/依赖。独立DraftPR后停审，不合并、部署、RC或LIVE。

## 2026-11-10 · PR #12 合并前整改

OPS_CORE_PR10_12_13_14_15_16_MERGE_REMEDIATION_V1：原分支保留历史合入最新main `c617437a9ac46999c22808a5e3e851274a6113a1`，按段保留双方共享文档及已合并MySQL说明。MySQL和PostgreSQL两个离线工具并存，真实PostgreSQL不连接，生产数据库适配不改。串行本地全量Go预检通过；最终固定源码测试、vet、mod verify、Windows构建与远端SHA在本轮外部交付记录绑定，旧结果不冒充新SHA验证。真实外部集成NOT_RUN；普通推送更新原Draft PR，等待独立复审，不合并/RC/部署/LIVE。

## 2026-11-10 · PR #12 第二轮基线同步

PR12_SECOND_REVIEW_ALIGNMENT_V1：原 HEAD `d305845daebeb84be08e250323ac3b79f49219a6` 以保留历史的 merge 同步本轮 main `0d04bd28de8fad1a2c946b0adb46751489c7f3e9`。上述 c617 等 SHA 为历史批次基线。逐段保留双方文档，包括 MySQL 离线核对、M1 日志、品牌管理、服务端 request_id 及 M2 UAC 网络关闭说明。PostgreSQL 离线工具及测试保持原字节；本轮不重新开发 M4，不修改生产数据库适配器、权限、Session、Cursor、幂等、API 或冻结 Envelope。

本轮最终提交从干净 Git archive 重新执行全量 Go 测试、vet、mod verify、Windows/amd64 服务及 MySQL/PostgreSQL/OpenAPI 工具构建、OpenAPI 与冻结 Envelope 字节核验；具体结果、命令、退出码、跳过原因、产物 SHA256 和远端回读绑定于本轮外部固定 SHA 交付记录，不使用历史通过数量替代。真实数据库连接/迁移、UAC、NAS 等仍 NOT_RUN；保持原 Draft PR，等待独立审核，不创建 RC、不合并、不部署或 LIVE。

## 2026-11-10 · OPS_CORE_PR10_12_13_14_15_16_MERGE_REMEDIATION_V1 / PR #13

原功能分支以非快进 merge 合入 main `c617437a9ac46999c22808a5e3e851274a6113a1`，README 冲突按段保留双方内容；完整保留已合并的 MySQL 离线检查、双进程 SQLite 测试及历史说明。无生产 Go 代码、测试断言、Session/Cursor/幂等/负载均衡实现、模型、依赖、OpenAPI 或冻结 Envelope 变更。计划按本轮固定源码重新运行全量 Go 测试、vet、mod verify 和 Windows 构建，实际结果与 SHA/日志由外部交付记录绑定，未执行结果不预填 PASS。真实数据库与公司 LB NOT_RUN；普通推送更新原 Draft PR，等待独立复审，不合并、RC、部署或 LIVE。

## 2026-11-10 · OPS_CORE_PR13_M5_SECOND_REVIEW_V1

针对 PR13 独立审核 issuecomment-6767687299，原 HEAD `f07272b0d560a0de01241b48c7dc4186d2002551` 以双父 merge 同步本轮最新 main `1301e230207cfa8937e6c2d9bc3a00f1b702aad8`，不改写历史。README 的过期基线段采用当前 main 正文；其余追加章节冲突保留双方内容，保留 MySQL/PostgreSQL 离线工具与已合并日志、品牌、UAC 和 request_id 修复。M5 报告区分初始批次及当前同步范围。

先保留旧断言在合并工作树运行 M5 两项定向：真实本机双进程品牌操作后旧 brand.create 查询触发 duplicate/lost audit；未知写不重试测试通过。随后仅将 two_replica_runtime_test.go 中该查询动作改为 BRAND_CREATED，计数精确为 1、错误判断、Session/Cursor/幂等/撤权/故障切换/重启断言和夹具均保持原样。修复后 M5 两项及原 TestHATwoIndependentProcesses 的五个子场景定向通过；前后原始输出保存在本轮外部证据中。不反向修改 PR9 生产品牌审计契约。

最终提交以干净 git archive 新执行 M5 定向、全量 Go 回归、vet、mod verify、Windows/amd64 CGO0 构建及版本 SHA 回读、临时生成 OpenAPI 与冻结 Envelope 字节核验；实际数量、命令/退出码、产物 SHA256 和远端读回绑定外部固定 SHA 记录，不复用旧210通过结果。生产代码、模型/迁移、依赖、API、权限与冻结结构均无本轮额外变更；ARCHITECTURE/API_CONTRACT/DATABASE 为 DOCS_NO_CHANGE。原 Draft PR 普通代理推送后等待独立复审；真实 MySQL/PostgreSQL、公司 LB/UAC/NAS 等 NOT_RUN，不创建 RC、不合并、不部署或 LIVE。

## 2026-11-10 · 共享文件组件验证（M6）

仅新增共享临时目录/SQLite双App组件回归，复用原文件接口；真实NAS按用户指令暂缓，生产本地适配器仍拒绝。详见[共享文件报告](SHARED_FILE_STORAGE_REPORT.md)。实际测试/固定SHA由外部批次记录绑定，不以文档草案或合成测试冒充真实集成。独立DraftPR，等待ChatGPT审核，不合并/部署/RC/LIVE。

本批工作源码实际验证：201 PASS/5 SKIP/0 FAIL；go vet通过，真实NAS/身份/数据库未执行；最终固定SHA与构建证据由独立外部批次记录绑定。

## 2026-11-10 · PR #14 合并前整改

OPS_CORE_PR10_12_13_14_15_16_MERGE_REMEDIATION_V1：原分支保留历史合入最新main `c617437a9ac46999c22808a5e3e851274a6113a1`，按段保留双方共享文档及已合并MySQL说明。共享本地文件合成测试、权限/撤权/幂等、孤立证据保留及生产local拒绝保持，不新增NAS provider。串行本地全量Go预检通过；最终固定源码测试、vet、mod verify、Windows构建与远端SHA在本轮外部交付记录绑定，旧结果不冒充新SHA验证。真实外部集成NOT_RUN；普通推送更新原Draft PR，等待独立复审，不合并/RC/部署/LIVE。

## 2026-11-10 · PR #14 第二轮基线同步

OPS_CORE_PR14_M6_SECOND_REVIEW_V1：原 HEAD `42acec109252fb367896e06c85ebd2453e4ca518` 以保留历史的双父 merge 同步本轮 main `f638454d6060372a6db0f2976971262b53739815`。上文 c617/c7 为历史批次基线，不是当前 main。双方有效文档、M6 测试及历史证据保留；主干已合并的品牌、权限、request_id、日志、UAC、MySQL/PostgreSQL 离线工具和修复后的 M5 测试均保留。M6 仍是同进程两个 App/独立连接池/共享临时目录与 SQLite 组件测试，不能因为主干包含 M5 就声称 M6 文件链路已通过两个 OS 进程或真实 NAS 验证。

本轮仅同步及修订四份文档，shared_file_storage_test.go 原字节不变；不改生产 files.go、文件 API、权限、数据库适配器、模型/迁移或依赖，不新增 NAS provider、自动 GC 或删除未索引文件/历史证据。最终提交从干净 archive 新执行 `go test -count=1 -timeout=120s -run TestSharedFile -v ./internal/core`、全量 Go 回归、vet、mod verify、Windows/amd64 构建、临时 OpenAPI 与冻结 Envelope 字节核验；实际结果、跳过原因、源码/产物 SHA256 和远端回读绑定本轮外部交付记录，不复用旧212通过数量。真实 NAS/数据库/UAC等仍 NOT_RUN；保持原 Draft PR，等待独立复审，不合并、不创建 RC、不部署或 LIVE。

## 2026-11-10 · 委托管理读取权限设计（M7）

仅交付委托管理读取CONTRACT_DRAFT和当前拒绝路径回归；不新增动作、接口、模型或扩大权限。详见[权限设计](DELEGATED_ADMIN_READ_DESIGN.md)。实际测试/固定SHA由外部批次记录绑定，不以文档草案或合成测试冒充真实集成。独立DraftPR，等待ChatGPT审核，不合并/部署/RC/LIVE。

本批工作源码实际验证：206 PASS/5 SKIP/0 FAIL；go vet通过，真实NAS/身份/数据库未执行；最终固定SHA与构建证据由独立外部批次记录绑定。

## 2026-11-10 · PR #15 合并前整改

OPS_CORE_PR10_12_13_14_15_16_MERGE_REMEDIATION_V1：原分支保留历史合入最新main `c617437a9ac46999c22808a5e3e851274a6113a1`，按段保留双方共享文档及已合并MySQL说明。权限提案保持CONTRACT_DRAFT及当前拒绝回归，三个管理GET权限和动作注册不变，新委托范围未实现。串行本地全量Go预检通过；最终固定源码测试、vet、mod verify、Windows构建与远端SHA在本轮外部交付记录绑定，旧结果不冒充新SHA验证。真实外部集成NOT_RUN；普通推送更新原Draft PR，等待独立复审，不合并/RC/部署/LIVE。

## 2026-11-10 · PR #15 第二轮基线同步

OPS_CORE_PR15_M7_SECOND_REVIEW_V1：原 HEAD `cd16db9333e256bef0fd7f6b1b06aca36b8fdf20` 以保留历史的双父 merge 同步本轮 main `f72e16a098cbe7bc1266b47f553f60e716c36ec3`。上述 c617/c7 为历史批次基线，不是当前 main；双方文档、原拒绝测试及历史证据保留。主干已合并的品牌、request_id/日志、UAC、MySQL/PostgreSQL 离线工具、M5/M6 测试均保留。本轮只主动修订四份文档，拒绝路径测试与旧 HEAD 原字节一致，当前 main 的所有生产代码、动作注册、路由、API、模型/迁移、依赖和权限判断原字节保留。

新委托管理读取继续 CONTRACT_DRAFT、IMPLEMENTATION=NOT_IMPLEMENTED、PERMISSION_OWNER_APPROVAL=PENDING；既有 IMPLEMENTATION_STATUS=NOT_IMPLEMENTED_NEW_SCOPE 同义限定于新增委托范围。不同于现有已实现的超管管理读取，本提案没有获准或实现委托新能力；写动作不能推导读取权限，不新增路由、权限动作、模型、迁移或生产代码，不扩大管理员范围。最终固定 SHA 从干净 archive 新执行拒绝路径定向、全量 Go 回归、vet、mod verify、Windows 构建和临时 OpenAPI/冻结 Envelope 字节核验，实际结果及远端回读由本轮外部记录绑定，不复用旧217通过数量。保持原 Draft PR，等待第二轮独立审核；不合并、不创建 RC、不部署或 LIVE，真实外部集成 NOT_RUN。

## 2026-11-10 · PR #16 输出安全整改

本轮合入main `c617437a9ac46999c22808a5e3e851274a6113a1`，保留MySQL离线工具与本分支证据SHA256/祖先校验。P2复现：旧输出入口会覆盖合成临时哨兵文件；现要求显式 `--report-dir`，目录必须已存在并与仓库、证据根及manifest目录分离，不允许交叠、路径穿越、符号链接或Windows junction（含祖先）。`--output`仅接受该目录下单个全新 `.json` 文件，可传文件名或目录内绝对路径。默认不覆盖，不提供覆盖开关。先写同目录自有临时文件并flush/fsync，再以硬链接原子、不替换地发布；文件系统不支持时安全失败，不降级覆盖。仅清理自己临时文件，不删除既有证据。使用者须保证报告父目录稳定并受信任，不承诺抵御可并发替换本机目录的攻击者。

调用：`python -B -X utf8 scripts/check_delivery_evidence.py --manifest <manifest.json> --evidence-root <证据根> --repo <源码根> --expected-source <SHA> --report-dir <已存在的专用报告目录> --output <新报告.json>`。旧调用必须补报告目录。写入正常BLOCKED报告仍退出3；已有目标、非法输出或写入失败退出2，不能将工具执行成功当综合验收PASS。新增输出/覆盖/目录边界/链接元数据/写故障/目标竞争测试后本地14项Python测试通过；真实Windows junction未实测。固定SHA Go/vet/verify/Windows与生成器字节对照以本轮外部记录为准。综合验收仍BLOCKED，真实外部集成NOT_RUN，不合并、创建RC或部署。

## 2026-11-10 · PR #16 第二轮主干与验收状态对齐

OPS_CORE_PR16_M8_SECOND_REVIEW_V1：原 HEAD `fbce30da064e8796e697ebc50246afc1ecbe7076` 保留历史合入本轮 main `b182037186d702e1d18daaa96475f190dd16b096`。PR #8–#15 已正式合并；旧 c7/c617、初始未整合描述及旧测试数量仅作历史。PR #16 自身仍是 Draft、未合并。M7 仅提案和拒绝回归进入 main，CONTRACT_DRAFT、IMPLEMENTATION=NOT_IMPLEMENTED、PERMISSION_OWNER_APPROVAL=PENDING，不代表新权限批准。

本轮只修订五份状态/共享文档，证据检查器及14项Python测试（含P2输出安全修复）原字节不改，生产Core/依赖/API/权限/模型/迁移及冻结Envelope原字节保留。最终固定SHA从干净archive新跑Python14项、Go全量/vet/mod verify、Windows构建、临时OpenAPI/冻结字节核验，并用真实已合并M1–M7来源/历史本地回执和本地Git祖先执行检查器，外部UAC、MySQL、PostgreSQL、NAS、ELK、Portal HTTPS、真实双节点仍NOT_RUN；DELEGATED_PERMISSION_APPROVAL为BLOCKED，综合验收仍BLOCKED。实际命令/结果/哈希及远端回读由本轮外部记录绑定，旧报告不冒充新SHA测试。保持原Draft，等待第二轮独立审核，不合并、RC、部署或LIVE。

## Core 工程修复复审 · HA 契约检查

HA 契约读取失败或请求取消时返回脱敏 DEPENDENCY_UNAVAILABLE。成功读到的契约与预期不一致时仍返回 HA_CONTRACT_MISMATCH。HTTP 503 与错误信封沿用原有结构。

## OPS_CORE_ENGINEERING_REMEDIATION_V1_REVIEW · PR #19 授权查询整改

品牌列表、成员关系和授权配置、数仓权限及自动化资源查询区分记录不存在和数据库故障。定向 GORM 故障注入覆盖九个查询点。数据库故障返回脱敏 503，明确缺失沿用既有拒绝语义。品牌列表故障用例在已收集第一条可见品牌后注入故障，验证接口不会返回部分结果。固定 SHA 组合验证见本轮交付证据。

## OPS_CORE_ENGINEERING_REMEDIATION_V1_REVIEW · PR #21 本地文件盘点目标限制

盘点命令在读取凭据或打开数据库前验证目标。SQLite 仅接受已存在的本机只读数据库。MySQL/PostgreSQL 仅允许 test 模式、数值回环 TCP、专属 ops_core_test_ 库及限定连接选项。隔离 SQLite 和离线拒绝路径的定向测试通过，真实 MySQL/PostgreSQL 集成未运行。

## OPS_CORE_ENGINEERING_REMEDIATION_V1_REVIEW · 五批组合

在独立审核分支汇集 PR #19、#20、#21、#22 和 #23。OIDC 的 HA 凭据清理在请求取消后使用独立五秒时限，清理故障使用既有 operation_failed 事件与服务端 request_id。维护命令及本地文件盘点共用命令级信号 Context。保留审计查询的既有分页及 Cursor 语义。

## OPS_CORE_CLOSURE_DEPENDENCY_P2 · 自动化关闭账户锁读取

基线为 PR #24 合并提交。合成故障复现了 HTTP 200、执行转待复核、资源隔离，以及关闭审计和幂等记录写入。账户锁查询发生依赖故障时，关闭事务现返回脱敏 503 并回滚。账户锁缺失和 fence 不匹配继续按原规则隔离。新增回归验证事务无副作用、数据库恢复后原键成功关闭、重复提交仅回放一次已持久化的结果。外部集成仍待单独验证。

## OPS_CORE_LEASE_WAREHOUSE_DEPENDENCY_P2 · 租约与数仓依赖错误

基于 PR #25 合并后的 main。修复领取重放、续约、报告和员工 Agent 绑定的数据库错误误报。到期协调在资源查询失败时整体回滚，避免只推进执行状态。数仓数据集、授权、批次受理和操作回读返回准确的依赖错误，保留既有缺失、重复冲突和 UNKNOWN 语义。合成故障回归核对协调批次回滚及数仓受理失败不调用外部写入。真实引擎和外部适配器仍待验证。

## OPS_CORE_FILE_AUDIT_DEPENDENCY_P2 · 文件授权与正式审计依赖错误

文件授权签发、重放和下载的授权查询故障，以及正式审计接收的应用查询故障，均返回脱敏 503。隔离 SQLite 回归覆盖错误分类、取消、写入回滚、恢复后幂等和实际缺失、过期、模块不匹配的拒绝语义。公开接口与冻结 Envelope 保持原结构。真实数据库及外部适配器仍待验证。


## 2026-11-11 · OPS_CORE_RELIABILITY_REMEDIATION_V1 基线建立

基于 PR #27 合并后的 main **66433110c63e7fe0f1ca6ed733c6db77b436ce2e**，重新读取并核对用户提出的 17 项可靠性问题，建立唯一状态基线与 A-F 六批整改顺序。确认 #8 已由 PR #26 修复；#4/#5 为部分修复；#3 需 Product Owner 决策；其余 OPEN 状态、准确源码位置、预计修改文件、验收门禁和 Phase 1 Exit Criteria 见 **docs/OPS_CORE_RELIABILITY_REMEDIATION_V1.md**。本提交仅更新文档，不修改运行代码、数据库模型/迁移、API 或冻结 Envelope；不创建 RC、不部署、不执行 LIVE。真实 MySQL/PostgreSQL/UAC/NAS/ELK 继续 NOT_RUN。

## OPS_CORE_RELIABILITY_A_UPLOAD_LIFECYCLE_V1

上传身份检查提前至读请求体前，内容在事务外流式暂存和哈希，最终提交重新授权。增加有界上传槽位和 0004 持久化意图，完成发布、回滚、UNKNOWN 与重启清理流程。下载授权重放复用原结果和期限，文件 task_id 复用 nullable。验证证据以固定源码交付报告为准。

## OPS_CORE_RELIABILITY_A_UPLOAD_LIFECYCLE_R5 · PR #29

恢复已提交文件时，空 SHA256 或大小不一致返回 `FILE_INTEGRITY_ERROR`，保留意图和文件证据。上传通过权限预检并取得进程级槽位后才创建独立暂存目录，再申请数据库槽位。补充慢速元数据、空哈希与大小异常回归，并对齐 R3/R4 的容量和发布碰撞断言。固定 SHA 验证及真实集成状态见外部交付记录。

## OPS_CORE_RELIABILITY_B_AUTOMATION_V1

自动化执行待清理状态可通过可信停止和清理完成取消，或进入 UNKNOWN 后经可信结果核验并独立完成清理。重复取消保留待清理和 UNKNOWN，旧租约在关闭后不能改动资源。统一资源、执行、账号锁的获取顺序与竞争复核，修正自动化资源和执行读取的缺失、拒绝和依赖错误分类。隔离回归包括状态迁移、错误注入与跨连接竞争。真实 MySQL/PostgreSQL 行锁验证待隔离实例，固定提交的验证证据随交付记录提供。

## OPS_CORE_RELIABILITY_C_PERMISSIONS_V1

日期：2026-11-12
BASE_SHA：a2d7e9797a6f272c4e595d22852bae87764e21e4

角色目录查询故障返回脱敏 503，应用缺失仍返回 422。个人授权仅允许从活跃状态执行撤销并写入成功审计，原键回放首次结果，新键重复撤销返回 409。新增 0005 Bootstrap 初始化门禁，使首位管理员与身份映射在同一事务中单次创建，保留常规多超级管理员管理。隔离验证与构建证据绑定交付提交，真实数据库验证待隔离实例。

## OPS_CORE_RELIABILITY_C_PERMISSIONS_V1 · PR #31 HA 主键校验

HA Schema 复用 Bootstrap 门禁的完整结构校验。隔离 SQLite 故障用例保留迁移账本和门禁数据、仅移除主键，验证 HA 校验及续登记均拒绝该结构。已有员工的旧库继续按已初始化处理，无管理员的历史库通过独立恢复流程处理。

## OPS_CORE_AUDIT_DASHBOARD_READ_CONTRACT_V1 Core 实施

新增可选审计日汇总、小时桶、时间和结果筛选、组合 Cursor、独立 HA 签名和 0008 索引迁移。保留旧审计查询与既有写入链路。固定版本的测试与构建证据随 Core Draft PR 提供。Portal、目标环境及发布验收另行登记。

### PR #37 · 审计时间精度回归

核对原提交的正则字节与 HTTP 实际行为，确认已有的小数点转义接受 1 至 6 位小数。新增回归覆盖一位与六位小数、带时区偏移的等价窗口、任一边界使用七位小数时返回 422，以及微秒级左闭右开结果。SQLite 定向用例已通过。隔离 MySQL、PostgreSQL 使用同一组 HTTP 用例，固定提交结果随 PR 验收记录提供。

## CORE_BRAND_MASTER_INITIALIZATION_V1

新增显式品牌初始化命令，固定 26 条候选及两个历史组合别名。整批预检、名称唯一性、幂等和审计事务沿用 Core 数据边界。已验证 SQLite 初次执行、重放、预检无写入、冲突拒绝、历史权限保留及审计故障回滚。固定提交的双数据库验收和构建证据随 Draft PR 提供。

### PR #38 · 历史品牌 ID 冲突检查

预检和执行对全部直接存储的品牌引用检查计划新 ID，覆盖权限关系、审计、文件、执行、数仓、操作回执结果及名称占用。SQLite 用例复现原预检漏报，修复后十类孤立引用均报告 BRAND_ID_CONFLICT 并阻断整批，保留原记录和权限快照。固定提交的双库回归证据随 Draft PR 提供。

## 2026-11-16 · OPS_CORE_BEE_DOCKER_BUILD

基于 `e59a1ae83b096dadcf0b72a722ffd4ba7db78cdd` 增加 BEE 使用的根目录 Dockerfile 和构建上下文白名单。镜像复用现有 Core 命令入口。按摘要固定 Linux 基础镜像，运行时由平台挂载非秘密配置。Go 全量测试、`go vet ./...`、`go mod verify` 、Dockerfile 构建检查及本地 Linux 镜像构建通过。使用隔离 SQLite 验证容器内显式迁移、启动、健康检查和正常停止。BEE 构建和 SIT 部署未执行。

### 容器运行前提复核

在 `c62cea4` 镜像复现非 root 用户无法创建正式日志路径，补充配置目录和日志、归档目录的创建与最小权限。明确挂载卷需要独立验证实际权限，登记现有 OSVault 的 D-Bus 依赖、平台 Secret 接入及 Pod 网络缺口，补充工具入口用途和运维提供的公司镜像、Go 版本信息。本轮验收针对目录权限、只读配置、SQLite 生命周期及镜像构建，结果绑定后续固定提交；真实数据库、公司 Secret 和 BEE SIT 继续待验证。

### 按运维 Go 1.26 与公司基础镜像重建

用户确认公司无法提供 Go 1.27，按现有工具链调整最低版本为 Go 1.26.0，所有依赖版本和 go.sum 不变。新增 `scripts/build-bee.sh`，使用构建节点经 gvm 选择的 Go 1.26.x 编译 Linux/amd64 产物，禁用工具链自动切换，嵌入标准库时区数据并记录源码 SHA、实际补丁版本和 SHA256。Dockerfile 改为使用 `ic-harbor.baozun.com/ic/base-norm:v0.1` 打包，复用 `myuser`，检查编译产物哈希及源码版本；上下文只放入三个构建产物。README、开发说明和技术选型历史附件同步当前要求。业务源码、API、迁移和权限没有变化，ARCHITECTURE/API_CONTRACT/DATABASE 因此 DOCS_NO_CHANGE。

已有 Go 1.26.2 上全量回归 284 项 PASS、3 项 SKIP，跳过项保留为未执行。Windows/Linux 构建、容器及入口验收记录随本轮固定提交单独绑定。公司 Harbor HTTP/HTTPS 当前连接超时，公司镜像构建及 BEE SIT 为 NOT_RUN；本地替代镜像只验证打包逻辑与隔离 SQLite，不能替代公司镜像或 Secret、Pod 网络验证。未合并、未部署、未发布。

### 2026-11-16 · 当前文档与 BEE Jenkins 入口同步

按用户两个目标整理当前源码说明并补充实际流水线。BEE 实读 Job 分支为 main，脚本路径为 Jenkinsfile；扫描日志明确显示 Jenkinsfile 不存在，扫描 SUCCESS 没有产生构建。新增标准声明式 Jenkinsfile，复用已安装的 Go 1.26、既有测试/OpenAPI 生成器和 build-bee.sh，使用公司基础镜像的解析摘要打包，并无网络读回源码版本。归档只接受本轮已清理的生成路径；checkout 失败不会将旧产物当作新证据。无私有共享库、猜测凭据或自动部署。

build-bee.sh 在工具链和工作区校验之前使旧产物失效，并拒绝输出目录符号链接。隔离 Linux 检查已验证错误 Go 版本、dirty checkout 均清除旧产物，以及符号链接目标保持不变；两段流水线 Bash 和构建脚本的语法检查通过。Jenkins Groovy 仅作独立静态复核，未冒充目标 Jenkins 执行通过。业务源码、API/OpenAPI 字节、数据库迁移、依赖版本和 go.sum 未改，Go 全量历史证据仍绑定 b45106a。

README、ARCHITECTURE、API_CONTRACT、DATABASE、DEVELOPMENT 对齐当前已合并功能、0001–0008 迁移链和 Go 1.26；历史记录按原日期保留，回执摘要向量与 HTTP 语义不变。保留并纳入本机原有 `.ruff_cache/` 忽略规则。新的固定源码、两仓 SHA、工作区和后续执行结果由交付验收记录绑定。BEE 构建待本分支合并及 main 同步后实跑；SIT/生产部署、发布与 LIVE 未执行。

### 2026-11-16 · BEE 实际构建依赖下载修正

PR #40 已获用户批准并合并为 `503852a7f4d2ac4c9f02b5684a5c77a4e062f0c5`，GitHub、公司 GitLab 与本机 main 完整 SHA 一致，工作区干净。BEE 扫描已识别 main 的 Jenkinsfile。实际构建 #1（1340257）在首次任务未注入 Go 参数时失败；#2（1340258）成功选择公司 Go 1.26.8、读取 Docker 26.1.3，但连接 proxy.golang.org 下载依赖超时，未进入测试或公司镜像打包。

用户批准使用 `https://goproxy.cn`，Jenkinsfile 在当前构建进程显式设置模块源并保留 `GOSUMDB=sum.golang.org`；以 `GOENV=off` 排除节点持久配置，将 GOPRIVATE/GONOPROXY/GONOSUMDB/GOINSECURE 设置为 `none`，避免继承跳过代理、校验或 TLS 的配置，当前依赖均为公开模块。不修改主机 Go 持久配置、不关闭 TLS/摘要校验、不改依赖版本或 go.sum。Go 参数缺失或为空时使用既有 go1.26 默认值，非法版本仍拒绝。

实际定向验证：两段流水线 Bash 语法 PASS；缺失、空值、go1.26、go1.26.8、错误版本及命令拼接输入共六项参数校验 PASS；注入绕过配置的独立环境测试确认忽略节点 GOENV、覆盖继承环境且保留原配置文件。在全新隔离 Linux 容器的空模块缓存中，通过 goproxy.cn 下载原失败的 go-oidc v3.21.0，校验数据库保持启用并成功返回模块及 go.mod 摘要。该结果只证明本地代理访问，不替代 BEE 目标节点验证；本轮未重复未改动业务源码的全量回归。README 与 DEVELOPMENT 同步已发生的构建失败及待验证状态；ARCHITECTURE/API_CONTRACT/DATABASE 为 DOCS_NO_CHANGE，业务架构、接口和数据库结构未改。

后续目标为将修正经审核合并后同步两个远端及本机 main，再执行 BEE 构建。当前公司镜像打包未完成，部署、迁移、正式数据初始化、发布和 LIVE 均未执行。

### 2026-11-16 · OPS_CORE_BEE_RUNTIME_USER_FIX

PR #41 已经用户批准合并，GitHub、公司 GitLab 与本机 main 对齐 `5ba6b8b99b972a201c1f3e578dbd73ad24e9b93f`。BEE 构建 #3（1340274）使用该源码，在公司 Go 1.26.8 / Docker 26.1.3 上完成模块下载和校验、Go 测试、vet、OpenAPI 比对及编译；Linux 二进制 SHA256 为 `eafae2c224b1c22e5dffff2bd3b48d1a76dcfc95360e9d8815edf840f1c90ef2`。公司基础镜像已拉取，摘要为 `sha256:94c729f9774b3e29187cb481756e489bddb7212e1bae6c3412e7abc84f6fbab2`，但 Docker 打包在 `id: unknown user myuser` 处失败。

重新读取运维原图并独立复核，用户名实际是 `mymuser`，此前误写为 `myuser`。Dockerfile 的存在性检查、目录归属和 USER 一起纠正，并在 Jenkins 打包前无网络、只读地读回该用户身份；不创建用户、不猜 UID/GID、不回退 root。README 与 DEVELOPMENT 同步当前证据及正确名称，业务源码、API、依赖、迁移不变；ARCHITECTURE/API_CONTRACT/DATABASE 为 DOCS_NO_CHANGE。

本地使用仅有 mymuser 的替代镜像验证打包通过，非 root（测试 UID/GID 12345）在只读根目录、无网络、cap-drop ALL 下完成版本读回；只含旧 myuser、缺少 mymuser 的镜像被拒绝。打包组件检查使用原固定 1074c4e 二进制，未冒充本次源码或公司镜像产物。新增 Jenkins Shell 语法通过。本轮按用户更新读取 software-delivery-control 1.6.4 并执行原包校验器，结果 PASS；包校验不代表产品通过。

修正后公司镜像构建仍待新固定提交合并与 BEE 实跑。没有服务部署、数据库迁移、业务初始化或发布。

### 2026-11-17 · OPS_CORE_BEE_VMUSER_CORRECTION

PR #42 已批准合并，三处 main 对齐 `9b265ba69b2bae884a939603febe201850aa1747`。BEE #4（1340297）通过 Verify and compile，但固定公司镜像返回 `id: unknown user mymuser`，整体 FAILURE。上一节将截图账号判定为 mymuser 的结论不成立；历史记录保留，不将替代镜像验证冒充公司镜像验证。

用户补充的原文为“只安装常用软件和vmuser用户”，并明确要求两处 USER 都使用 vmuser。Dockerfile 构建 RUN 与最终运行均使用 `vmuser`，Jenkins 打包前检查同步；使用 `COPY --chown` 和 `--chmod` 放置产物，移除需要 root 的系统目录 mkdir/chown/mv，改为在 `/usr/local/bin` 核验同一二进制摘要。配置及日志目录由平台挂载并按实际 UID/GID 提供读写权限，仍属部署前验收。保留 UID 非 0、固定镜像摘要、无网络只读检查及版本读回；不新增用户、不回退 root。README 与 DEVELOPMENT 更新已发生的失败及当前待验证状态；ARCHITECTURE/API_CONTRACT/DATABASE 为 DOCS_NO_CHANGE，业务源码、接口、依赖和数据库均未改变。

本地打包组件验证：使用仅有 vmuser（测试 UID 12345）的替代镜像，两处 USER 均为 vmuser 时打包通过，在只读根目录、无网络、cap-drop ALL 下完成版本读回；缺少 vmuser 和 vmuser 为 UID 0 的负向镜像均拒绝。组件检查复用原固定 `6ed6653` 二进制，不冒充本次源码或公司镜像产物。两段 Jenkins Shell 语法、文档链接、敏感内容与 diff 检查通过；Go 业务源码未改，本轮未重复全量业务回归。

公司 Harbor 本机连接仍超时，实际公司镜像账号、修正后 BEE 构建及服务启动未验证；本轮固定源码构建结果另记验收记录，不沿用旧日志宣称新版本通过。新 PR 尚需合并批准，没有部署、迁移或发布。

### 2026-11-17 · OPS_CORE_BEE_AUDIT_CANCEL_FIXTURE

PR #43 经批准合并为 `0c6adb77b6142d42b22ec6a28aff7333a7d61c03`，三处 main 同步且干净。BEE #5（1340616，slave-node215）在 Go 测试阶段失败：283 PASS / 1 FAIL / 3 SKIP，取消请求子场景报 `no such table: audit_events`，镜像阶段跳过，尚未验证实际公司镜像 vmuser。

原 Linux Go 1.26.2 测试重复 100 次，出现相同失败 2 次。单连接共享内存库会随取消事务的连接丢弃而消失；只在 `request-canceled` 子场景打开同一 DSN 的独立保活连接池，使用测试清理释放。所有 HTTP 错误、无副作用和恢复幂等断言保持不变，不添加重试、sleep、跳过或重新迁移，不修改全局测试 helper 和生产源码。

修正后取消场景连续 500 次 PASS，全量 284 PASS / 3 SKIP，vet、OpenAPI 字节比较及 gofmt 检查 PASS；证据为隔离 SQLite，不冒充 MySQL/PostgreSQL 或 GitHub CI。README、DEVELOPMENT 同步实际构建状态及测试环境约束；ARCHITECTURE/API_CONTRACT/DATABASE 为 DOCS_NO_CHANGE，架构、接口和数据库结构未变。修正后 BEE 构建待新 PR 获准合并再执行；没有部署、迁移、正式数据初始化或发布。


### 2026-11-17 · OPS_CORE_BEE_SECURITY_REMEDIATION

PR #44 经批准合并为 `7899b23ac3b18042858ab4c15dd7d25137c0c273`，三处 main 读回一致且干净。BEE #6（1340713）在公司 Go1.26.8 / Docker26.1.3 节点实际 SUCCESS：284 PASS / 3 SKIP，编译、公司镜像打包及版本读回通过；实际 vmuser UID/GID=700。此为整改前构建证据。安全通知列严重/高危7项，平台汇总另有中/低各1项；访问详细平台被 UAC 拒绝，不绕过权限。

按官方安全修复边界固定 x/text0.41.0、go-jose4.1.9、edwards25519 1.1.1、x/sys0.44.0；x/sync0.22.0 是 x/text 的必要 MVS 变更，工具图 x/tools/x/mod 不进入 Core 生产包。保持 Go1.26，未 tidy、未改其他业务契约。默认 RSA JWK 4096位上限保留，真实 UAC 兼容性未重验。

本地 Gitleaks8.30.1 在5文件命中10处，实读全部为十六进制字母表或合成回执 UUID，不是认证凭据。仅逐行加入含理由的 gitleaks:allow，业务表达式、固定测试数据及断言原样保留，没有全局规则关闭、目录排除或历史重写。默认扫描0项；忽略注释时精确复现原10项，已记录元数据而不保存匹配值。公司5项与本地10处的映射仍须详细报告确认，未擅自标记平台告警关闭。

隔离 Linux Go1.26.2 全量284 PASS / 3 SKIP，gofmt/vet/mod verify/OpenAPI 字节核验通过；Core定向24 PASS（1子场景SKIP）、上游238顶层PASS /4 SKIP及1068上游子场景SKIP、Windows Unicode定向通过。源码固定后的Windows/Linux构建及哈希见PR验收记录。README/DEVELOPMENT及[安全整改记录](BEE_SECURITY_REMEDIATION_20261117.md)更新；ARCHITECTURE/API_CONTRACT/DATABASE为DOCS_NO_CHANGE，接口/架构/数据库未改。公司重扫、真实数据库/UAC及全源码govulncheck本轮未运行，不宣称安全门禁通过；没有部署、迁移、发布或LIVE。

按用户补充要求执行实际构建上下文检查，发现原 .dockerignore 父目录例外也放行 dist/bee 下的额外文件；Dockerfile 仅 COPY 三项，因此运行镜像没有带入这些日志。现已在父目录例外后排除子项，再精确放行二进制、校验和、构建元数据三项；反例覆盖额外测试日志及合成文件，最终上下文和镜像增量文件都必须只含这三项。测试保留在源码并于打包前运行，Jenkins 独立归档验收证据，正式品牌初始化资源保持不变；没有通过删除测试来绕过源码安全扫描。

### 2026-11-17 · OPS_CORE_BEE_HARBOR_PUBLISH

PR #45 已获准合并为 `344a8cb4647fde0023964aa920a8f3ef1c406016`，GitHub、公司 GitLab 与本机 main 已读回一致。BEE #7（1340764）在该版本构建成功，284 PASS / 3 SKIP；旧 Jenkinsfile 仅生成 `ops-core:git-<完整SHA>` 本地镜像，没有推送 Harbor。BEE SIT 发布检查目标为 `ic-harbor.baozun.com/rsc-1zu/rsc-1zu_ops-core:344a8cb`，实际镜像列表为空。此前仅按构建列表布尔值判定安全重扫通过的结论不成立；依赖树记录与已更正的外部验收证据分别保留。本轮用户要求停止追加扫描，只修正镜像产物链路。

按用户提供的公司 Java Jenkins 模板复用仓库命名、提交前7位标签和节点受控 Docker 凭据，新增 `scripts/publish-bee-image.sh` 及 main 专属推送阶段。默认 dry-run 不访问远端；execute 核对 main Job、非 PR、完整源码及干净工作区。预检仅在明确不存在时推送；不同镜像占用同标签、鉴权及网络不确定均停止。推送最多一次，失败保留 UNKNOWN；成功后远端拉取并比对镜像 ID、源码标签和仓库摘要，全部通过才输出 VERIFIED。回执单独归档；不创建 BEE 发布或部署，不新增凭据，不回退 TLS，不修改平台规则。

离线 CLI 回归13项通过（含子场景）：默认预览、首次/重复发布、仓库不存在、标签冲突、鉴权/网络失败、推送不确定、远端 ID/源码/摘要缺失、错误 Job/提交/PR、脏目录及 Git 状态失败、非法参数/镜像 ID、目录符号链接。Bash/Python 语法与逐文件 diff 检查通过。测试使用隔离替代 Git/Docker CLI，不能冒充目标 Jenkins、Harbor 推送权限或 BEE 镜像检查通过。Go 业务源码、Dockerfile、构建上下文白名单、依赖、API/Envelope、迁移未改，本轮未重复 Go 全量回归、镜像构建或安全扫描。

README、DEVELOPMENT 同步源码基线、实际 #7 状态和发布检查流程；ARCHITECTURE/API_CONTRACT/DATABASE 为 DOCS_NO_CHANGE，业务架构/接口/数据库结构未变。新提交获准合并后使用其自己的7位标签，不把新代码重标为旧344a8cb。实际 Harbor 推送、BEE 识别及目标运行验收仍待批准合并后的构建；RELEASE_CANDIDATE=NOT_CREATED、PRODUCTION_DEPLOYED=NOT_RUN、LIVE=NOT_RUN。

同日用户补充运维最新应用专用 Jenkinsfile，已明确 rsc-1zu / ops-core、公司 Harbor、根 Dockerfile、Go1.26 和 main 镜像推送，确认本修正目标命名一致。模板仍保留 Java 测试/Sonar、邮件通知和强制镜像清理，Go 段没有执行二进制编译；保留现有 Go 流水线并只复用适用的打包推送约定。Sonar 凭据不是 Harbor 凭据，未复制秘密或自动通知。

### 2026-11-17 · OPS_CORE_BEE_CHECKOUT_METADATA

PR #46 已获准合并为 `0e03952a38ce699a02224989041e47453bb28888`，GitHub、公司 GitLab 与本机 main 已同步。BEE #8（1341154）完成验证、编译、镜像打包和源码版本读回后，在新增推送脚本的 `MAIN_JOB_COMMIT_REQUIRED` 处失败；该次尚未调用目标 Harbor 预检或推送，不能判定为仓库鉴权失败。旧错误合并了分支、PR 和提交三种条件；源码核对发现显式 checkout 的返回元数据没有传给后续 shell。

现在从 `checkout scm` 返回值校验并导出完整 `GIT_COMMIT`，缺失或格式无效时在 checkout 阶段失败；不使用当前 HEAD 补填缺失的元数据。推送端仍校验 main、非 PR 和提交一致性，分别输出固定错误码，保留原有镜像来源、冲突、防误重试及远端核验规则。

离线复现提交变量缺失/空值时的旧合并错误；修正后15项 CLI 测试通过（含子场景），覆盖正常流程和元数据缺失/空值/格式错误/不匹配、非 main、PR 拒绝。替代 Git/Docker CLI 测试不代表目标 Jenkins 或 Harbor 验收；本轮不重复业务 Go 回归、镜像构建或安全扫描。README、DEVELOPMENT 同步实际 #8 结果和排错方法；ARCHITECTURE/API_CONTRACT/DATABASE 为 DOCS_NO_CHANGE，应用源码、基础镜像、依赖、API/Envelope 和数据库未变。新版本目标 Jenkins 执行、Harbor 推送及 BEE 镜像检查待本 PR 获准合并后验证；RELEASE_CANDIDATE=NOT_CREATED、PRODUCTION_DEPLOYED=NOT_RUN、LIVE=NOT_RUN。

### 2026-11-17 · OPS_CORE_BEE_STANDARD_PIPELINE

基于 main `c1174fa42372e9953aded24fbe00dd43b1f69025`，按用户“用这三个文件，执行构建”的指令，原样采用运维最新 Jenkinsfile（SHA256 `bedc998e153438061dc5d701cef16e6f35f00ff2f0444444e4b1f612dfd3ae1f`），同步已交付 Dockerfile 和配套 .dockerignore。不编辑标准文件内容；.gitattributes 禁止转换该文件原有 CRLF；不再调用旧定制编译/推送脚本，历史脚本和回归保留。本轮读取 BEE #9（1341333）的实际日志，确认编译、打包及版本读回成功，失败于旧脚本 `HARBOR_PREFLIGHT_UNAVAILABLE`，未执行推送；底层预检失败原因仍未知，不扩写为鉴权或网络结论。

Go 编译移到公司镜像内，两个阶段均使用 vmuser，镜像内 Go/GVM 的存在由用户与 IT 确认。Dockerfile 校验实际 Go1.26.x、锁定依赖和产物摘要，从 checkout 元数据嵌入源码 SHA，不要求标准流水线传 build arg。构建上下文仅含生产源码、嵌入资源及最小提交元数据；运行镜像仅增加二进制、SHA256和构建信息。本轮不安装工具链、不更新依赖、不改变生产 Go/API/权限/迁移，也不追加安全扫描。

README 和 DEVELOPMENT 更新当前构建入口、标准模板行为、Harbor 命名、版本验收及运行前提；ARCHITECTURE/API_CONTRACT/DATABASE 为 DOCS_NO_CHANGE，业务架构、接口和数据库没有变化。语法、模板字节一致性、上下文及元数据检查在本轮验收记录绑定；实际 BEE 构建与 Harbor 结果待执行，不沿用旧版成功记录，不将 IT 环境确认当作目标构建实测。SIT/生产部署、数据库初始化和 LIVE 为 NOT_RUN。


### 2026-11-17 · OPS_CORE_BEE_HOST_COMPILE_PUBLISH

基于 PR #48 合并后的 82f720d71af626fbc0f97c71a702e986e2fa3549。用户明确授权将 #7 已成功的主机编译补入运维标准 Jenkinsfile；原文件逐字节不变的约束在该范围内已由后续请求调整。#10 实测基础镜像内 vmuser 找不到 go，而 Jenkins 主机 Go1.26.8 可用，因此恢复原 build-bee.sh 主机编译和 #7 单阶段 Dockerfile/三产物白名单；不改 Go 业务代码、依赖、数据库、API 或权限。

标准打包 stage 增加严格失败处理、checkout SHA 核验、主机编译、容器版本读回及推送后 pull/镜像 ID 比对，保留原镜像名称和 docker push。恢复的 Dockerfile 校验 CORE_SOURCE_SHA、非 root 与二进制摘要。模板其他 stage/when/通知/凭据引用及清理保留。旧 Harbor 自定义预检不再调用，不增加自动重试或部署。

离线流水线回归已通过 5 项测试、15 个场景，覆盖成功顺序和工具链、源码、依赖、编译、镜像打包、版本、上传及远端读回失败路径。固定源码本地构建结果绑定本任务验收记录/PR；公司 BEE、Harbor 与发布检查待新提交实跑，不沿用旧版本成功。README、DEVELOPMENT 已更新；ARCHITECTURE/API_CONTRACT/DATABASE 无语义变化（DOCS_NO_CHANGE）。运行服务仍受 OSVault、loopback、正式数据库与配置/挂载前提约束，不能将可上传镜像当作 SIT 已可运行。未部署、未迁移、未初始化业务数据、未追加扫描。


### 2026-11-18 · OPS_CORE_BEE_BUNDLED_CONFIG_V1

基于 main d14d50a（PR #51）。按用户要求内置非秘密 SIT PostgreSQL/UAC 配置，构建脚本写入准确源码版本并生成配置 SHA256，镜像只多接收 config.json 及摘要。Jenkinsfile、依赖、API/OpenAPI、冻结 Envelope、数据库模型/迁移均保持原字节。

仅显式 BEE SIT 单实例配置支持普通变量 OPS_CORE_PUBLIC_ORIGIN；域名缺失/非法、文件与变量冲突或非允许模式拒绝。加载后确定同源 callback/logout，原 HA 摘要覆盖有效地址。密码和密钥继续只读 BEE 秘密变量，构建不读取它们；没有自动迁移、登记或身份/权限初始化。

本轮隔离 Linux Go1.26.2 全量 303 PASS / 5 SKIP / 0 FAIL，vet、mod verify PASS；5 项跳过为四个由父测试调用的 helper 入口及未启用的容器网络专项。流水线 6 项离线测试通过，覆盖配置缺失时不打包/推送及旧配置产物失效。HA 测试最初因合成源码版本 unversioned 被既有生产保护拒绝，改用测试期间的固定合成版本后通过，生产校验没有放宽。最终固定源码构建、替代镜像读回及远端 SHA 另绑交付报告。

固定源码镜像验证发现 COPY 的 0444 模式也影响新建配置目录，vmuser 无法进入；改为复制后仅将配置文件 chmod 0444。替代基础镜像实测通过，保留两处 USER vmuser，不引入 root 构建步骤。

README、ARCHITECTURE、DATABASE、DEVELOPMENT 同步当前事实。API_CONTRACT=DOCS_NO_CHANGE：无 HTTP 契约变更。数据库已分配，但网络、迁移/契约登记、日志卷、正确探针、域名及真实 UAC 仍待验收；不宣称已具备全部部署条件。未连接公司数据库、未部署、未初始化业务数据、未追加扫描。

## 2026-11-20 · OPS_CORE_STARTUP_DIAGNOSTICS

Core 的 serve 入口在启动失败时向 stderr 输出固定的阶段错误码，仍以状态码 1 退出。上一版在缺少配置文件时只输出 OPERATION_FAILED。本地编译后的程序已验证缺文件、缺少 Portal origin 和维护命令失败三条路径，输出分别为 CONFIGURATION_UNAVAILABLE、BEE_PUBLIC_ORIGIN_REQUIRED 和 OPERATION_FAILED。Go 1.26.2 离线全量测试及 go vet 通过。SIT 需使用含此改动的镜像才能读取现场错误码。

## 2026-11-20 · OPS_CORE_PG_CONNECT_DIAGNOSTICS

Core 启动时将 PostgreSQL 驱动返回的连接错误映射为固定诊断码。服务端文本、连接串和凭据不会写入诊断码。隔离回环测试覆盖了已建立 TCP 连接、服务端随后拒绝登录的情形，从正常服务启动入口读到 `POSTGRES_SQLSTATE_28P01`。Go 全量测试及 vet 通过。SIT 现场原因待新镜像验证。

## 2026-11-23 · CORE_SIT_BRAND_RELEASE_V1

- BEE 上海 SIT 限时版本续登记支持一并导入 26 个品牌。Core 校验批准工号对应的超管状态，记录 BEE 发布服务的执行审计和品牌初始化回执。品牌冲突、权限不足或续登记失败均回滚事务。
- 本地 Go 全量测试、vet、依赖校验通过。独立 PostgreSQL 16.15 验证两个进程并发读回、单次回执、别名冲突回滚、无权限拒绝、原品牌 ID 保留、权限表和后续维护结果保留。
- HTTP 契约沿用已有管理读取接口。上海 SIT 构建、发布和品牌目录读回待合并后执行。

## 2026-11-23 OPS_CORE_P1_FIELD_DICTIONARY_V1

新增按品牌读取 P1 字段字典的 GET 接口、快照校验、操作权限和报表筛选。新增配置可选，沿用现有数据库结构。同步更新 README、架构、API、OpenAPI、数据库和本地配置说明。真实映射作为仓库外字典文件交付。

Go 1.27.3 离线验证通过 go mod verify、go vet ./... 和 go test -count=1 ./...（含子测试 1041 个通过、12 个跳过）。OpenAPI 在临时目录重生成后哈希一致。隔离 SQLite 与回环 HTTP 使用四个合成品牌 ID 读取本轮字典，783 条映射和各品牌报表筛选结果均与交付 JSON 一致。测试服务已停止。真实 P1、生产品牌绑定与 UAC 联调待验证。

## 2026-11-24 BIORE_WEB_REVIEW_V1

Core 新增 BEE 工作负载校验器、0010 可选迁移、业务登记与员工会话确认、续期和撤销、本人碧柔设备查询、已绑定执行派发、幂等回执和设备租约校验。HA 登记覆盖工作负载版本，两个副本均核对当前配置与绑定。文件服务沿用现有协议。更新 README、架构、数据库、开发说明、接口契约和 OpenAPI。

Go 1.27.3 离线运行 go test -count=1 ./...、go vet ./... 和 go mod verify。隔离 SQLite 和临时文件目录覆盖普通员工 Cookie/CSRF、重复绑定、错误主体、权限、续期和撤销、旧版本凭据、双实例协议、跨品牌设备拒绝、派发回执、过期租约，以及员工跨实例下载两个不同文件并核对大小和 SHA-256。真实设备身份和注册、可信关闭依据、上海 SIT 跨副本 NAS 读写、Bee 构建及上线留待授权环境验收。

已登记上海 SIT 可显式启用两个 Core 副本。配置校验要求本次工作负载校验器和共享 NAS，BEE 公网源与后续源码续登记同时复核该配置。隔离测试覆盖试点双副本准入和缺失 NAS 的拒绝。

## 2026-11-24 BIORE_CORE_PERSISTENCE_V1 品牌工具集

Core 提供碧柔安装包目录和下载，复用现有共享 NAS、员工品牌与应用权限及下载审计。Portal 读取的组件字段沿用已有形状。新增 API 文档和 OpenAPI，数据库沿用既有审计表。

Go 1.26.2 隔离验证通过 `go test -count=1 ./...` 和 `go vet ./...`。专项测试覆盖普通员工访问、跨品牌拒绝、未发布组件、双实例下载、大小与 SHA-256、损坏包、重复目录项、停用和审计。上海 SIT 的 NAS 发布和真实员工下载待核对。

同一任务新增功能层工作区存储接口与可选 0011 迁移，先接入碧柔。工作区专用凭据与共享归档凭据分离，数据库唯一键保证请求幂等，快照修订保证并发替换，列表按员工范围分页。任务意图和工作区交叉检查归属，撤销绑定后拒绝写入。

隔离 SQLite 测试通过两个 Core 应用实例交错创建、读回和更新，覆盖重复请求、不同请求指纹、分页时插入新任务、并发修订冲突、权限、错误凭据和绑定撤销。真实 PostgreSQL、MySQL 和上海 SIT 数据迁移留待授权环境验证。

### OPS_CORE_BEE_WORKSPACE_ROLLOUT_V1

- 上海 SIT 的 Core 可使用同一镜像进行过渡发布和工作区启用。迁移锁约束一个容器执行 0010/0011 与 HA 登记事务，过渡副本同时识别切换前后的确切登记。
- 镜像纳入碧柔 0.5.24 两份工具包，构建时重组并校验，启用时向 Core NAS 原子发布清单。普通启动不承担迁移或包发布。
- 本地 Go 全量测试、vet、模块校验通过。隔离回归检验同源过渡、数据库事务回滚与幂等；非 root Linux 核对包重组、损坏拒绝和 NAS 发布重放。目标环境发布另行记录。

## 2026-11-24 · 首批 P4 员工执行范围

按配置启用 ANF/HCO 活动复查和 BAPE 核价的员工资源、任务绑定、派发及原表读回。碧柔现有执行接口兼容性和两个新应用范围通过 Core 定向回归与 Go 全量测试。

落实 ADR-023 时，在现有 0011 工作区表上增加 ANF、HCO、BAPE 和碧柔 P1 的独立范围凭据。Go 定向回归使用隔离 SQLite 和两个 Core 实例验证任务重放、跨范围拒绝、原有碧柔凭据兼容、日报绑定和 HA 凭据轮换摘要。真实存量导入和上海 SIT 尚未执行。

## 2026-11-25 · P4_PORTABLE_TASK_SESSION_V1

Core 增加按员工会话批准 ANF/HCO 和 BAPE 排队任务的短期接单身份。随机证明兑换、任务权限、精确领取限制及会话有效期检查复用现有任务绑定与租约。加入默认关闭的管理员配置和 0012 显式迁移。真实员工试点和 Bee 滚动切换待验证。

P4 启用准备为短期接单资源补充当前执行状态和租约回执。回执重放保留原标识并读回当前状态。正式模式缺少可信停止校验时不会签发新接单凭据，已有收尾校验和账户锁规则继续适用。

## V2 本地候选 / Local delivery candidate

保留仓根编译与现有发布流程，移除共享节点的批量镜像删除。 / Keep root compilation and remove the broad shared-node image cleanup.

### 镜像回退凭据 / Image rollback reference

现有镜像标签与仓根构建入口保留。流水线推送后回读镜像 ID，再归档对应镜像仓单一且完整的摘要引用。无匹配、格式异常或多条匹配均使流水线失败。本地替身测试通过，真实标签保护、构建与部署待验证。

The existing tag and root build entry are preserved. After pushing, the pipeline checks the pulled image ID and archives a single full digest reference for the expected repository. Missing, malformed or ambiguous matches fail. Local stub tests passed. Actual tag protection, build and deployment remain unverified.

保留七位发布标签。已有标签或无法确认缺失时停止，推送后核对 Registry 回执、按标签与摘要回读、随构建归档回滚引用和源码信息。真实 Registry 不可变策略仍待核。 / Keep the existing short tag. Stop on an existing tag or an uncertain missing response. Bind the push receipt, tag and digest pulls, and build-specific rollback and source artifacts. Registry immutability remains unverified.

## 碧柔日报规则读取

增加碧柔 P1 的工作区规则读取与 PostgreSQL 迁移，支持重跑读取原版本。隔离库的合成用例覆盖建任务固定版本、无发布版本、切换版本、并发首次读取、越范围请求、权限撤销及文件摘要异常，并由 Functions 的三个规则读取器通过真实 HTTP 验证。


- 新增 A15 飞书发送组件候选，包含应用令牌、个人和群消息、回执分类及隔离测试。后台接线、真实发信和 A15 完整验收待完成。公共 API、数据库、页面和部署未变化。


- A15 候选新增通用任务提醒保存、读取、取消、0022 独立迁移、受控飞书身份映射和后台定时发送。通知写入纳入原操作回执，普通员工仍无管理操作权限，服务和设备身份禁止重放员工通知回执。后台重启、跨副本认领及 UNKNOWN 路径纳入定向验证。本机真实发送与公司构建、SIT 上线各自留证。
