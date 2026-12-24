---
document_id: OPS-CORE-README-MD
title: "Core Go公共后端"
version: V0.3-GO
status: REVIEW
created_at: 2026-11-09
updated_at: 2026-11-20
maintainer: "项目负责人实名待核实"
applications: ops-core
related_adrs: "ADR-019、ADR-020 APPROVED；其他 ADR 及真实环境门禁见文档中心"
---

# ops-core

[RAPIDO 中台候选](docs/API_CONTRACT.md#rapido-platform)复用现有工作区保存本人按场确认的标准与复查报告。优惠券按原设备、任务和最新复核归档核实停止。未部署，无新增授权或数据库迁移。

飞书通知本地候选。按可信工号关联员工，支持核对、撤销、五品牌按权限通知、发送历史和安全重试。详见[接口契约](docs/API_CONTRACT.md)。

当前开发先读[文档入口](docs/README.md)及[基础平台边界](../governance/zh-CN/foundation-boundary.md)。已验版本以[固定基线](../governance/foundation-baseline.json)为准；下文历次候选、试点和授权状态保留其当时语义，不自动开放历史Functions。

基础版工作站可读取已登记的个人历史复查摘要。部署参数与现有员工授权、任务绑定的核对方式见[历史复查](docs/API_CONTRACT.md#员工工作台和管理中心的-core-派发记录)。

工作总览可按任务编号、执行编号或品牌展示名查询本人授权派发记录，并保留状态、品牌和应用筛选。

工作站可使用 Core 保存、查询和归档个人或公司模板，见[员工工作流模板](docs/API_CONTRACT.md#员工工作流模板)。

管理中心可按当前反馈状态查询全量分页结果，见[员工反馈契约](docs/API_CONTRACT.md#员工反馈)。

有效超级管理员可以通过员工管理 API 给新建或已有员工预登记 UAC 登录名，并查询首次登录绑定状态。[员工 UAC 登录名预登记](docs/API_CONTRACT.md#员工-uac-登录名预登记)

Core 提供 UAC/OIDC 适配、员工、品牌、四级权限、应用目录、审计统计、文件、受控数仓及自动化资源管理。不管理 P1-P4 业务任务生命周期、业务重试或最终成功，不跨库。

全局架构唯一来源为 [ops-platform-docs](https://github.com/srinnnn/ops-platform-docs)。[ADR-019](https://github.com/srinnnn/ops-platform-docs/blob/main/05_DECISIONS/ADR/ADR-019.md) 批准 Core 使用 Go、P1-P4 工具后端使用 Python、Portal 只提供统一前端；[ADR-020](https://github.com/srinnnn/ops-platform-docs/blob/main/05_DECISIONS/ADR/ADR-020.md) 规定 Core 每环境选择一种数据库、正式设计使用两个 Core 副本。

## 计划维护服务

`cmd/maintenance` 只处理维护期间的 HTTP 请求。它独立构建，不能代替正常 Core、迁移程序或版本续登记任务。见[维护响应与验证](docs/API_CONTRACT.md#maintenance)和[交付标准](../governance/zh-CN/remote-delivery-policy.md#maintenance)。

## 当前源码与验证状态

本轮镜像配置内置基于 main `d14d50aefd28e59e767d7e904552e2e67771d0fd`（PR #51 已合并）。镜像随包提供非秘密 SIT 配置，沿用 bee-env；Jenkinsfile 和锁定依赖保持。`go.mod` 要求 Go 1.26.0；早期 [M0 技术选型](docs/M0_GO_TECH_SELECTION.md) 中的 Go 1.27 属于历史基线，当前构建方式见[开发说明](docs/DEVELOPMENT.md#bee-镜像构建)。

已保存的 `b45106a20163f8e89567aa3938d1205f1555e806` 验证使用 Go 1.26.2：Windows 与 Linux 各 284 项顶层测试通过、3 项跳过，vet、mod verify 和 OpenAPI 字节对照通过。该记录没有运行真实数据库测试；本地容器使用隔离替代基础镜像，不是公司 Harbor 镜像验收。后续提交的实际检查及 BEE 构建状态分别见 [CHANGELOG](docs/CHANGELOG.md) 和[开发说明](docs/DEVELOPMENT.md)，不得把该历史结果直接记到新 SHA。

中心 [DOCUMENT_INDEX](https://github.com/srinnnn/ops-platform-docs/blob/main/00_MASTER/DOCUMENT_INDEX.md#项目阶段与授权登记) 登记 DEVELOPMENT / GRANTED，发布仍为 NOT_GRANTED。公司目标 SIT、正式共享存储、真实部署与 LIVE 各自验收；代码合并、隔离数据库或本地 UAC 联调记录均不自动满足这些门禁。当前 `RELEASE_CANDIDATE=NOT_CREATED`、`PRODUCTION_DEPLOYED=NOT_RUN`、`LIVE=NOT_RUN`。

## 当前能力入口

| 能力 | 使用与约束 |
|---|---|
| 员工身份 | OIDC 会话与 `issuer + sub` 身份映射；域账号首次绑定使用版本化 HMAC 预登记；受控 OS 操作者执行登记、撤销与更正，见[开发说明](docs/DEVELOPMENT.md#uac-域账号首次绑定) |
| 品牌与权限 | 品牌名称、别名、组合关系和启用状态；员工访问仍须有效品牌成员及适用授权，品牌 ACTIVE 不自动开通权限 |
| 管理读取 | 品牌应用、员工品牌/板块成员三 GET 使用已批准 V1.1 契约；委托范围无法安全表达时拒绝，见 [API](docs/API_CONTRACT.md) |
| 本人操作回执 | 显式启用后持久化员工门禁、结果与确认；UNKNOWN 保留门禁、原键防重放和可信恢复；Portal 通过本人接口查询和确认 |
| 审计管理 | 北京时间自然日汇总、时间/结果筛选与稳定分页；默认关闭，需 0008 迁移及独立 Cursor 凭据配置；Portal 独立消费汇总和失败明细 |
| 文件 | 上传意图、暂存/封存证据、授权下载和恢复；隔离本地适配器不代表正式 NAS 已接入 |
| 数仓与自动化 | 受控数据集与批次协调、资源/执行/租约；真实适配和 B2 按各自准入门禁，Core 不判断 P1-P4 最终业务成功 |
| 品牌主数据初始化 | `initialize-brand-master` 内嵌 26 条已确认候选；维护命令支持显式 `-dry-run` 或获批的 `-execute`，执行绑定批准的数据库指纹。上海 SIT 也可通过限时发布请求，在版本续登记时导入品牌。 |

## 配置与运行边界

`config/mysql.example.json` 与 `config/postgres.example.json` 是无秘密配置模板，不是可直接使用的 SIT 或生产配置。一个实例只连接一种数据库，不双写、不自动切库；SQLite 只允许显式 test 模式。默认通过 OSVault 引用读取静态秘密；BEE 可显式选择 `secret_provider.type=bee-env`，由平台“秘钥类型”环境变量注入，JSON 只保存引用与变量名。登录临时材料仍通过现有 AES-GCM 数据库密文存储保存。部署步骤见 [BEE 秘密配置](docs/DEVELOPMENT.md#bee-秘密配置与单实例-sit)。

服务启动不迁移。显式 `migrate` 支持空专属库初始化和已知历史版本升级；当前版本为 `0008_audit_dashboard`，完整账本为 0001 至 0008。未知非空库、未知版本和部分迁移会拒绝继续；HA 迁移后须按批准流程续登记再启动新副本。细节见 [DATABASE](docs/DATABASE.md)。

`storage_root=./var/core/files` 相对于进程工作目录解析。应固定专属工作目录或配置获准的绝对路径；`/var/` 已从 Git 排除。本地文件适配器不是 NAS，生产模式禁止启用。UAC 的实际 Issuer、Client、回调、凭据及可信域账号映射按批准的目标配置提供；通用示例只表达格式；按用户授权新增的 config/bee-sit.json 保存已确认 SIT 非秘密参数，域名由运行变量提供，不代表真实 UAC 已验收。

## 工程入口

`cmd/core` 提供服务及显式运维命令：

- `serve`、`version`、`migrate`、`database-fingerprint`。
- `bootstrap-admin`、`cleanup-auth`。
- `uac-operator-identity`、`register-uac-domain-account`、`uac-domain-account-registration`、`revoke-uac-domain-account`。
- `register-ha-contract`、`renew-ha-contract`。
- `inspect-local-files`、`recover-local-uploads`、`initialize-brand-master`。

各写命令须满足对应运维身份和目标授权，入口存在不代表已获执行批准。本机二进制默认监听 `127.0.0.1:8000`；容器 CMD 显式使用 `-listen 0.0.0.0:8000 -allow-non-loopback`。非回环监听要求 local/production 模式且关闭本地适配器，具体规则见[监听配置](docs/DEVELOPMENT.md#容器监听配置)。BEE 网络、健康探针、日志/存储挂载和秘密后端仍须按目标平台验证。`cmd/openapi` 生成接口清单；MySQL/PostgreSQL readiness 与 UAC preflight 是独立离线检查工具，不能据工具名称声明已完成数据库或 UAC 集成。

[AGENTS](AGENTS.md) · [目标卡](docs/OPS_CORE_BACKEND_V1_CHARTER.md) · [架构](docs/ARCHITECTURE.md) · [API](docs/API_CONTRACT.md) · [数据库](docs/DATABASE.md) · [开发说明](docs/DEVELOPMENT.md) · [CHANGELOG](docs/CHANGELOG.md)。

## 历史交付与证据索引

以下报告保留各自的固定源码、授权、测试和未完成项。报告中的“本轮”、Go 1.27、PR Draft 状态及 NOT_RUN 均按原任务日期解释，不作为当前分支状态。旧 README 的完整批次记录保存在 [b45106a 历史版本](https://github.com/srinnnn/ops-core/blob/b45106a20163f8e89567aa3938d1205f1555e806/README.md)。

| 历史主题 | 原始记录 |
|---|---|
| 初始开发与静态整改 | [整改记录](docs/REFINEMENT_V1_REPORT.md)、[本地验证](docs/LOCAL_VALIDATION_V1_REPORT.md) |
| 管理读取与兼容 | [读取缺口矩阵](docs/READ_CONTRACT_GAP_MATRIX.md)、[现行接口契约](docs/API_CONTRACT.md)、[管理读取 V1](docs/MANAGEMENT_READ_API_V1.md)、[V1.1 对照](docs/CURSOR_CONTRACT_ALIGNMENT_V1.md) |
| 数据库与双进程 | [HA 目标](docs/DATABASE_PORTABILITY_HA_V1.md)、[数据库说明](docs/DATABASE.md)、[双进程/LB 合成验证](docs/TWO_REPLICA_INTEGRATION_REPORT.md)、[MySQL 离线准备](docs/MYSQL_INTEGRATION_REPORT.md)、[PostgreSQL 离线准备](docs/POSTGRESQL_INTEGRATION_REPORT.md) |
| 日志与文件 | [JSON 日志](docs/ELK_LOGGING_V1.md)、[日志策略](docs/LOGGING_POLICY_V1.md)、[运维确认](docs/LOGGING_OPERATIONS_CONFIRMATION.md)、[本地日志配置片段](config/logging.local.fragment.example.json)、[共享文件组件验证](docs/SHARED_FILE_STORAGE_REPORT.md) |
| 品牌、UAC、权限 | [品牌管理](docs/BRAND_MANAGEMENT_V1.md)、[UAC 离线预检](docs/UAC_CONNECTIVITY_REPORT.md)、[委托读取设计](docs/DELEGATED_ADMIN_READ_DESIGN.md) |
| 阶段交付与回执 | [综合验收准备](docs/COMPREHENSIVE_ACCEPTANCE_V1.md)、[当时总控状态](docs/CORE_COMPLETE_DELIVERY_REPORT.md)、[可靠性整改基线](docs/OPS_CORE_RELIABILITY_REMEDIATION_V1.md)、[操作回执 M0](docs/OPS_CORE_OPERATION_RECEIPT_IMPLEMENTATION_M0.md) |

## 镜像构建

根目录 [Jenkinsfile](Jenkinsfile) 保留运维标准流水线的阶段、分支条件、通知、凭据引用、镜像命名和上传方式。用户于 2026-11-17 明确授权在标准文件中补充 #7 已成功的公司 Jenkins 主机编译步骤；本版本不再与原件逐字节相同。主机选择 Go 1.26，复用 [build-bee.sh](scripts/build-bee.sh) 生成绑定源码 SHA 的 Linux 二进制，再打包并推送 `alish-bzreg-registry-vpc.cn-shanghai.cr.aliyuncs.com/rsc-1zu/rsc-1zu_ops-core:<提交前7位>`。

[Dockerfile](Dockerfile) 恢复 #7 的运行镜像打包方式：公司 `ic/base-norm:v0.1`、`vmuser`、已编译产物及非秘密 SIT 配置、非 root 和 SHA256 校验。它不依赖镜像内安装 Go。[.dockerignore](.dockerignore) 只放行 `ops-core`、`ops-core.sha256`、`build-info.txt`、`config.json` 和 `config.json.sha256`；源码、测试、Git 元数据、其他配置和秘密文件不进入镜像上下文。

流水线在推送前校验容器输出的完整源码版本；标准 `docker push` 成功后执行 `docker pull`，核对读回镜像 ID 与本次构建一致并输出仓库摘要。推送/读回失败不能当作可发布镜像成功，也不自动重试。主机编译失败时不会继续打包或推送。本轮未增加业务测试阶段或安全重扫；模板中 testing/ci 的 Java 步骤仍不适用于 Go，当前验收限定 main。

最近已保存的公司构建为 PR #51 合并提交 `d14d50a` 的 BEE #13（1342119），已完成构建及 Harbor push/pull 读回，未部署。本轮内置配置属于新版本，须单独经 PR 审核并重新构建，不能沿用 #13 作为本轮通过证据。

镜像上传可读取、BEE 镜像检查通过、SIT 服务运行是三个独立结果。秘密读取适配仍须使用新版本镜像在目标环境验收；实际发布还需验证目标数据库连接及显式迁移、配置、端口/探针、卷权限及 UAC 回调，见[开发说明](docs/DEVELOPMENT.md#容器运行前提与当前缺口)。本轮不提交部署、不执行真实迁移或正式数据初始化。

## 镜像内置 SIT 配置

[config/bee-sit.json](config/bee-sit.json) 是 SIT 专用非秘密配置。构建脚本将实际源码 SHA 写入副本，Dockerfile 将副本放到 `/etc/ops-core/config.json` 并校验 SHA256，无需单独挂载配置文件。密码与密钥仍由 BEE 秘密变量注入。

域名尚未分配。取得 Portal HTTPS 域名后，填 BEE 普通变量 `OPS_CORE_PUBLIC_ORIGIN=https://实际域名`（无末尾斜杠），程序确定同源 `/api/core/v1/auth/callback` 和退出地址 `/`；这两个准确地址仍须由 UAC 登记。缺域名时启动前明确拒绝，不回退 localhost。以后更新域名须重新发布并按原流程登记/续登记 HA，无需重编译。

数据库连接、显式迁移及契约登记、持久日志卷、健康探针和真实 UAC 登录仍需目标验收。文件存储 `sit-files-unconfigured` 表示尚未接入，本地适配器保持关闭。详见 [内置配置步骤](docs/DEVELOPMENT.md#内置-sit-配置与域名)。

BEE 容器探针可使用 `GET /customize_health`（端口 8000）检查 Core 就绪状态。

上海 SIT 首次使用空 PostgreSQL 库时，发布人可用限时请求选择镜像内的首次初始化。操作步骤、日志回执和恢复方法见[首次发布](docs/DEVELOPMENT.md#上海-sit-首次发布)。普通发布仍使用现有的服务启动校验。

已建表的上海 SIT 可在首位管理员尚未登记时，按小写工号预登记首管。员工第一次通过 UAC 登录时绑定其已验证身份。[首管预登记流程](docs/DEVELOPMENT.md#上海-sit-首位管理员)

上海 SIT 已登记管理员后的代码更新可使用镜像内的限时版本续登记。日志挂载就绪后才开始切换版本。[SIT 日志挂载与版本更新](docs/DEVELOPMENT.md#上海-sit-日志挂载与版本更新)

已启用碧柔 P4 工作区的上海 SIT 可通过同一镜像两轮 Bee 滚动发布开通 ADR-023 首批工作区并发布 BAPE 工具包。[试点滚动发布流程](docs/DEVELOPMENT.md#bee-滚动启用-adr-023-首批试点)

上海 SIT 在兼容发布阶段把 ANF/BAPE 工具包上架到 Core NAS。员工安装并完成本机签名配置后，再启用按任务授权。[可携带授权滚动切换](docs/SIT_PORTABLE_REVIEW_ROLLOUT.md)

Core 进程在探针执行前退出时，在 BEE 的 Pod 日志中查看上一轮容器的 stderr。PostgreSQL 建连失败时可按错误码区分域名解析、端口拒绝和服务端认证等原因。启动阶段错误码及排查顺序见[启动失败诊断](docs/DEVELOPMENT.md#启动失败诊断)。

## P1 公共服务

公共后端保留字段字典、任务归属、文件和授权。旧日报工作台、合并报表及专属回调已撤下。既有工作区配置仅参与历史一致性核验，不能重新开通旧日报。详见[应用与工作区边界](docs/API_CONTRACT.md#已退役的日报工作台)。

## P1 多品牌字段字典

P1 可使用员工会话按品牌读取字段映射，并按报表或功能筛选。每条映射保留原始字段、来源、单位、口径和审核状态。运营核对口径时使用 `draft` 记录，自动任务使用已确认且适用于该报表的映射。部署配置与调用示例见 [本地开发](docs/DEVELOPMENT.md#p1-字段字典配置) 和 [API 契约](docs/API_CONTRACT.md#p1-品牌字段字典)。

### P1 / P4 本地开发交付

PostgreSQL 字典支持显式导入、发布、历史查询和回退。Core 提供 P4 服务端归档和 P1/P4 任务指标汇总的实现。实际联调还需确认共享容器初始认证、试点配置、回调使用的业务身份以及 NAS 和指标来源。维护与联调范围见 [开发文档](docs/DEVELOPMENT.md#postgresql-字典维护)。

上海 SIT 的文件适配器复用 `/service/data/ops-core/files` 上的共享 NFS。发布和验收步骤见 [上海 SIT 文件存储](docs/DEVELOPMENT.md#上海-sit-文件存储)。

碧柔网页复查任务支持共享容器登记归属及员工会话授权。配置见 [开发指南](docs/DEVELOPMENT.md#biore_web_review_v1-配置与-sit-验收交接)，服务和 Portal 调用说明见 [API 契约](docs/API_CONTRACT.md#biore_web_review_v1-员工任务绑定增量候选)。

Portal 品牌工具集可通过 Core 读取和下载碧柔安装包。发布侧将目录清单及 ZIP 放在 Core 共享 NAS 的 `brand-toolkits/biore/` 下。[工具集准备与核对](docs/DEVELOPMENT.md#碧柔品牌工具集)

ANF、HCO 和 BAPE 通过同一 Portal 工具集按各自品牌和 P4 应用下载安装包。[首批 P4 试点工具集](docs/DEVELOPMENT.md#首批-p4-试点工具集兼容)

Core 提供工作负载使用的任务工作区持久化接口。首个接入范围为碧柔 P4，其他首批试点通过独立范围授权接入。业务应用继续负责状态推进，Core 保存状态快照和并发修订。[配置与迁移](docs/DEVELOPMENT.md#任务工作区配置和迁移)

上海 SIT 可通过 Bee 一次性启用工作区与品牌工具包。发布前先让同镜像的过渡副本就绪，然后以受控参数启用迁移和归档访问。详见 [Bee 滚动启用上海 SIT 工作区](docs/DEVELOPMENT.md#bee-滚动启用上海-sit-工作区)。

P4 跨电脑接单候选的本地验证与配置见 [开发说明](docs/DEVELOPMENT.md#p4-跨电脑接单候选验证)。

登录失败时，用页面上的 `request_id` 在 Core 应用日志中搜索 `login_diagnostic`。[登录诊断字段和查询步骤](docs/LOGGING_POLICY_V1.md#登录诊断)

碧柔 P1 日报支持由 Functions 通过已有任务工作区读取 PostgreSQL 中的版本化业务规则。接口、迁移与兼容顺序见 [接口契约](docs/API_CONTRACT.md) 和 [数据库](docs/DATABASE.md)。


通用飞书任务提醒候选的配置、迁移和验证入口见 docs/DEVELOPMENT.md「A15 自动触发接线候选」，接口和状态见 docs/API_CONTRACT.md「通用任务飞书提醒」。公司发布状态以固定交付证据为准。

立即提醒可省略 remind_at，显式迁移须安装 0023 请求语义账本；旧提醒记录保持原值。定时与立即模式共享现有回执、队列及发送器。

任务中文名称通过本人执行显示名接口保存于独立 0024 表；列表、详情、搜索及新提醒正文优先展示名称。名称修改不改变执行信封、状态或租约。

基础员工设备连接候选见 [接口契约](docs/API_CONTRACT.md#基础员工设备绑定候选)；只允许本人设备状态和心跳，不允许领取或执行历史业务。默认关闭，0025 与实际 SIT 启用须独立授权。
