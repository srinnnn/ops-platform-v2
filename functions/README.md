---
document_id: OPS-P1-DATA-README-MD
title: "ops-p1-data"
version: V1.1
status: DRAFT
created_at: 2026-11-05
updated_at: 2026-11-17
maintainer: "待用户指定（角色：ops-p1-data 文档维护负责人）"
applications: "ops-p1-data"
related_adrs: "见文档中心 ADR_INDEX.md"
---

# 中台 V2.0 Functions / Ops Platform V2.0 Functions

正式镜像启动需显式配置。离线预检命令、试点范围和四域制品缺口见[正式镜像就绪报告](../docs/FUNCTIONS_PRODUCTION_IMAGE_READINESS.md)。 / The formal image requires explicit configuration. See the [readiness report](../docs/FUNCTIONS_PRODUCTION_IMAGE_READINESS.md) for offline preflight, pilot coverage and pending four-domain inputs.

查看 [V2 本地验证与离线构建](docs/V2_LOCAL_VERIFICATION.md) 以验证各业务域、构建 P1/P4 组合或在获准环境显式启用 P3 只读预览。P3 共用入口默认关闭。下文保留源仓的业务开发历史。实际启用范围以 V2 接入及验收记录为准。

See [local verification and offline builds](docs/V2_LOCAL_VERIFICATION.md) for domain regressions, the combined P1/P4 build, and the default-disabled P3 preview. The source repository's development history follows.

Linux 可构建独立的 [系统验收镜像](docs/V2_LOCAL_VERIFICATION.md#同一提交的隔离系统验收--same-revision-isolated-system-acceptance)，使用真实 Portal、Core、Functions 入口和合成数据。 / Linux can build the isolated system acceptance image for the real Portal, Core, and Functions entry points using synthetic data.

<a id="toryburch-weekly"></a>
## ToryBurch 渠道周报

共享入口 `functions_listener` 挂载 `/p1/{brand_id}/p1-tb-channel-weekly/api/weekly`，未设置 `OPS_P1_TB_BRAND_ID` 时该路径返回 404。另需通过部署环境提供 `OPS_P1_TB_CORE_ORIGIN`、`OPS_P1_TB_PUBLIC_ORIGIN` 和专用的 `OPS_P1_TB_WORKSPACE_SECRET`。沿用 [Core 的工作区范围和品牌核验](../backend/docs/API_CONTRACT.md#toryburch-weekly)。此分支不启用实际品牌或变更员工授权。

单次任务只收一个北京时间已结束的周日到周六。按平台字典核对 24 列二级渠道、25 列引流渠道，一表最多 8 MiB。明细逐页校验后各归档一次。UV 按一级渠道分组，PAID 按渠道描述顺序匹配前缀，未匹配的保留空白。两份 Excel 均按组加总成交金额、UV 和成交订单数。只在两份文件已归档后报告完成。

在 functions 下使用已有测试依赖运行 `python -m pytest -q tests`。对接本机 Core 时将 `OPS_TB_WEEKLY_TEST_PYTHON` 指向该 Python 解释器，在 backend 下运行 `go test -tags baseplatform -run '^TestChannelWeekly' -count=1 ./internal/core`。跨组件用例使用临时存储、合成员工和合成数据。

# 源仓 ops-p1-data / Source repository history

## 本功能分支的 P4 本地适配专项

碧柔首单接入 Core 服务归档契约。P4 启动入口支持从 BEE 对应环境变量读取工作负载凭据，后台按持久化台账恢复补传。正式工作负载和公司 NAS 留待 SIT 验收。见 [P4 归档说明](p4/README.md#碧柔服务归档本地联调)。

碧柔员工端可向隔离 P4 服务交接当次证据 ZIP。P4 依据已保存任务核对原表和结果，在同一事务登记归档。配置、重发和验收范围见 [文件交接说明](p4/README.md#碧柔员工端文件交接)。

2026-11-19 P4 五套工具支持可选本机文件归档，复用 Core 文件上传、回执恢复和授权下载校验。见 [本机归档配置及补传](p4/README.md#五套工具本机文件归档)。

2026-11-17 P4 插件整改：补齐哥伦比亚/Rituals 持久待协调记录、Rituals 本机核验前检查及三套插件 P4 通信超时拒绝。真实插件与本机组件六个隔离合成场景通过；完整启动竞争和物理停止仍待共同解决，见 [整改范围与验证](p4/validation/P4_SIDE_FIXES_20261117.md)。

2026-11-16 本地启动保护：本机 HTTP 创建任务的短时交接与租约失败登记使用同一锁，扩展获取绑定任务时重新读取 Core 执行和租约。扩展 URL 发布仍存在检查与回调竞争，启动准入后的租约变化、实际停止与分布式围栏仍待验证，详见 [P4 说明](p4/README.md)。

用户指定将五套 P4 工具及共用连接层托管在本分支的 [p4/](p4/README.md)，业务仍归 P4，安踏 POP 排除。PR #6完成态整改后，Core e465139 下74项P4联调通过；同步main 346dc5a后15项P1回归通过。覆盖七项公共能力合成契约及五套代表性合成闭环；实际范围见 [验证记录](p4/validation/STATUS.md) 与[整改记录](p4/validation/PR6_FIX_20261113.md)。依赖完整性检查此前未通过，本轮未重跑，不能声明全部检查通过。仅交付功能分支及复审源码，不部署、不合并 main、不上传 Core。旧Draft包不含此次修复；下面 P1 初始化/治理记录保留其历史范围，不表示此次 P4 已获生产准入。

本次已实现哥比（Columbia）**选品汇总、素材索引两个模块的Python后端**，提供独立源码、HTTP接口、Excel导入导出、持久化与回归测试。原插件未修改；前端未放进此仓库。

本地单用户版未接入Core真实账号／权限、公司NAS、生产MySQL或云端部署。另提供 Core 平台模式（`P1_MODE=core` + `ops_p1_data.core_app:create_app --factory`），经 P1 网关和 Core 会话／品牌应用权限运行；合成联调范围见[集成记录](docs/P1_CORE_INTEGRATION_V1.md)。当前代码不能作为生产上线完成的证据。

- [接口文档（中文）](docs/COLUMBIA_P1_API.md) · [OpenAPI](docs/openapi.json)
- [实施范围与功能完整性](docs/IMPLEMENTATION_SCOPE.md) · [验证记录](docs/VALIDATION.md)
- [启动与测试](docs/DEVELOPMENT.md) · [数据库说明](docs/DATABASE.md)
- [原源码哈希](docs/source-provenance.json)

Python 3.12+；`python -m pip install -e .`。设置`P1_LOCAL_MODE=1`及至少32字符的随机`P1_LOCAL_TOKEN`后执行`python -m ops_p1_data`，默认地址`http://127.0.0.1:18821`。详见开发说明。

源码在`src/ops_p1_data`，测试在`tests`。`tests/reference`的JS是原引擎回归参考，后端运行无需Node；运行对照测试时才需要Node。

职责：日报、周报、月报、采集任务、数据校验、报表和后续数据分析。

P1 当前状态：仅初始化文档基线；P4 合成适配状态见上文。BEE_DEPLOYMENT = NOT_STARTED。

文档中心：[ops-platform-docs](https://github.com/srinnnn/ops-platform-docs)，当前批准的架构设计基线 V1.1。

## 对应文档
- [02_BUSINESS/P1_DATA.md](https://github.com/srinnnn/ops-platform-docs/blob/main/02_BUSINESS/P1_DATA.md)

## 开发前必读
本仓库 [AGENTS.md](AGENTS.md) → [全局 AGENTS 完整正文](https://github.com/srinnnn/ops-platform-docs/blob/main/AGENTS.md) → [DOCUMENT_INDEX](https://github.com/srinnnn/ops-platform-docs/blob/main/00_MASTER/DOCUMENT_INDEX.md) → [PLATFORM_OVERVIEW](https://github.com/srinnnn/ops-platform-docs/blob/main/00_MASTER/PLATFORM_OVERVIEW.md) → [V1.1 正式架构规划](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/architecture/电商运营业务中台开发规划_V1.1.md) → 对应业务文档 → [相关 ADR](https://github.com/srinnnn/ops-platform-docs/blob/main/05_DECISIONS/ADR_INDEX.md) → [本应用技术文档](docs/ARCHITECTURE.md)。

Private 文档中心或任何必读文件无法实际读取时暂停依赖该文档的任务，标记 BLOCKED_DOCUMENT_CENTER_UNAVAILABLE 并申请资料；不得猜测。通过 GitHub 正常仓库权限访问，不保存 Token。

## 本地资料
[API 契约](docs/API_CONTRACT.md) · [数据库](docs/DATABASE.md) · [开发流程](docs/DEVELOPMENT.md) · [变更记录](docs/CHANGELOG.md)

## 阶段与授权
任务开始前按本仓库 AGENTS 核对 [项目阶段与授权登记](https://github.com/srinnnn/ops-platform-docs/blob/main/00_MASTER/DOCUMENT_INDEX.md#项目阶段与授权登记)。当前 current_project_stage=BASELINE、stage_confirmation=CONFIRMED_BY_USER（用户 2026-11-06 确认），development_authorization=NOT_GRANTED、release_authorization=NOT_GRANTED。本轮仅治理修复；文档更新或 PR 合并不自动提升阶段，不允许因此开始业务开发。业务实现及 BEE_DEPLOYMENT 仍为 NOT_STARTED。

## V1.1 对齐与真实状态

文档中心 PR #3 已合并，当前读取其 main 的 V1.1 APPROVED 设计基线（本轮核对 SHA：`bd10cda334c88ae8cceb01824fd1213e9ea2dd92`）；所有必读文档以当前 DOCUMENT_INDEX 登记的路径和批准范围为准。本应用 PR #2 仍待独立复审和合并，不将设计批准等同于完整契约、安全、业务实现或生产授权。
2026-11-06 用户明确“所有的代码还没有开发”：本应用、EXE、Chrome 插件和本地 Playwright 均无本项目已实现能力，不能继承源规划中的历史“已验证”描述。
用户已明确确认当前阶段为 BASELINE：先评审并冻结契约，再决定开发范围；本轮只完成文档消费者适配，不授予 DEVELOPMENT 或 RELEASE 权限。业务实现 NOT_STARTED；T1/T2/T3/T4 NOT_TESTED；LOCAL_BUILD=NOT_STARTED；RELEASE_CANDIDATE=NOT_CREATED；PRODUCTION_DEPLOYED/LIVE=NOT_RUN。
补充必读：[M0 真实现状](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/alignment/V1_1_CURRENT_STATE_REPORT.md)、[统一执行协议草案](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/contracts/V1_1_EXECUTION_PROTOCOL.md)、[Runtime A/B 契约](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/contracts/V1_1_RUNTIME_CONTRACT.md)、[风险与准入](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/alignment/V1_1_GAP_AND_RISK_REGISTER.md)。
用户已确认采用 V1.1 正文方向：execution_target=EMPLOYEE_AGENT / SERVER_WORKER / SERVER_EPHEMERAL_BROWSER，并使用 payload_ref；用户已批准协议 `1.1-draft.1` 的 Envelope 结构有限冻结，ENVELOPE_STATUS=FROZEN_AFTER_APPROVAL；FULL_CONTRACT_STATUS=NOT_FROZEN；AUTH_STATUS=PENDING；LEASE_STATUS=PENDING；DATABASE_STATUS=PENDING；B2_SECURITY_STATUS=PENDING；CONSUMER_CONFIRMATION=PENDING。不能静默修改已冻结结构或扩大为完整运行契约冻结。临时浏览器 B2 的 IT/安全/平台规则批准及残留/容量实测独立于架构方向，当前不具备生产准入。


有限冻结的唯一记录为 [ENVELOPE_FREEZE_RECORD](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/contracts/ENVELOPE_FREEZE_RECORD.md)；岗位与实名核验见 [OWNER_REGISTER](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/contracts/OWNER_REGISTER.md)；消费者确认见 [CONSUMER_CONFIRMATION_MATRIX](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/contracts/CONSUMER_CONFIRMATION_MATRIX.md)，剩余运行门禁见 [REMAINING_CONTRACT_GATES](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/contracts/REMAINING_CONTRACT_GATES.md)。负责人岗位已指定但实际姓名仍 OWNER_UNCONFIRMED；本仓文档同步不代表本人兼容确认或 API Owner 签署，不能以作者账号代替实名。

## 碧柔网页复查

员工在 Portal 碧柔工作区上传 XLSX 时取得任务号，原表保存到 Core。员工确认本期商品与规则后，P4 才派发同一任务，员工端在已有 Chrome 登录环境中采集。P4 决定业务结论及任务推进，通过 Core 工作区接口和独立凭据持久化任务与文件回执。Core 保存原表和结果包，并通过 Portal 碧柔品牌工具集提供 Windows 程序和 Chrome 插件。[接口](docs/API_CONTRACT.md) · [构建与配置](delivery/p4/README.md)

## 上海 SIT 首批业务试点

P4 的 ANF/HCO 活动复查、BAPE 价格核验及 P1 的碧柔日报共用业务仓和 SIT 入口。运行与验收见 [首批试点说明](docs/SIT_FIRST_PILOTS.md)。

Bee 正式构建固定使用 P4 试点镜像，并在隔离容器验证 ANF/HCO、BAPE 和碧柔复查入口。P1/P4 组合目标 `sit-pilots` 可单独验证，验证镜像保留在本机。[P4 镜像构建说明](delivery/p4/README.md) · [P1 依赖说明](delivery/p1/README.md)

ANF/HCO 活动复核和 BAPE 价格核验的员工端候选支持 Portal 按任务授权，在换电脑后打开原任务并使用当前电脑的工具。见 [员工端安装和使用](delivery/p4/pilot-desktop/README.md)。
