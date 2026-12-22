---
document_id: OPS-CORE-DOCS-ARCHITECTURE-MD
title: "Core Go应用架构"
version: V0.3-GO
status: REVIEW
created_at: 2026-11-09
updated_at: 2026-11-20
maintainer: "项目负责人实名待核实"
applications: ops-core
related_adrs: "ADR-019、ADR-020 APPROVED；其他 ADR 及真实环境门禁见文档中心"
---

# Go应用架构

全局架构唯一来源为 [V1.1 APPROVED 设计基线](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/architecture/电商运营业务中台开发规划_V1.1.md)，语言层按 [ADR-019](https://github.com/srinnnn/ops-platform-docs/blob/main/05_DECISIONS/ADR/ADR-019.md)。Core 是 Go 公共后端；P1-P4 是 Python 业务后端，Portal 只做统一前端。语言分层不增加服务，不改变 API、权限、数据库隔离和任务所有权。

当前采用 Go net/http ServeMux、GORM 及 MySQL/PostgreSQL 方言驱动。`go.mod` 要求 Go 1.26.0，BEE 构建适配沿用锁定依赖；[M0](M0_GO_TECH_SELECTION.md) 保留最初技术选型及当时工具链依据，当前构建方式见 [DEVELOPMENT](DEVELOPMENT.md)。本文说明当前实现，不把历史报告的工具链、PR 状态或测试范围延伸为本轮事实。

## 当前代码调用链

基础版的历史复查摘要从 Core 原有执行和绑定表读取，服务、品牌和应用范围来自独立只读配置。读取沿用现行员工授权及原任务绑定。配置随 Core 双副本注册摘要核对。

员工派发搜索复用本人执行列表。在授权检查后按已有编号或品牌展示名匹配，随后按执行创建时间和编号分页。搜索无需调用业务服务。
cmd/core → net/http → 可信 Principal → 品牌/板块/应用/操作权限 → GORM 事务及幂等 → Core 自有数据库或受控适配器 → 结果读回。内部按 management、oidc、auditing、files、warehouse、automation 分模块；core/app/models 提供公共配置、错误、事务和模型。数据库连接、类型、事务隔离及 keyset 排序差异由 OpenDB、迁移和专用数据库适配逻辑处理，业务边界保持一致。无跨库访问、消息队列、Redis 或额外微服务。

权限为角色与个人追加权限并集，上级成员和品牌应用开通逐次检查。品牌停用递增 epoch，恢复须重新授权。超级管理员管理全局，业务访问仍受品牌及应用启用约束。

工作流模板属于 Core 的公共工作站元数据：个人模板按所有者隔离，公司模板受超管发布权限控制，读取仍核对当前品牌应用授权。模板只为创建界面提供范围和说明，业务参数、派发及结果仍由经批准的执行和领域契约负责。

P4 短期执行使用员工会话、当次任务与批准的品牌应用范围。P4 工作负载验证本机停止签名，Core 回读任务绑定及已归档结果，并在接受同次完成事件的事务内释放对应店铺锁。其他关闭路径独立使用原验证器。

OIDC 保留成熟库的 RS256/JWKS 验签及 issuer/audience/nonce/有效期校验；state 一次性并绑定浏览器，PKCE、会话 Cookie、CSRF、刷新轮换与退出终态由现有适配实现处理。Token 使用受控秘密存储；数据库保存会话摘要与引用，HA 临时秘密另使用下文的共享密文 store。合成本地回归不声明公司目标 UAC 或容器秘密后端已验证。

域账号首次绑定使用预登记的版本化 HMAC，已有身份按 `issuer + sub` 匹配。员工管理 API 从已验证的员工会话取得操作者，在写事务中校验有效超级管理员权限。登记 CLI 从操作系统读取实际操作者身份，通过受控名单映射到当前有效员工。两个入口共用账号占用检查、员工行锁和登记审计。HA 契约核对所有可用 HMAC 版本的密钥指纹。首次绑定持锁后重新核对登记版本，受控 CLI 撤销成功后，已读取旧版本的回调会被拒绝。

一个进程/配置选择一种数据库；无双写或失败自动切换。SQLite 只有 test 模式可选，但其包仍在当前编译依赖图中。启动不自动迁移；当前 schema 为 `0008_audit_dashboard`，已知升级由显式命令执行，HA 要求完整 0001–0008 账本和受检结构。数据库精度、索引、锁及错误映射见 [DATABASE](DATABASE.md)。各引擎验收绑定具体源码和环境，不以 GORM 抽象或历史 SQLite 结果证明真实并发兼容。

文件本地适配器使用显式 storage_root，相对路径按进程工作目录解析；配置样例无开发机路径。本地文件不是 NAS 适配。本地数仓只接合成数据；真实适配缺契约时拒绝。数仓 ACCEPTED/UNKNOWN 与业务成功分离，未知结果按原引用回读，不盲重写。

资源与业务状态分离，租约/fence/账号锁由 Core 协调；未知执行需可信 RecoveryVerifier 回读，再经独立 ClosureVerifier 证明停止/清理才能复用。Core 不判断业务 SUCCEEDED。真实服务/设备身份及租约策略待各自确认；B2 仍拒绝。

工作站按当前品牌应用权限查询任务入口，历史工作区配置不能重新开放入口。执行计划读取 Core 已存在的调度及执行记录，沿用当前权限，不启动派发器或创建业务任务。

## 授权与未验证边界

中心登记 DEVELOPMENT / GRANTED；当前任务为代码/文档对齐与 BEE 构建准备，发布仍未授权。已保存的 Go 1.26.2 验证绑定 `b45106a20163f8e89567aa3938d1205f1555e806`，Windows/Linux 各 284 项顶层通过、3 项跳过，真实数据库测试未在该轮执行。该结果不替代后续 SHA、公司镜像或目标 SIT 验收。`RELEASE_CANDIDATE=NOT_CREATED`、`PRODUCTION_DEPLOYED=NOT_RUN`、`LIVE=NOT_RUN`。后续实际检查见 [CHANGELOG](CHANGELOG.md) 和 [DEVELOPMENT](DEVELOPMENT.md)；[最初本地验证报告](LOCAL_VALIDATION_V1_REPORT.md) 仅为历史证据。

正式模式禁止合成身份、内存凭据库、合成身份绑定和本地策略。真实 UAC/数据库、NAS、数仓、Agent/Worker、B2、Owner/Consumer 仍分别门禁管理；代码存在和健康接口存在都不能证明真实接入完成。

## 历史整改与当前机制的阅读规则

以下带任务编号、M1/M2 或 PR 编号的段落记录当时的修订范围和验收。历史“本轮”、NOT_RUN、三版本/双版本账本或 Draft 状态不覆盖当前源码；后续新增 schema 以 DATABASE 的当前完整版本链为准。旧 UAC preflight 的网络禁用仅约束该诊断工具，不代表正式 OIDC 登录实现没有网络路径。

## 第一批契约缺口整改（历史）

OPS_CORE_CONTRACT_GAP_REMEDIATION_V1 只调整 Auth/requireAdmin 员工读取的故障传播，将数据库运行异常交给既有统一503错误处理，拒绝路径与权限范围不变。读取管理缺口以 READ_CONTRACT_GAP_MATRIX.md 盘点；未确认的公开API不注册路由，不新增权限动作，不绕过品牌边界。没有数据库模型、迁移、依赖、OIDC或执行Envelope变更。

## 管理读取 API：V1.1 业务只读与运营消费状态

正式依据为中央 main 合并 `36c12d5067af2f6288642bb99a25ab9dc4f5daf9` 的 [V1.1 / APPROVED 契约](https://github.com/srinnnn/ops-platform-docs/blob/36c12d5067af2f6288642bb99a25ab9dc4f5daf9/docs/contracts/OPS_CORE_MANAGEMENT_READ_API_V1_CONTRACT.md)第十三节，Cursor台账例外由SINGLE_OWNER_THREE_ROLES批准；本仓只读消费该记录。PR6的进程内nonce属于历史实现，不再作为当前架构描述。

A/B2调用链：managementReadAuth可信身份→员工ACTIVE→原requireAdmin当前管理权限→品牌/目标/筛选上下文→Cursor签名/5分钟TTL/绑定验证→共享DB独立消费事务→owner确认及成功提交→业务SELECT→真实configured/null/effective/revision投影。B1按批准契约返回单对象，不消费Cursor。新GET无外围业务事务，避免单连接SQLite内嵌独立消费事务死锁；逐SELECT观察提交状态，不承诺多查询/跨页快照。A使用数据库keyset与指定品牌LEFT JOIN，B2仅固定P1-P4域。

Cursor签名key由实例配置提供，HA副本使用相同受控key；消费状态仅由共享`cursor_consumptions` nonce唯一约束与owner回读决定。两副本共用台账，不以进程内存/mutex、Redis或sticky session保存跨节点消费事实。运营台账写入与业务数据只读分开：GET不创建/修改业务表，不生成业务审计或业务幂等；仅消费下一页时允许独立运营INSERT，第一页和无Cursor不写，GET不清理。授权失败或签名/TTL/绑定失败不得进入写入，owner无法确认不得查询业务结果。

确定未提交的依赖故障允许恢复后重试原Cursor；已提交后SELECT失败保留消费记录并503，客户端重新第一页；提交结果未知保持UNKNOWN/503，先核实台账和owner，不推断、不删除、不自动重放写请求。5分钟到期只拒绝使用，不在GET删记录；过期清理由已有授权cleanup-auth独立完成，不删有效记录，清理失败不改变业务授权。本轮不执行CLI清理或授予新运维权限。

委托范围无法安全表示时继续fail-closed，不改requireAdmin/authorize或原写接口、三个GET字段、冻结Envelope。该管理读取批次的 MySQL/PostgreSQL 集成记录为 NOT_RUN；后续验收须核对各自固定版本证据。两独立进程 SQLite 合成证据不等于真实数据库双节点或生产 HA 通过。

## ADR-020 双副本适配（当前）

Core采用[ADR-020](https://github.com/srinnnn/ops-platform-docs/blob/main/05_DECISIONS/ADR/ADR-020.md)和[公共DATABASE](https://github.com/srinnnn/ops-platform-docs/blob/main/03_COMMON_SERVICES/DATABASE.md)：本地/常规测试1实例，正式设计2副本同一逻辑库，单环境单引擎、无Redis。HA配置启用时预登记contract与源码/schema/配置/key/DB身份绑定；启动/每次非live请求只读比对，不匹配503/拒绝启动。

Cursor单次消费从进程内迁到共享DB独立事务；所有分页签名key由同受控引用提供。Session复用原DB摘要/撤销状态，HA的临时凭据引用通过标准库AES-GCM共享密文store处理；静态秘密默认 OSVault，也可显式选择下述 BEE provider。通用业务事务在真实引擎使用 ReadCommitted、幂等原子预留和 revision 条件 UPDATE；审计汇总另用只读 Repeatable Read 建立一致快照。提交回执未知返回 UNKNOWN，不自动重试。数据库方言差异集中OpenDB/portableMySQL/identifierKeyset/migrations，不分裂业务实现。

### BEE 静态秘密与动态认证材料

`secret_provider` 缺省保留 OSVault，不通过环境变量是否存在自动切换。显式 `bee-env` 配置只包含引用和受限变量名，启动时一次读取对应秘密并形成不可变快照；缺失、空值、角色错配或不合法密钥直接失败，不回退、不生成替代密钥。静态 provider 不接受 Put/Delete。CLI 服务、迁移/登记/清理命令与 `NewApp` 的默认工厂使用同一入口；纯配置校验与数据库指纹计算不读取秘密。

BEE provider 必须配置现有 `ha` 存储契约：`oauth-*` 和 `session-*` 由 `haSecretStore` 写入共享数据库，AES-GCM 的 AAD 绑定版本及引用；错误密文拒绝且不会回退环境变量。数据库只保存密文、摘要及引用；BEE 保管静态密钥，不用于动态写入 Token。镜像和非秘密 JSON 均不保存秘密值。

本轮明确支持单实例 SIT：`mode=production`、`ha.deployment_environment=sit`、`replicas=1`，如有日志配置其 env 必须为 sit。这保留生产模式的真实身份、数据库、禁用本地适配器、八阶段迁移及显式契约登记约束，不构成高可用。省略 deployment_environment 时仍要求 2 副本；显式 production 也要求 2 副本。正式双副本设计不变，SIT 不能靠把实际 1 个实例写成 replicas=2 通过校验。环境及副本数均进入契约摘要，变更须停旧实例并受控续登记。

环境变量在进程启动时形成快照，更新 BEE 保密字典后须重新发布容器。密钥不可用、删除或错配均不自动修复。根签名/加密密钥的自动轮换仍不支持；域账号 HMAC 与审计 Cursor 保留原版本兼容规则。操作规程见 [DEVELOPMENT](DEVELOPMENT.md#bee-秘密配置与单实例-sit)。

PR6单实例消费状态已由上述共享运营台账替代；HA 行为、当前完整迁移链、容量、文件与拓扑限制以 DATABASE 为准。共享存储声明不是 NAS 集成；两个独立测试进程加 SQLite 仅本地证据，公司负载均衡、BEE 运行和生产部署须单独验收。

## M1 应用文件日志边界

internal/logging为独立运营文件输出；cmd/core serve配置验证后、打开数据库之前建立日志，原Core Handler外层只记录受控完成/拒绝/依赖错误事件及服务端请求ID。无原始URL、query、请求/响应body、Cookie、Header或底层错误文本通道；net/http默认自由文本错误日志也经安全事件适配。HTTP结果和数据库审计、Cursor、幂等、revision、权限调用链不变。日志失败触发HTTP宽限停止（底层OS文件I/O阻塞需平台处置），已经返回的业务结果不改写为503，不诱发客户端重复业务提交。

每等级独立文件，进程内mutex串行化整行与轮替；Windows/Linux目录OS锁拒绝同目录第二写者，进程退出释放锁。每副本仍须运维批准独立物理日志目标，不能将文件锁或目录字符串当跨主机挂载证明。归档采用同文件系统非覆盖原子重命名，再创建新活动文件，不做copytruncate或自动删除；采集器的inode/句柄跟踪与新文件发现仍需真实验收。配置、时区/容量与运维门禁见[开发说明](DEVELOPMENT.md)及[确认表](LOGGING_OPERATIONS_CONFIRMATION.md)。无新增依赖版本、数据库/Session/HA重构、公共API或冻结Envelope变化。

## M1 请求关联 ID 修复

当前唯一实现采用已合并PR9的request_id.go：App.ServeHTTP调用beginRequest；品牌审计读取serverRequestID，error/respond复用请求级响应封装。PR8不保留自己的Context key/withRequestID或额外请求参数；cmd/core日志包装器只采集状态并读取Core响应Header。品牌审计、Header、错误Envelope和应用日志关联同一服务端ID，不信任客户端Header或Result.Headers覆盖。PR9机制及业务链保持原字节。

## 品牌主数据 V1

复用Brand主表与管理入口；Name存储为展示名单一事实源，official_name/aliases/verification_status作加法扩展。brand_master.go负责字段、兼容投影、搜索、名称保留及审计；BrandSearchClaim仅保留归一化词所有权，不是第二品牌表。名称唯一由DB主键/事务保护，别名搜索不生成品牌，组合仅精确白名单关系。权限沿原requireAdmin/mgBrandAccess、停用epoch及CAS不变，不扩权。仅新增单品牌GET，原列表和写入口扩展。品牌结构由 0003 引入；当前 HA 门禁在完整 0001–0008 链中继续核对该结构，不能用历史三版本门禁替代当前检查。初始化命令不改变品牌权限或 Session/Cursor 机制。部署仍需独立批准。

## PR9 请求关联与Schema校验修复

HTTP入口只增加请求级ID初始化：服务端随机ID进入私有context和ResponseWriter封装，error/respond及品牌审计复用同值，不信任客户端Header；不向App共享字段存储请求状态，避免并发串用。业务认证、权限、幂等、CAS、事务及审计回滚链不变。品牌Schema仍由原HA/migrate调用校验，新检查实际catalog的key_hash单列主键元数据；原HA三版本链/Session/Cursor/双副本机制不改。

## M2 诊断入口

cmd/uac-preflight → 有界非秘密配置解析 → 公开Check离线校验 → 状态报告；当前没有可执行的真实通信路径，`--execute`/approval_ref均不能开启网络。复核原Core同源HTTPS端点策略，未改OIDC实现、HTTP API、Session、业务状态或数据库。仅合成TLS测试，不执行真实UAC。详见[报告](UAC_CONNECTIVITY_REPORT.md)。

## PR #10 P1 历史修复与当前安全边界

历史P1修复提交 `a24bdf827acc463d39a295602af5202288df5eed` 已将当时main `c617437a9ac46999c22808a5e3e851274a6113a1` 合入PR10分支并保留MySQL离线工具；该SHA不是当前main。本轮同步基线为 `e1584230675b8deddb37cadd936214cd09033a75`。当前统一规则如下：当前公开Check与CLI仅离线，真实网络执行完全关闭；有效配置提交 `--execute` 时，不论 approval_ref 是否为空，均在任何DNS、拨号、代理或HTTPS调用之前拒绝并报告 UAC_NETWORK_EXECUTION_DISABLED；未请求execute时仅返回离线配置状态，所有网络/登录阶段NOT_RUN。loopback也没有公开豁免。原网络runner仅保留在_test.go供既有合成TLS测试，生产包无网络构造或执行路径；原OIDC登录系统不变。

以后若开放真实通信，必须另行实现可信端点准入机制并取得真实执行授权，将批准记录、精确地址、DNS解析目标与执行权限绑定；非空字符串、域名格式合法或loopback均不是批准。不绕过公司TLS/代理/CA。该离线预检工具缺可信目标清单，工具的真实 UAC 网络检查始终 NOT_RUN；它不会访问外网/内网/link-local/localhost/解析变化目标。本轮失败复现使用注入的本地失败transport，未连接真实目标；最终固定SHA回归与产物见外部报告。不合并、RC、部署或LIVE。

## 审计读取试点

审计读取的 HTTP 注册仍通过通用 Auth 入口。读取编排集中在 audit_query.go，独立处理筛选校验、稳定 Cursor 范围、既有权限与分页。数据库查询函数只接受已验证的筛选项及本请求的事务。当前试点沿用同一包和 AuditEvent 模型，保留结果集摘要语义。其他领域依据本次试点的复审结果决定是否采用。

## 文件上传恢复边界

上传读体与数据库事务分离。文件先受控暂存，最终事务串行化发布与恢复。FileRecord 是业务提交的权威记录，上传意图和同卷封存副本提供故障后的归属和恢复依据。配置的存储在 serve 启动及每分钟回收过期意图，上传遇到槽位耗尽时也会先回收再重试，避免崩溃或提交 UNKNOWN 后槽位永久占用；存在 FileRecord 时先核对正式文件与 SHA256，异常保留意图并上报完整性故障。没有 FileRecord 也没有封存副本佐证时不删除正式键、不释放槽位，只保留证据待人工核对，单次恢复扫描有固定上限。上传在读取文件体前完成元数据顺序校验和授权预检，进程级并发槽位与数据库槽位都在预检通过后申请，读体超时区分于依赖故障。维护失败以封闭脱敏字段写入 `dependency_failed` 事件。serve 启动前探测同卷 rename 与硬链接能力。HA 契约在 schema 或配置变化后必须停机 migrate 并执行 renew-ha-contract，再启动新副本；续登记先校验真实 schema（含上传意图表索引），并拒绝密钥指纹变化。共享 NFS 的员工上传须启用操作回执及上传回执，发布前验证实际挂载与跨副本读写。

## 操作回执

Core 持有员工级写入门禁、操作终态和确认记录。Portal 以当前会话查询本人回执，按对象读回和权限决定是否显示确认。受保护的管理写入先通过回执预留层，再交给原处理器完成事务和审计。恢复任务通过原门禁和执行代次隔离旧执行者。文件仍沿用上传意图与封存证据。

## 管理中台审计只读链路

Core 审计汇总在专用一致快照中执行，明细新版使用 SQL 时间范围和组合 Cursor。新 Cursor 使用独立版本化 OS 凭据和 HA 指纹，旧审计分页继续使用原配置。该能力读取 Core 审计数据，Portal 单独接入汇总和最新失败。

## 品牌主数据初始化

上海 SIT 可在一次限时 BEE 发布中完成品牌主数据初始化和源码版本续登记。启动进程复用原有的部署契约和品牌导入事务，将批准的 Core 超管工号与 BEE 发布服务的执行记录写入审计。

`CORE_BRAND_MASTER_INITIALIZATION_V1` 是独立管理命令，品牌 HTTP 接口和权限规则沿用原实现。命令嵌入固定候选 JSON 及其 Schema，复用名称保留、品牌版本和管理审计。全批写入之前先判定冲突，执行时同一事务提交品牌、名称占用、一次性幂等记录和审计。

## BEE 构建与运行分离

BEE 构建使用已有 Go 1.26 工具链生成绑定源码 SHA 的 Linux 二进制，再由 Dockerfile 打包到公司基础镜像。编译成功不等于容器服务可用：CLI 默认保持 loopback；新增 `-allow-non-loopback` 显式选择数值 IP 监听，容器 CMD 绑定 `0.0.0.0:8000`。地址校验先于日志、凭据与数据库操作，test 模式和本地适配器不能开启非回环监听。HTTP 鉴权、权限、超时和优雅关闭沿用原入口，不信任代理头创建身份。默认 OSVault 依赖目标系统凭据服务；显式 BEE provider 使用上文静态环境快照及数据库密文存储。BEE Secret 注入、Pod 网络和卷权限仍须完成目标环境验收。构建不执行业务迁移、品牌初始化或自动授权。当前流程和未完成项见 [DEVELOPMENT](DEVELOPMENT.md#bee-镜像构建)。

## SIT 配置随镜像交付

config/bee-sit.json 保存用户确认的 SIT 非秘密参数与秘密引用，构建脚本填入源码版本并校验，镜像固定携带该文件。密码和密钥由 bee-env 注入。显式 bee_public_origin_env 在加载时读取 OPS_CORE_PUBLIC_ORIGIN，验证 HTTPS origin 后确定同源回调，最终地址进入 HA 摘要。上海 SIT 使用 BEE 挂载的共享 NFS 目录。Core 在连接数据库和执行续登记前，用运行用户检查 NFS、创建临时文件、同卷重命名、硬链接及读回。现有 HTTP、CSRF 和文件权限规则沿用，P4 归档还依赖共享工作负载认证和任务绑定。

## 上海 SIT 首次发布入口

BEE 镜像默认调用 `bee-start`。没有有效的首次初始化请求时进入普通服务启动路径；显式 `serve` 始终只执行原有校验。请求绑定公司镜像的完整源码 SHA、配置中的 PostgreSQL 指纹和到期时间。首次写入由数据库事务及 advisory lock 协调，使用应用已有迁移和部署契约，无需发布人执行容器命令。操作约定见 [DEVELOPMENT](DEVELOPMENT.md#上海-sit-首次发布)。

上海 SIT 首位管理员预登记复用同一发布时限和数据库事务锁。只有已登记且与旧源码版本完全匹配的 HA 契约可以在该操作中切换到新源码版本。首位管理员初始化仅由显式限时发布请求触发。后续员工由已授权的管理员登记登录名，真实身份绑定使用 UAC 回调。

BEE 为每个 SIT Pod 创建独立日志目录。Core 核对平台入口软链接的目标之后，在该 Pod 的实际目录内打开文件并持有写锁。BEE SIT 的轮转归档写入同一目录下的 `.archive/`，活动日志的采集入口沿用平台路径。Pod 路径只用于本地文件操作，保持副本间部署配置摘要一致。已有数据库的版本更新由限时的 `bee-start` 续登记执行，HTTP 路由和员工身份绑定沿用现有契约。

## 多品牌字段字典

Core 的 P1 字典在 PostgreSQL 保存不可变的获批 JSON 快照、品牌绑定与发布历史。活动版本由数据库单行事务切换，副本读取同一版本。Core 按品牌、P1 应用和操作授权提供字段元数据。任务凭据还约束任务与报表，只读取已确认映射。既有文件模式继续服务员工会话。

`mapping_id` 标识一条有来源的映射，`field_id` 标识其目标字段。共享候选可以有多个原始表头，报表范围、单位和审核状态仍保留在每条映射上。P1 拥有指标计算、周期聚合、报表生成和任务成功判定。

## 共享业务容器与归档

Core 签发五分钟业务凭据。可信适配器验证已登记服务身份和任务与员工的绑定版本，Core 再应用现有品牌、应用和操作授权。消费前重新检查绑定与授权。P1 使用字典操作，P4 使用文件上传和本服务回执。上海 SIT 试点的初始登记与员工确认由下述显式配置启用。

P4 提交原表和结果包，各自使用独立的操作 ID。Core 在 Linux 的显式 NFS 目录使用已有的上传意图、封存和发布机制，校验字节数与 SHA-256 后提交文件记录、回执和审计。员工继续按原授权接口下载。P4 持有两份回执并决定业务状态。生产模式继续禁止启用合成本地适配器。

Core 看板通过隔离的只读服务凭据获取 P1、P4 各自的试点快照，保留来源、采样时间和覆盖状态。当前超管可经 Portal 读取。今日统计以 Asia/Shanghai 为准，快照过期时指标为空。

## BIORE_WEB_REVIEW_V1

共享工作负载先登记实际任务归属，Portal 员工会话确认同一任务，Core 使用共享库持久化授权。签发及消费均核验当前权限与绑定版本。开启真实适配器后，HA 配置摘要涵盖工作负载校验器指纹；旧副本的 HA 校验和旧任务令牌在轮换后失效。自动化执行仍受其独立的资源登记、租约和服务身份约束。

员工在 Portal 确认后，可经同一会话派发自己已绑定的碧柔执行。活跃租约通过 Core 原有执行、资源、代次及账户锁校验，再复核任务绑定。Core 保留调度回执，P4 保留业务状态。

## 碧柔品牌安装包

Portal 通过 Core 的同源品牌工具集接口读取碧柔安装目录。发布侧写入共享 NAS 的独立目录，Core 校验当前员工品牌及应用 `view` 权限，核对大小和 SHA-256，记录下载审计并流式返回文件。工具集复用既有 Core NAS 配置与审计表。

ANF、HCO 和 BAPE 使用 Core 应用工具集接口，按品牌和 P4 应用读取各自的安装清单及不可变 ZIP。共用的 P4 本机执行程序仍按该品牌和应用授权下载。

## 功能层任务工作区

[RAPIDO 中台候选](API_CONTRACT.md#rapido-platform)在已登记的 P4 工作区内按员工和模块分别授权。Core 保管常规促销确认版本、读取任务和审计，Functions 解析标准并计算差异。优惠券仍走设备授权与执行租约，按本人逐单授权和最新归档核实停止。

Core 通过标准 API 保存任务状态快照和摘要。按应用、板块、品牌及所有者隔离，使用数据库唯一约束保证幂等创建，用修订比较保证并发更新。碧柔 P4 保留已有工作区凭据。ANF/HCO、BAPE 和碧柔 P1 通过显式配置各自开通，每个品牌与应用组合使用独立凭据。功能层仍负责执行规则和状态推进。任务工作区存关系库，原表、报告包及工具集经 Core 文件服务和 NAS 管理。

上海 SIT 在 Bee 受控滚动启用品牌工作区。过渡副本保持原业务接口，并验证原登记与同一镜像的唯一后继登记。启用副本在就绪前完成增量事务和安装包发布。普通启动以及其他环境继续使用原 HA 校验。发布流程见 [Bee 滚动启用上海 SIT 工作区](DEVELOPMENT.md#bee-滚动启用上海-sit-工作区)。

已有碧柔工作区的上海 SIT 使用已登记的表续开首批试点。过渡副本继续提供碧柔工作区，启用副本将四个新范围的凭据摘要纳入新源码的 HA 登记，并使用既有 NAS 发布 BAPE 工具包。发布顺序见 [Bee 滚动启用 ADR-023 首批试点](DEVELOPMENT.md#bee-滚动启用-adr-023-首批试点)。

## P4 跨电脑接单

Portal 继续通过员工会话读取 P4 任务。员工明确授权当前本机工具接单时，Core 用该会话批准本机生成的一次性挑战。执行端证明持有随机值后获得只适用于一笔排队任务的短期资源身份。领取仍使用 Core 任务绑定、资源心跳、租约和围栏。现有收尾证据校验决定原执行何时允许继续，未知结果由协调流程处理。

Core 在 OIDC 登录和回调结束时向既有文件日志写入受控的阶段、原因及关联标识。成功会话与员工登录审计在同一数据库事务中提交。排查入口见[登录诊断](LOGGING_POLICY_V1.md#登录诊断)。

碧柔 P1 日报由 Core 保管任务所用的商品映射调整、业务处理和历史公式修复规则。Functions 以配置的碧柔日报服务身份读取规则并执行报表运算。建任务时有活动版本就在同一事务内固定版本与摘要。较早的任务在第一次有可用规则时固定。员工界面与员工设备均无需接触规则正文。


## 通用任务通知后台

可选 task_notifications 配置提供企业自建飞书应用 app_id 和 secret_ref。Core 启动前验证迁移与配置，通过现有 SecretStore 读取应用密钥。主进程按生命周期启动 RunTaskNotificationWorker，每秒扫描持久提醒，关闭 Portal 不影响扫描。后台遇到临时依赖错误时记录失败并间隔五秒重新扫描，服务停止时退出循环。已认领或 UNKNOWN 记录不会因恢复扫描而重发。

通知属于平台公共能力，基础版编译也支持。UAC 登录成功后，Core 用获准的人事工号核对当前飞书应用可见的在职员工。任务通知核对任务归属、当前权限及绑定快照，不启动历史 Functions 或代替业务执行。没有配置时维持原启动行为。发送组件通过固定官方 HTTPS 地址调用，密钥不进入 Portal。多副本用数据库原子认领、唯一执行约束和持久结果避免重复投递。

立即提醒与定时提醒复用同一队列和发送器，前端省略 remind_at 代表立即，服务端决定实际排队时间。0023 独立保存请求摘要以保护跨操作的原始语义，0022 历史通知保持原值。操作回执仅在当前对象及权限校验通过后提供 execution_id，供 Portal 回读确认，不新增权限或业务派发入口。

## 员工执行名称

员工显示名属于平台展示元数据，独立 0024 表及版本避免影响在途执行协调。PUT 只在当前员工本人、品牌、模块、应用 view/execute 权限核实后写入，同事务保留审计及原操作回执。列表、详情及通知仅消费名称，不改变业务执行和 Functions 门禁。冻结 Envelope 继续只携带原任务标识。

## 基础设备身份候选

UAC本人会话批准挑战 → 原生设备用仅本地保存的证明兑换 → 独立用途设备身份 → 本人资源GET及心跳。设备身份不成为员工或业务服务身份，不经过P4复查会话或任务授权；只复用通用资源模型和心跳处理，原业务领取门禁保持。身份有效期受原登录会话、ACTIVE/BOUND和资源世代共同约束，退出或停用后逐次拒绝。独立0025表记录批准与摘要，默认不启用；本机验证不代替上海SIT发布授权。
