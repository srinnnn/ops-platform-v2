---
document_id: OPS-P1-DATA-DOCS-ARCHITECTURE-MD
title: "应用架构与职责"
version: V1.1
status: DRAFT
created_at: 2026-11-05
updated_at: 2026-11-23
maintainer: "待用户指定（角色：ops-p1-data 文档维护负责人）"
applications: "ops-p1-data"
related_adrs: "见文档中心 ADR_INDEX.md"
---

# 应用架构与职责

## RAPIDO 中台候选 / RAPIDO platform candidate

已登记的 P4 试点服务单独挂载[常规促销接口](API_CONTRACT.md#rapido-platform)。P3 解析标准，P4 比对插件只读采集的证据，Core 工作区保存版本和报告。优惠券沿用原设备派单、人工复核与归档。原 P3 只读预览开关保持独立。

The enrolled P4 pilot mounts dedicated promotion routes independently of the optional P3 preview. P3 validates standards, P4 compares read-only evidence, and Core retains versions and reports. Coupons keep per-device dispatch, human review and archiving.

## V2 P3 只读预览 / V2 P3 read-only preview

Functions 根级入口组合 P1、P4 及默认关闭的 P3 预览。获准环境启用后，共用入口将 `/api/p3/v1` 请求交给 P3 的 ASGI 输入适配器，适配器按声明长度和 2 MiB 上限读取 JSON。独立 WSGI 和共用 ASGI 沿用 P3 的 Core 员工授权、Origin、CSRF 检查和预览计算。预览只处理单次请求内容，返回零写入。见 [P3 运行说明](../p3/README.md)。

The Functions entry point composes P1, P4, and default-disabled P3 preview. Where enabled, the P3 ASGI adapter reads `/api/p3/v1` requests within the declared length and a 2 MiB limit. WSGI and ASGI share Core employee authorization, Origin and CSRF checks, and read-only preview logic. See [P3 runtime instructions](../p3/README.md).

## V2 隔离系统验收 / V2 isolated system acceptance

验收用 Functions 镜像在同一容器内运行共用入口和 P2 Core 工作台，依赖分别安装。碧柔日报通过原网关启动只监听回环的 P1 worker。Portal 与实际 Core、Functions 共享隔离网络命名空间，Portal 提供唯一公共 HTTPS Origin。P4 的 HTTPS Core 请求经 Portal 反向代理，其他业务通过回环访问 Core。合成库按原授权核验员工和工作负载。见 [系统验收构建和端口](V2_LOCAL_VERIFICATION.md)。

The acceptance image runs the shared listener and P2 Core workbench in a single Functions container with separate Python environments. The existing Bioré gateway starts the loopback P1 worker. Portal, Core and Functions share an isolated network namespace. Portal owns the single public HTTPS origin and proxies P4's TLS requests to Core. The other domains reach Core over loopback and all domains retain their original employee and workload checks.

## P4 短期授权复查收尾

本机工具见证专用浏览器控制会话关闭，将该事实签名绑定至已执行的任务、资源、租约和原表。P4 校验证明并关联业务结果，Core 按当前围栏和授权决定是否释放店铺锁。关闭失败或无法确认时保留原锁。

BAPE 的停止证明由员工机侧车签发。侧车首先核验已批准的 V24 发行包，再从其核价线程核对导出、报告和队列状态，并在同一线程关闭专用 Chrome 会话。V24 提供品牌核价与结果；P4 员工端沿用共用的证明转交和结果归档协议。

## ADR-023 碧柔 P1 单日报

Portal 员工请求经过 Core 权限复核后进入单日报 API。P1 在 Core 工作区保存任务状态、运行租约和文件回执，制表引擎从 Core 核验并取回输入文件后在容器临时目录运行。仅由 P1 决定日报业务状态和生成内容。

## 2026-11-19 P4 文件归档试点

2026-11-23 碧柔隔离协调器可注入 Core PR #62 的 HTTP 归档传输。P4 在任务证据持久暂存后自动发起归档，以任务短期凭据上传及查询回执。员工按原权限独立下载并核验文件。隔离联调使用 Core 服务处理器、合成身份及本地目录。共享业务容器启动接线、正式凭据与公司 NAS 待 SIT 验收。

碧柔员工端用回环 HTTP 交接原任务的证据 ZIP。P4 按已保存的业务结果和冻结计划校验，并从任务包登记原表和结果包。服务端补传直接消费已暂存字节。交接核验采用共享本地任务库、合成身份及隔离 Core。

历史隔离协调器在启用服务归档时，从环境变量读取工作负载凭据并运行单个后台 worker。worker 使用 P4 持久任务库续传已接受的碧柔交接，从 Core 读回原操作并仅补未核验文件。重启须重新挂载同一 P4 台账目录。SIT 实际 BEE 注入和远程员工身份接线待验收。

原工具读取本机原件并保存结果。P4 从 ANF/HCO 和碧柔的本机 HTTP 入口，或从三个扩展配套的受限本机目录读取归档。P4 用独立台账管理文件字节、回执和补传，Core 负责授权、文件元数据及存储。归档网络请求在本机执行交接与 Native 回信之外。试点使用本机文件适配器和合成身份。

## 2026-11-17 P4 插件整改

哥伦比亚/Rituals 复用 Native `binding_status`，以扩展持久记录阻止重启后未协调任务降级；本地记录不是可信身份。Rituals `inspect_batch` 在调用原引擎前解析绑定、核对 Core 与本机标准摘要；返回后仍检查结果。三套插件 P4 RPC 增加本地 15 秒等待上限，不以超时证明物理停止。没有新增服务、公共 HTTP 接口或改变业务边界；完整竞争、停止与清理保持待共同确认。见 [验证记录](https://github.com/srinnnn/ops-platform-v2/blob/e8c03c406fa2876a7372b31d23b0d8633e76ccf5/functions/p4/validation/P4_SIDE_FIXES_20261117.md)。

## 2026-11-16 P4 本地启动保护

runtime 在本机 HTTP 创建请求与失败登记间按锁顺序决定先后，锁不覆盖结果轮询；交接进行时失败登记需等待请求返回。扩展取 P4 context 时复核 Core 与本地状态；Rituals 显式绑定任务的采集先取 context。扩展 URL 发布仍有检查与回调竞争，且启动准入后租约变化、远端围栏和实际停止/清理仍需单独验证。此范围不等于所有直接使用 Agent 的消费者均受该保护。

## P4 启动租约核验

合成环境下，P4 执行端上报 RUNNING 后经服务身份回读 Core 状态、任务/执行归属、租约 ID 和到期时间，确认后启动本机工具或提供扩展入口；未确认进入 UNKNOWN。此检查不能替代真实身份信任、持续授权、分布式取消和停止证据。

## 2026-11-13 P4 完成态修复

P4本机执行和外部扩展两条路径在发送最终事件后，统一由P4服务身份读回Core执行投影。仅当execution_id、task_id、source_application、EXECUTION_COMPLETED及result_ref全部匹配时，才将本地任务更新为COMPLETED。资源身份只发执行事件，不扩大其查询权限。当前本机合成runtime持有单独的服务测试客户端，真实远程部署仍需已批准的服务/设备身份方案。读回失败或不匹配时保留本地证据与observed_outcome，任务及对外结论为UNKNOWN，不自动重跑。

## 2026-11-13 消费路径复核

最新Core e465139保持P4业务任务/规则所有权边界；原运行时调度/审计消费路径未因操作回执新增而要求重写。新增受保护的管理/文件写入与P4执行Envelope分离。P4仅修正依赖故障标签及验证夹具，业务引擎未改；正式身份、Portal、NAS、数仓和真实数据库仍待各自验收。

## 2026-11-11 P4 本地联调专项

本分支 p4/ 按用户明确批准托管五套 P4 工具，业务归属仍是 P4；不表示 P1 业务启动。P4 自有任务库与本机证据，Core 通过 HTTP 提供公共能力；不直接访问 Core 数据库。ANF/碧柔适配原 HTTP API，RAPIDO/哥伦比亚/Rituals在原保存流程使用独立 Native Messaging 通道。runtime 领取/续租后调用适配器，Core确认执行完成后P4保留业务结论并补交摘要审计。当前仅合成身份；原插件装载、两套文件页面、Rituals合成输入的真实扩展通信及两套本机HTTP闭环已验证，完整范围见p4/validation/STATUS.md。历史正文的 NOT_STARTED 指原 P1 范围。

本应用职责：日报、周报、月报、采集任务、数据校验、报表和后续数据分析。

数据库：`ops_p1_db`。数据库名称来自正式规划第 2 节。

总体架构仅链接：[当前 APPROVED 的 V1.1 设计基线](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/architecture/电商运营业务中台开发规划_V1.1.md)，对应设计见 [业务/公共服务文档](https://github.com/srinnnn/ops-platform-docs/blob/main/02_BUSINESS/P1_DATA.md)。

当前仓库无业务实现、无运行入口、无服务拓扑或已验证依赖。应用间只通过标准 API；后端不访问他库，前端不直连数据库。

用户已确认本项目代码尚未开发，无上线运行基线；技术栈、API 地址、运行参数待后续确认，不在本轮虚构。

## V1.1 P1 设计约束

日报、周报、月报的业务生命周期、指标/周期与校验独立归 P1，不能将日报汇总直接冒充周/月报。空值与缺失不得转零，金额/精度依确认数据契约，原始证据、来源、批次和 SHA256 需可追溯。P1 采集引擎与 P3 写入引擎独立。
有登录态采集规划走获准员工端；服务器 B1 规划承接无需登录的数据/文件处理和报表。core 只提供执行资源，不判业务成功；校验、Excel/NAS、测试数仓入仓及回读分阶段恢复，避免重复写入。当前 EXE、插件、本地 Playwright 和上述链路均未开发，不能继承来源中的“已验证”陈述。


## 技术语言分层（ADR-019）

本业务模块的后端工具服务统一采用 Python。具体 Python 运行版本、Web 框架和依赖由本模块实施目标卡确定，本 ADR 不强制 FastAPI 或统一框架。模块继续独立管理自身业务规则、任务生命周期、业务数据和数据库；通过版本化标准 API 使用 ops-core 的公共能力，不跨库访问。ops-core 唯一公共平台后端采用 Go；ops-portal 仅为统一前端，不新增 Portal 后端。详见 [ADR-019](https://github.com/srinnnn/ops-platform-docs/blob/main/05_DECISIONS/ADR/ADR-019.md)。

## 碧柔员工网页复查

Portal 选择原表后通过同源的 P4 v2 API 创建待上传任务。P4 用工作负载身份向 Core 登记意图，Portal 以员工会话完成绑定。P4 将原表上传 Core，校验回执后允许生成预览。确认本期规则后，P4 冻结输入并通过 Core 查就绪设备、幂等派发。P4 使用同任务的服务凭据读取原表，员工机按有效租约领用本任务及表格，在本地运行既有采集、核验程序。员工机保留冻结结果包并重试，直至 P4 确认 Core 已提交回执。P4 根据业务规则生成任务状态、结论及回执，通过工作区 API 持久化到 Core。Core 保存原表和结果包的字节，也从受控 NAS 路径向 Portal 提供已授权的品牌工具安装包。

员工助手从 Core 领取带 fencing_token 的 EMPLOYEE_AGENT assignment，从 P4 取本任务原表，在同一台员工机启动原有采集引擎。Core 校验设备身份、活动租约及员工绑定，P4 核对任务范围。扩展仍使用本机配对会话。原表、结果与工具集包通过各自的授权接口传输。

网页协调器使用 Core 记录的修订号提交更新。并发冲突时读取最新任务，在同一任务重新应用可重试的状态变更。创建沿用原员工幂等键。派发时间和文件操作 ID 在网络重试中保持稳定。每个新的 P4 进程从 Core 恢复任务，持续保持员工会话及租约校验。旧 SQLite 台账和工具目录只适用于隔离流程。

## ANF/HCO 与 BAPE 跨电脑复查

任务、输入及结果继续保存在 Core 工作区，员工授权随 SSO 工号。员工可从不同电脑打开原任务。Portal 授权页与当前本机程序使用该程序随机生成的校验值完成一次任务级交接。Core 颁发的临时资源凭据只服务于本次任务，P4 在输入、进度和结果接口继续核验同一租约及围栏。员工端保留本机工具回环边界和恢复日志。旧执行未确认结束时保留租约的排他处理和 Core 的待核对状态。

短期授权执行端先重新读取 P4 持久化结果和归档确认，再以 Core 事件确认执行完成。每次事件应答后保存接续位置。丢失应答时只重发同一个事件或同一份结束证据。Core 返回待核对状态时保留原任务日志，员工可继续查看已归档结果。外部浏览器的终止和账号锁的解除由 Core 的结束证据核验决定。

P4 验证签名回执时把受信工具身份限制到已配置的品牌、应用和店铺，同时匹配有效租约、已冻结输入及已归档结果。证明认证使用独立密钥，员工端只转发签名。Core 持久化证明摘要并裁决是否解除账号占用。旧工具具备相应签名能力前，短期模式拒绝启动其复核任务。
