---
document_id: OPS-CORE-DOCS-DATABASE-MD
title: "Core Go双数据库与迁移"
version: V0.3-GO
status: REVIEW
created_at: 2026-11-09
updated_at: 2026-11-20
maintainer: "项目负责人实名待核实"
applications: ops-core
related_adrs: "ADR-019、ADR-020 APPROVED；其他 ADR 及真实环境门禁见文档中心"
---

# 数据库边界

## 飞书员工关联增量迁移 0027

启用通知后按 0022、0023、0027 顺序迁移。trusted_employee_numbers 由获准人事源按 employee_id 提供原样 employee_number、verified_at、active。禁止从登录名、姓名、摘要回填。重复工号拒绝匹配。feishu_identity_states 按应用和员工摘要标识当前状态，保存工号摘要、绑定编号和版本，可空的应用内身份摘要唯一，防止并发重复认领。保留原通知和绑定表。旧版迁移校验不识别新账本，回退须使用认识 0027 的兼容版本，不能删除审计或绑定。

员工派发搜索复用 `executions` 的现有可展示编号及 `brands.name`。品牌名只查询已获授权的匹配范围。本次沿用原有表和索引，无新增迁移。

员工管理 API 使用现有的 `uac_domain_accounts` 保存版本化 HMAC。新增员工与账号登记在同一事务提交，关联键为 Core 生成的 `employees.id`。查询首次登录状态时，先检查 `identity_mappings`，再检查预登记，兼容历史上直接建立身份映射的员工。此变更沿用当前迁移版本。

上海 SIT 仅更新源码时，限时续登记在事务内核对已有部署契约，再更新 `ha_contracts` 的源码版本和配置摘要，记录一次 `deployment.source.renew` 审计。多个副本同时更新时共用 PostgreSQL 事务锁。此操作沿用原有表结构，保留员工、域账号、身份绑定和首管门禁记录。

### 上海 SIT 首次初始化

首次发布使用现有的 0001–0008 迁移与 `ha_contracts`。数据库须是本应用专用库，目标 schema 为 `public`。两个首发副本共享 PostgreSQL 事务锁 730020，与独立迁移命令互斥。新建表、迁移记录和首次契约登记在一个事务内提交。已初始化的库只校验迁移、结构和既有契约；不完整或不匹配时报错并保留现场。账号绑定、业务种子数据及后续版本升级独立办理。

Core 仅读写自己的逻辑库 `ops_core_db`；跨应用使用 STANDARD_API_ONLY。每个部署实例通过 `database_driver=mysql` 或 `database_driver=postgres` 选择一种引擎，共用业务模型；本期不做双写、复制、跨引擎数据搬迁或 P1-P4 跨库 SQL。SQLite 仅允许 `mode=test`，不是正式数据库兼容性证据。

[ADR-019](https://github.com/srinnnn/ops-platform-docs/blob/main/05_DECISIONS/ADR/ADR-019.md) 批准语言分层；[ADR-020](https://github.com/srinnnn/ops-platform-docs/blob/main/05_DECISIONS/ADR/ADR-020.md) 批准 Core 每环境单引擎、正式设计两个 Core 副本与共享状态。批准设计不等于目标数据库已申请、迁移已执行或发布已授权。迁移、并发和恢复结果必须绑定实际源码及测试实例。

## 配置与凭据边界

`config/mysql.example.json` 与 `config/postgres.example.json` 使用相同字段和顺序，仅驱动和 DSN 不同。两者是无凭据的本地示例，不是公司环境配置，也不代表已经申请数据库或注册 UAC 应用。

- DSN 不含密码；`database_secret_ref` 是秘密引用名，不是密码值。默认 `OSVault` 通过系统凭据库的 `ops-core` 服务读取；BEE 可显式采用 `bee-env`，由平台“秘钥类型”环境变量注入。不得把真实密码写入 DSN、JSON、命令行、普通变量、仓库或日志。BEE 映射配置及限制见 [DEVELOPMENT](DEVELOPMENT.md#bee-秘密配置与单实例-sit)。
- MySQL DSN 使用 Go MySQL 驱动格式；PostgreSQL 使用 `postgres://` 或 `postgresql://` URI。不得直接交换两者 DSN。PostgreSQL 当前允许的 URI 查询参数是 `sslmode`、`connect_timeout`、`application_name`；userinfo 密码及查询参数中的其他凭据来源不被允许。
- 示例 MySQL 的 `tls=true` 与 PostgreSQL 的 `sslmode=require` 是不同驱动的 TLS 参数，不能据此宣称两端证书校验行为相同；真实环境须由运维确认 TLS、证书和服务器身份要求。
- `storage_root=./var/core/files` 按**启动进程的工作目录**解析，不相对于配置文件目录。启动者应固定工作目录，或在自己的非秘密配置中填写获准的项目专属绝对路径。此目录只是隔离本地文件适配目录，不是 NAS 挂载证明；不应提交其中的业务文件。
- 数据库用户名、库名与凭据引用都是显式占位值；loopback 主机和端口只说明配置格式，不代表已申请、连接或批准任何实例。
- UAC 的 issuer、public_origin、回调、退出回调留空，client ID 与凭据引用是占位符。取得正式 Discovery/Issuer、应用注册和精确回调信息后才能填充接入；字段填齐也不表示 UAC 已联调。缺配置时相关认证流程拒绝继续。
- 示例中的会话、容量、租约和心跳参数仅表达本地参数结构，不替代生产运行策略审批。`enable_local_adapters=true` 不能用于生产配置。

## 模型、数据类型与归属

`modelList()` 保留 22 类基础业务/公共模型；后续迁移另增加 HA、名称保留、上传意图、Bootstrap、操作回执及 UAC 预登记模型，不能把 22 当作当前表总数。`SchemaMigration` 按已应用的每个迁移版本保存一行，当前完整账本共 8 行。`FileUploadIntent` 保存上传槽位、存储键、到期时间及协调阶段，`FileRecord` 仍是已提交文件元数据的事实来源。基础字段见 `internal/core/models.go`、`automation_models.go`、`warehouse_models.go`，新增模型由 `migrations.go` 及各专项迁移列举。

| 范围 | 保存内容 | 关键边界 |
|---|---|---|
| 员工、身份、品牌、应用、角色、成员关系和授权 | 主体关联、状态、授权来源与版本 | 品牌停用/恢复不自动恢复旧授权；不建设员工密码体系 |
| 幂等、审计 | 请求摘要、持有者引用、结果与事件元数据 | 只确认对应持久化事实，不把接收或进程在线当业务成功 |
| 文件和下载授权 | 不透明存储引用、归属、哈希、版本和时效 | 文件本体不写数据库；物理路径不作为唯一授权边界 |
| 数据集、数据集授权和数仓批次 | 结构、访问许可、原操作 ID、状态和回读引用 | 不接受任意 SQL；数仓与 Core 数据库不是同一个业务事务 |
| 资源、执行、账号锁和事件 | 资源身份引用、执行元数据、租约/fence、证据与协调记录 | 不保存业务 payload 长期副本；不管理业务任务最终成功 |

ID 使用非空、限长的 ASCII 不透明标识，不能由名称推导归属。初始 MySQL 表指定 `utf8mb4_bin`；PostgreSQL 使用常规字符串列。两端的大小写、排序和索引行为需要真实引擎验证，不能只由 ORM 声明推断一致。

应用时钟使用 UTC，并把 `now()` 截到微秒。OpenDB 对 MySQL 显式开启时间解析、UTC 和 `datetime(6)`，0002 对历史时间/text 列执行显式类型升级；PostgreSQL 连接设置 UTC，JSON 仍经文本序列化。真实库的类型、时区及微秒读回须按对应验收证据判断，不能仅由 ORM 声明推断两端已验收。

API 的 JSON 数字使用 `json.Number` 解码。数仓 Decimal 使用十进制字符串，比较采用精确有理数方式，返回保留原字符串；不会自动转为 float 或补零。数据集字段只有声明 nullable 才接受 JSON null，缺字段与 null 按数据契约分别处理。Core 的 JSON 字段经 GORM serializer 写入文本列，不依赖 MySQL JSON 或 PostgreSQL JSONB 专有查询。可选引用的空字符串与 SQL NULL 并非自动等价；API 输出 null 由对应接口转换逻辑决定，不能对整个数据库泛化。

数据库中只保存认证材料的摘要或受控引用，不存明文 Token、密码、Cookie 或浏览器 Profile；HA内部密文store边界见当前ADR020增量。

## 索引、并发与错误

| 不变量 | 当前模型/实现措施 |
|---|---|
| 外部身份不重复绑定 | `IdentityMapping.subject_key` 唯一索引 |
| 同键请求不并行执行两次 | `IdempotencyRecord.key_hash` 主键、请求摘要、持有者 nonce 和事务内结果登记 |
| 审计/运行时事件去重 | 来源与 event ID 的复合唯一索引，并核对内容摘要 |
| 同一文件版本不可覆盖 | 存储引用唯一、lineage/version 复合唯一索引 |
| 数仓批次不换键重复写入 | dataset/brand/batch 复合唯一索引、外部边界前独立提交 ACCEPTED、原操作 ID 回读 |
| 同账号冲突执行互斥 | `AccountLock.account_ref` 主键、持有执行引用、单调 int64 fence |
| 资源领取和状态更新 | 数据库事务、资源/执行/账号行锁、revision 和租约核对 |

这些是代码中的保护措施，不是已实测结论。领取路径使用 `FOR UPDATE` 与适用的 `SKIP LOCKED`；两种引擎对锁等待、隔离级别、唯一冲突和死锁的真实行为需分别验证。租约过期、资源撤销、心跳失联或取消请求都不证明远端副作用未发生，不自动释放账号锁；结果协调、停止/清理证据分别处理。

已明确构造的 `APIError` 保留其 HTTP/错误码/outcome；数据库驱动异常不会原文返回客户端。当前通用异常处理映射为脱敏 `DEPENDENCY_UNAVAILABLE`/503，不能声称所有唯一冲突、死锁或事务错误已统一映射为 409。只有接口中显式处理的冲突才返回相应 409。没有受测的幂等或回读证据时，不应自动重试可能产生副作用的请求。

## 迁移与恢复

当前 `CurrentSchemaVersion = "0008_audit_dashboard"`，来自 `internal/core/migrations.go`；`checkHASchema` 要求以下八个版本均存在，并校验对应受检结构。下文各迁移章节说明其引入时的增量，不表示今天的 HA 只接受两条或三条旧账本。

| 顺序 | 版本 | 主要增量 |
|---|---|---|
| 1 | `0001_core_go` | 基础业务与认证模型 |
| 2 | `0002_core_ha` | Cursor 消费、HA 契约及共享密文 |
| 3 | `0003_brand_master` | 品牌资料与名称/别名保留 |
| 4 | `0004_file_upload_intents` | 上传槽位与恢复意图 |
| 5 | `0005_bootstrap_gate` | 首位管理员初始化门禁 |
| 6 | `0006_operation_receipts` | 员工门禁、回执、永久键与归档 |
| 7 | `0007_uac_domain_accounts` | 域账号预登记及版本化 HMAC |
| 8 | `0008_audit_dashboard` | 审计时间/结果稳定分页索引 |

服务启动时不建表。只有专属 Core 库在显式 `--command migrate` 时执行迁移；品牌主数据初始化没有新增 schema 版本。

1. 空的专属数据库可从 0001 初始化，已登记的数据库沿已知版本链升级。
2. 未登记的非空库、未知迁移版本或未知表会被拒绝。已发现部分迁移时保留现场，不自动删表或重试 DDL。
3. 迁移完成后写入账本。HA 启动与续登记要求当前版本链及受检实际结构完整。
4. MySQL DDL 可能隐式提交。中途失败时应核对实际表、索引和账本，再按独立批准的恢复方案处理。

当前没有自动删表回退或跨引擎历史数据转换。真实环境的备份、恢复与迁移须另行审批。

## 验证记录的适用范围

2026-11-16 的 Go 1.26.2 记录绑定源码 `b45106a20163f8e89567aa3938d1205f1555e806`：Windows/Linux 各 284 项顶层测试通过、3 项跳过，真实数据库测试未在该轮运行。后续检查由 [CHANGELOG](CHANGELOG.md) 和 [DEVELOPMENT](DEVELOPMENT.md) 绑定新源码；原有数据库验收属于原版本和隔离环境，不能由本轮未重跑推断历史从未验证，也不能替代公司目标 SIT。

以下带历史任务编号的禁测、NOT_RUN 和旧版本链保留其原日期范围，不作为当前执行授权。当前 schema 规则以上表及源码为准。

## 历史静态整改状态与后续验证

任务 `OPS_CORE_GO_BACKEND_REFINEMENT_V1` 仅作静态代码/文档检查和非秘密配置整理。用户明确禁止本轮执行测试、构建、下载、服务启动、数据库连接、迁移、OIDC 调用或 API smoke；未运行 Skill validator，也未执行 Go 工具链验证。

`TEST_EXECUTION=NOT_RUN`；`BUILD_EXECUTION=NOT_RUN`；`DATABASE_CONNECTION=NOT_RUN`；`MIGRATION_EXECUTION=NOT_RUN`；`UAC_INTEGRATION=NOT_RUN`；`PRODUCTION_DEPLOYED=NOT_RUN`；`LIVE=NOT_RUN`。旧版本的构建或测试结果只属于其固定历史源码，不作为本轮修改后的验证结论。

将来获得单独授权后，MySQL 与 PostgreSQL 必须分别验证初始迁移、并发幂等、锁/fence、事务回滚、时间精度、Unicode/大小写、Decimal/NULL 和恢复流程。现有真实数据库测试入口要求显式 `OPS_CORE_TEST_MYSQL_CONFIG`/`OPS_CORE_TEST_POSTGRESQL_CONFIG` 路径、loopback 和 `ops_core_test_` 专属库；示例业务配置不能因此被当作已经获准的测试目标。未提供实例或未获运行授权时均记录 NOT_TESTED/NOT_RUN。

## OPS_CORE_LOCAL_VALIDATION_V1 历史边界

当前新授权允许隔离SQLite test初始化、测试和本机运行；每次Go测试进程显式清空上述两个真实数据库配置入口，MySQL/PostgreSQL子测试因此跳过。没有连接真实引擎、执行其迁移、读取系统数据库凭据或准备数据库实例。SQLite的持久化、回滚、幂等、合成账号锁和顺序争用结果只证明本地测试路径，不能替代两种真实引擎的精度/隔离/并发证据。模型、迁移逻辑和数据库语义本轮未改。

## OPS_CORE_CONTRACT_GAP_REMEDIATION_V1 错误分类

Auth/requireAdmin 的员工查询仅将 ErrRecordNotFound 按既有401/403语义处理；连接、查询等非not-found异常传播为脱敏503 DEPENDENCY_UNAVAILABLE。Auth初始检查在handler前失败，requireAdmin检查在受保护业务变更前失败，保持NOT_APPLIED及retryable=false。此修复不声称所有数据库查询点已统一分类，也未改变唯一冲突、事务提交UNKNOWN、模型、索引或迁移语义。测试为隔离SQLite、GORM查询故障注入和关闭测试连接；MySQL/PostgreSQL真实集成仍NOT_RUN。

直接调用方mgManage/mgGrant仅在明确PERMISSION_DENIED/403时走原委托逻辑，其他requireAdmin异常保留，不将依赖故障当作非超管身份。

## ADR-020 / OPS_CORE_DATABASE_PORTABILITY_HA_V1 当前增量

权威决策：[ADR-020](https://github.com/srinnnn/ops-platform-docs/blob/b3455468bf777c26d9637525e77f61893f2cf9e6/05_DECISIONS/ADR/ADR-020.md)、[公共DATABASE](https://github.com/srinnnn/ops-platform-docs/blob/b3455468bf777c26d9637525e77f61893f2cf9e6/03_COMMON_SERVICES/DATABASE.md)。只适配Core，不承诺P1-P4双引擎。上述历史任务的禁测/no-op/单实例状态按各自日期解释，当前规则如下。

- 继续使用database_driver=mysql/postgres，一环境一个引擎，不新增CORE_DB_DRIVER别名，不双写、不故障切库。SQLite仅test。OpenDB集中设置UTC、MySQL datetime(6)与text→LONGTEXT适配；PG仍TEXT序列化，不改Decimal字符串/NULL业务语义。MySQL旧time/text列由0002显式升级；SQL生成检查不能替代真实类型回读。
- coreTransaction在MySQL/PG显式ReadCommitted，SQLite沿测试驱动事务配置；不自动重试写入。幂等直接原子预留再锁行确认owner/摘要/结果，避免先锁缺行的gap语义。revision在保留行锁基础上用PK+旧revision条件UPDATE，RowsAffected必须1，不用Save upsert复活删除行。AccountLock/无revision协调仍按原事务，不谎称所有模型有版本。
- A管理应用keyset的谓词/排序由适配层集中使用MySQL utf8mb4_bin、PG C、SQLite BINARY；标识仍ASCII。没有新增全量扫描；旧mgPage内存分页规模限制未重写，仅改为实例配置签名key。
- 业务事务回调已成功而commit返回错误时outcome=UNKNOWN、503，不自动重放；begin/handler拒绝保持原语义。测试注入提交已成功但回执丢失，验证只执行一次与UNKNOWN，不能把回执丢失说成未写入。

### 0002 引入时的版本链与当前检查

0001_core_go保留，0002_core_ha追加CursorConsumption(nonce PK、owner、expires_at索引)、HAContract(singleton core)、HASecret(ref PK、AEAD密文)。服务启动不迁移。空专属库先0001再0002；已登记0001升级0002。未知版本/非空未知库/未知表/部分新表无ledger拒绝并保留现场；当前版本需必需表存在。MySQL GET_LOCK与PG advisory lock在同一专用连接协调迁移，拿不到立即拒绝；未在真实引擎验证。MySQL DDL隐式提交，事务不等于全DDL回滚，部分失败须人工核对/恢复，不能盲重跑；不提供破坏性down/drop。生产迁移不在本轮授权。

0002 引入时只核对 0001+0002；当前启动和非 live 请求的 HA 门禁已扩展为完整 0001–0008，并与预登记 HAContract 的 schema/source/config/key/数据库指纹一致。未知版本同样拒绝。该检查不是全部字段/索引的密码学 schema 证明，真实 DDL 评审和备份恢复仍独立验收。

### 共享状态与密钥

HAContract必须显式预登记，启动不TOFU、不自动建表/覆盖登记。ha配置包含cluster/config/source版本、数据库非秘密指纹、独立签名/加密key引用及共享存储ID。省略 deployment_environment 或显式 production 要求 replicas=2；明确 sit 允许 replicas=1，继续使用生产模式及相同持久化/登记门禁，不表示高可用。源码版本须与二进制绑定一致；生产拒绝unversioned/缺HA/local adapter。两个32字节独立根密钥通过所选静态provider读取，标准Base64保存于OS凭据库或BEE秘密变量；JSON/CLI/仓库不含秘密值。key指纹进入contract，密钥本体不进contract。

原LoginSession/CSRF/revoked/expired及OAuthAttempt仍共享DB，不建第二套Session。HA时oauth-/session-秘密引用使用数据库AES-GCM envelope，随机nonce、AAD绑定版本和ref，密文text由MySQL LONGTEXT承载；静态UAC client secret使用所选静态provider。不存明文Token，不存在/损坏密文不回退本机秘密或BEE变量，不自动重加密/轮换；正式密钥轮换/恢复流程仍需另审。BEE单实例SIT复用这些表，无新增DDL，当前仍为0008及完整0001–0008账本。SIT PostgreSQL 已分配，连接、迁移和契约登记尚未验证，隔离 SQLite 读回不能作为公司 UAC/数据库验收。

### cursor_consumptions：V1.1限定运营台账

正式写入例外来自中央 main `36c12d5067af2f6288642bb99a25ab9dc4f5daf9` 已合并的 [V1.1 / APPROVED 管理读取契约](https://github.com/srinnnn/ops-platform-docs/blob/36c12d5067af2f6288642bb99a25ab9dc4f5daf9/docs/contracts/OPS_CORE_MANAGEMENT_READ_API_V1_CONTRACT.md)第十三节（blob `0fcca2ccb08626c64c82650f4c383549d3deb843`），不是由ADR-020架构方向自动推导API写入授权。

`CursorConsumption`的nonce是32个十六进制字符的随机标识主键，owner为本次原子消费请求的随机归属，expires_at保存签名Cursor的到期时间并有索引。唯一用途是跨Core副本防重放，不是业务审计或业务幂等。GET不修改业务数据；只有A/B2已签发下一页Cursor消费可写入该表，B1/第一页/无Cursor不写。

```text
BUSINESS_READ_ONLY=true
OPERATIONAL_CURSOR_LEDGER_WRITE=ALLOWED
BUSINESS_DATA_WRITE=FORBIDDEN
BUSINESS_AUDIT_WRITE=FORBIDDEN
BUSINESS_IDEMPOTENCY_WRITE=FORBIDDEN
AUTO_CLEANUP=FORBIDDEN
```

签名不能独自防重放。请求身份、员工ACTIVE、当前管理权限、签名、TTL和上下文绑定通过后，才进入共享数据库独立事务：以nonce主键/唯一约束原子INSERT，再回读真实owner并确认与本次请求一致。不是先SELECT再INSERT；不能仅凭RowsAffected判断成功，MySQL clientFoundRows重复no-op仍须owner核验。owner通过且事务成功提交后才继续业务SELECT。两副本共用台账，不依赖进程内消费集合/mutex、Redis或Nginx粘性会话。

| 故障阶段 | 持久状态与恢复边界 |
|---|---|
| 依赖故障、消费事务确定未提交 | 不继续业务SELECT，脱敏503/NOT_APPLIED；数据库恢复后可重提原Cursor。明确409冲突不是可重试未提交 |
| 已提交消费，随后SELECT失败 | 脱敏503，保留消费记录，不删除/回滚/复活；从第一页获取新Cursor |
| 提交结果未知 | 脱敏503/UNKNOWN；不推断已提交或未提交，先核实实际台账及owner，再按已确认分支处理，不自动重试管理写入 |

Cursor TTL为5分钟，过期签名拒绝；到期不是GET清理授权。GET不清理过期台账，也不自动修复业务状态。仅已有明确授权的`cleanup-auth`命令可按`expires_at <= now()`删除到期消费记录，必须保留`expires_at > now()`的有效记录；命令原有到期认证引用清理职责不因此扩大到业务表。清理失败安全报错，不改变品牌/成员/角色/Grant等业务授权；本轮不执行该CLI或新增运维授权。临时合成SQLite对清理方法的单元验证不代表真实运维清理。

旧v1进程内Cursor不能迁移为共享消费事实，须重新第一页；没有原10000项内存集合上限，台账生产容量/保留频率待实测审批。真实MySQL/PostgreSQL的独立事务、唯一约束、owner回读和并发提交语义需分别验证；MYSQL_INTEGRATION_TEST=NOT_RUN，POSTGRESQL_INTEGRATION_TEST=NOT_RUN。SQLite与双进程合成测试均不是真实数据库兼容证明。

文件元数据共享不等于本体共享。HA shared_storage_id只是受控配置声明，不证明物理挂载；生产禁止local adapter。数据库指纹/预登记能拒绝与批准目标不符的配置，不能证明管理员复制同一contract后的独立物理库属于同一拓扑。两个Core副本不等于数据库自身高可用。

IMPLEMENTED与UNIT_TESTED对应本轮固定源码报告；MYSQL_INTEGRATION_TESTED/POSTGRESQL_INTEGRATION_TESTED=NOT_RUN（未提供批准实例）；TWO_REPLICA_TESTED仅两个独立测试二进制进程+共享SQLite合成数据，不是MySQL/PG或生产HA认证；PRODUCTION_NOT_AUTHORIZED。

## 品牌显式迁移 0003_brand_master

Brand仅新增official_name(nullable string200)、aliases(JSON text)、verification_status(string16)。Name复用为display_name，不复制第二名称列；原ID主键、状态、revision、epoch及所有关联不改。新增brand_search_claims(key_hash SHA256主键、owner索引)用于名称/别名原子唯一保留，非品牌主表；组合key固定保留给明确关系，不给第三品牌占用。无候选导入/自动品牌授权，无真实数据清理。

显式migrate顺序0001_core_go→0002_core_ha→0003_brand_master，启动不DDL。已有0002先扫描旧品牌做归一化冲突/合法性预检，再增列/表并回填PENDING；重复旧名称拒绝且不合并。保持ID/revision/epoch与所有权限/历史数据；空official_name为null、别名无值输出[]。当前版本缺新列/表/索引拒绝；未登记的部分DDL不自动修复，未知ledger/表保持拒绝。MySQL DDL可能部分提交，保留现场核对，不自动重放或down。真实MySQL/PG迁移NOT_RUN。

HA schema硬编码两条旧ledger无法接纳新增品牌版本，用户本轮单独批准最小例外：仅严格接受完整三版本及品牌新增结构，不删除0002或绕过未知版本。旧HA契约源码/schema绑定仍需原批准流程重新登记；本任务不执行真实登记或部署。旧写节点不能维护新名称保留约束，禁止跨版本混跑；回退须停止写入并按批准备份/前滚恢复，不声称回滚二进制可恢复。

## PR9 R3：名称保留唯一性门禁

validateBrandMasterSchema不再只检查列/表/Owner索引存在，必须从实际catalog元数据证明key_hash是唯一的单列主键；缺主键、Owner代替主键、复合主键或仅复合唯一索引不满足要求。未知元数据/查询错误继续拒绝，不依模型primaryKey标签自动放行，也不自动DDL修复。原0001→0002→0003链及迁移版本不变，无新迁移/数据库适配器变更。锁定SQLite/MySQL/PG驱动元数据路径经过源码核对；真实MySQL/PostgreSQL本轮仍NOT_RUN，合成/SQLite不作为其验证证明。

## 0004_file_upload_intents

0004 在已有 0003 上增加 file_upload_intents。槽位为主键，存储键唯一，包含到期时间及协调阶段。该表独立于 file_records 和历史文件，已有文件无需改写。初始及升级迁移继续由专用 CLI 执行。

HA 环境升级必须停机切换：停止旧副本 → 执行 migrate → 执行 `--command renew-ha-contract` → 启动新副本。0004 引入时的版本要求为 ledger 恰好包含 0001 至 0004；当前版本要求完整 0001 至 0008。旧副本不能接受新增版本，不存在绕过 schema 门禁的滚动升级窗口。`renew-ha-contract` 在事务内先按 `checkHASchema` 校验 ledger、`file_upload_intents` 实际存在，并调用 `validateFileUploadSchema` 核对列、槽位主键与存储键唯一索引，通过后才锁定契约行；未迁移、半迁移、缺表或索引缺失一律拒绝，不会把登记版本改到数据库实际不具备的 0004。该命令只原地更新唯一契约行，不新建第二行，拒绝改变数据库指纹、cluster ID、签名指纹或加密指纹；既有 `HASecret` 密文仍由原密钥解密，密钥轮换需要单独的逐条重加密流程。未预登记时返回失败。

短事务预留槽位后释放数据库连接，暂存期间只读请求体及写本地文件。最终事务对槽位执行条件更新，重新授权并写入元数据、幂等结果及审计。已同步的暂存文件在事务内封存，使用同卷原子硬链接发布且不覆盖目标，然后提交数据库。失败的发布回滚元数据。发布后提交结果未知时保留意图与封存副本，待维护命令锁定过期意图后以 FileRecord 判定最终状态。

serve 在本地/测试模式启动时及每分钟执行一次有界回收：过期且暂存目录已消失的意图直接释放槽位；目录仍存在则按封存副本归属（SameFile）核对后清理。上传请求在槽位耗尽时先触发一次同样的回收再重试预留。暂存目录已消失但存在 `FileRecord` 时，先确认正式文件仍是普通文件且 SHA256 与记录一致，通过后才释放槽位；文件缺失或被篡改则保留意图并作为完整性故障上报，不静默复用槽位。暂存目录已消失而没有 `FileRecord` 时不做无证据处理：正式存储键仍存在即视为无法归属，保留意图并上报 `FILE_INTEGRITY_ERROR`，只有确认整个存储键也不存在才释放槽位。单次回收最多扫描 256 个暂存目录，未完成的留待下次运行继续；每个失败都带上存储键或目录名前缀，避免维护日志只剩通用错误。serve 在开始监听前探测存储根的同卷 rename 与硬链接能力，不支持时拒绝启动。

发布在校验事务内先于数据库提交执行，因此进程若在硬链接发布后、事务提交前退出，正式存储键上会短暂存在没有 `FileRecord` 的文件。该文件没有元数据，任何下载授权都无法引用它。恢复不以“缺少元数据”作为删除依据：正式键仍在且没有 `FileRecord` 或封存副本佐证时不删除文件、也不释放槽位，只保留意图并上报完整性问题，交运维核对后处置。

恢复只处理本次协议的暂存目录。确认提交时核对正式文件实际大小与 `FileRecord.Size` 一致，且 `FileRecord.SHA256` 非空并匹配内容。存在封存副本时，还须确认与正式路径为同一文件。仅在上述条件满足时，才删除暂存证据并释放意图；文件被篡改、缺失或记录不可读都保留意图并上报完整性故障。确认未提交且封存副本与正式路径是同一文件时才移除已发布孤儿；封存副本缺失或归属不一致时不删除已发布键，同样保留意图并上报。缺少可靠归属证据的旧文件仍只盘点，提交未知时禁止直接删除。MySQL、PostgreSQL 及真实 NAS 本轮未运行。

## 自动化事务锁顺序

ARM 多行锁事务统一按 `Resource → Execution → AccountLock` 取得锁。按执行 ID 进入的续租、报告、关闭和可信恢复，先用非锁定读取定位资源，再按顺序加锁并复核执行归属和适用的 revision、租约、fence。取消只锁执行行。领取先锁资源及候选执行，再按账号键排序锁定候选账号，仍按队列顺序选择可领取执行。批量协调先无锁选候选，按稳定 ID 顺序锁全部资源，再锁执行，并重新核对租约、心跳与资源归属；竞争期间改派的候选留到下次扫描。账号锁只有在可信关闭和当前 fence 匹配的事务中释放。SQLite 合成测试可验证状态和回滚，MySQL 与 PostgreSQL 行锁并发验证由隔离实例执行。

## 0005_bootstrap_gate

显式迁移创建 `bootstrap_gates`，以主键 `id=1` 的唯一门禁行保存初始化状态 `completed`。升级时已有员工的数据库登记为已完成，保留原员工、管理员和身份映射。旧数据库没有可靠的 Bootstrap 历史标记，已有员工视为已完成初始化，即使当前已没有超级管理员。

`bootstrap-admin` 在同一事务内原子占用未完成的门禁，再创建首位超级管理员和身份映射。任一写入失败时整笔回滚。已完成的数据库拒绝重复初始化，门禁独立于员工的当前角色，常规授予超级管理员的权限和数据模型不受影响。门禁不进入通用幂等保留周期。

升级前停止旧 Core 进程和初始化命令，再执行显式迁移。HA 环境迁移后须先续登记 HA 契约，再启动新副本。0005 引入时 HA 校验核对 0001 至 0005；当前 HA 在完整 0001 至 0008 账本中继续核对 Bootstrap 门禁的主键结构和单例数据，缺失或部分迁移时拒绝继续。真实 MySQL 和 PostgreSQL 升级及并发仍待隔离实例验证。

## 0006_operation_receipts

Core M0 增量迁移创建 `operation_employee_gates`、`operation_receipts`、`operation_replay_keys` 和 `operation_receipt_archives`。员工门禁主键保障每员工只有一个门禁行。永久防重放表分别约束操作摘要和稳定幂等摘要的唯一性，独立于在线与归档回执的保留周期。在线回执的可空上传存储键为独占绑定，本人列表索引按员工、创建时间、操作 ID 排列。保留既有幂等账本和历史迁移，当前写入接入的旧 Scope 兼容机制见下文操作回执阶段二说明，是否可在目标环境启用由该环境验收判断。

迁移由既有显式命令和专用连接锁执行。四张表及关键约束校验通过后登记 `0006_operation_receipts`。0006 引入时 HA 要求 0001 至 0006；当前 HA 在完整 0001 至 0008 账本中继续检查四张表及其主键和唯一键。MySQL 部分 DDL 可能已经提交，账本缺失但新表存在时须保留现场并拒绝继续迁移。HA 环境停止旧副本、显式迁移、续登记 HA 契约后再启动新副本。SQLite 验证范围包括升级、回滚与损坏结构拒绝，MySQL 与 PostgreSQL 的实际升级和并发验证另行执行。

## 0007_uac_domain_accounts

显式迁移在 0006 后创建 `uac_domain_accounts`，以员工 ID 为主键，以带版本的 HMAC-SHA256 摘要为唯一键。输入包含域账号、Issuer、Client ID 和密钥版本。每条登记保存独立的 `registration_id`、密钥版本及高熵密钥的指纹，用于检测版本缺失或替换。迁移校验主键、非空约束与全列唯一索引，保留已有员工与身份映射。启用 HA 的实例须完成 0007 并按原流程续登记 HA 契约。

首次绑定在事务中串行化同一员工的身份写入，使用既有 `identity_mappings` 的 subject 唯一键。绑定和审计同事务提交，注册表保留独占记录以防重复登记。登记表只保存域账号摘要和密钥版本校验信息。员工目录另用 ha_secrets 的 uac-display- 专用引用保存加密的工号和 UAC 标识。沿用域账号密钥版本，按用途派生并绑定员工、签发者和客户端。登记和登录时随事务更新，撤销预登记时清除。展示值不参与身份匹配。实际密钥由 OS 凭据库提供。登记事务通过迁移账本行协调不同版本，并检查历史版本的占用。撤销在持有同一员工行锁时核对登记版本和身份绑定，释放活跃登记与写入审计在同一事务完成。审计以原登记 ID 串联登记、撤销和绑定事件，保留原密钥版本和撤销原因码。已绑定员工仍保留独占登记。

操作回执阶段二启用时，受保护的管理写入先提交员工门禁、PENDING 回执与永久键记录，再开启原业务事务。跨事务使用门禁代次核对执行权。写入事务依次锁门禁、回执、永久键及旧幂等记录，随后才处理上传意图和业务行。历史 Grant 查询按品牌不可删除且 Epoch 只递增的应用规则，从主库所有品牌的最大 Epoch 得到跨品牌历史上界，按批重算旧摘要。超出实现预算或历史完整性无法确认时不得启用。原始幂等键和请求体不写入永久键表。

已确认终态按确认时间在线保留 90 天，随后保存最小摘要至确认后 365 天，永久键独立保留。未确认回执、未决记录和关联恢复证据不进入普通 TTL。收尾任务先取得原员工门禁再核对回执。上传只有在旧执行者被隔离且意图、暂存、正式文件和元数据均证明无遗留后才可清门禁。

## 0008_audit_dashboard

显式迁移新增 audit_events 上的 (occurred_at DESC, id DESC) 和 (status, occurred_at DESC, id DESC) 索引，保留已有审计数据。MySQL 要求 InnoDB 和现有 utf8mb4_bin 列排序规则。PostgreSQL 要求 UTF-8，新索引与 keyset 谓词使用 COLLATE "C"。后续页将 Cursor 时间显式作为索引上界，再比较同时间戳的 ID。部分索引存在而账本缺失时停止，核对已执行的 DDL。HA 启动校验完整账本与索引。

汇总在只读 REPEATABLE READ 事务中先通过员工读取建立快照，再从数据库采样 UTC as_of。两条聚合 SQL 共用该快照、时间边界和过滤条件。SQLite 仅为本地组件测试适配器。发布验收需使用代表性数据核对单日和 31 天查询计划。

## 品牌主数据初始化持久化

上海 SIT 随版本初始化品牌时，品牌、名称占用、幂等回执、审计与 HA 契约续登记在同一 PostgreSQL 事务提交。副本重启通过同一初始化回执识别已完成的导入。审核工号和实际执行服务分别由发布审计记录。

无需新增迁移。初始化依赖当前完整迁移，写入仅涉及 `brands`、`brand_search_claims`、`idempotency_records` 和 `audit_events`。独立执行通过当前迁移账本行串行化，既有品牌行锁、唯一名称保留和版本条件保护 Core 并发管理写入。既有品牌按归一化展示名匹配，保留原 ID、资料和历史授权。新品牌 ID 由固定任务命名空间和归一化名称生成。计划新 ID 在品牌成员、板块成员、应用开通、Grant、审计、文件、自动化执行、数仓操作、操作回执结果或名称保留中已有引用时，报告 BRAND_ID_CONFLICT，整批停止。停用品牌仅在当前代次无有效成员关系时允许初始化为 ACTIVE，保留 access_epoch。

## 2026-11-18 SIT 配置内置

已确认 PostgreSQL 地址 pgm-uf6bm16z36jo0h1x.pg.rds.aliyuncs.com:5432、数据库 rsc-1zu、用户 u_rsc1zu_sit。这是 Core 本环境的物理库名，不改变逻辑服务边界，不允许 P1–P4 直连。用户确认未启用 TLS，SIT 专用配置显式 sslmode=disable，密码只引用 BEE OPS_CORE_DB_PASSWORD。镜像配置不创建表或数据；八阶段迁移、契约登记/续登记和管理员初始化仍是独立受控命令。数据库实际版本、连接权限、迁移账本和备份恢复未在本任务验证，DATABASE_INTEGRATION=NOT_RUN。没有模型或迁移变更。

SIT 首管预登记复用现有的 `bootstrap_gates`、`employees`、`uac_domain_accounts`、`audit_events` 和 `ha_contracts`，沿用 0001–0008。登录名按现有域账号 HMAC 规则保存；成功登录后才产生 `identity_mappings` 记录。首管门禁、员工、域账号、审计和契约在同一个 PostgreSQL 事务内写入。

## P1 字段字典存储

显式迁移 `0009_field_dictionary` 在已应用 `0001` 至 `0008` 的 Core 数据库上新增 `field_dictionary_versions` 和 `field_dictionary_heads`。仅 PostgreSQL 正式配置启用版本库，SQLite 用于隔离测试。版本记录保存源 UTF-8 JSON 原字节、绑定和各自摘要，首次发布后可按原版本读取。单行 `p1` 活动指针在提交时锁定并核对期望版本，原子更新活动版本、发布时间和审计。回退重新指向已发布版本并保留后来版本。旧文件读模式仍兼容。

P4 文件、持久化上传意图、操作回执和审计复用 `file_records`、`file_upload_intents`、`idempotency_records` 和 `audit_events`。回执的作用域为服务身份与操作 ID，并携带任务、品牌、应用、文件角色和摘要。重复操作使用同一回执；数据库提交结果未知时保留上传意图供同根恢复。任务汇总通过业务接口实时读快照。

## BIORE_WEB_REVIEW_V1

可选迁移 `0010_service_task_bindings` 在显式 migrate 命令下创建 service_task_bindings。工作负载与任务 ID 生成稳定主键，行中保存 P4 登记的员工、完整授权范围、绑定修订、到期时间、撤销状态与可选 execution_id。首次确认、续授权、撤销及配套审计使用一个事务。自动创建服务端组件时不会运行 DDL。

基础版启用历史复查读取时，启动检查复用 `0010_service_task_bindings` 登记及表结构。员工请求只查询既有记录，适用原任务绑定的到期和撤销状态。
## 品牌工具集的审计

碧柔安装包清单和 ZIP 保存于 Core 共享 NAS。下载在既有 `audit_events` 表记录 `file.download`，详情包含组件 ID、版本及 SHA-256。工具下载沿用现有表结构。

## 0011 任务工作区

`0011_service_task_workspaces` 在任务绑定 0010 后按部署流程显式执行，可重复检查既有登记。工作区按确定性任务范围键和员工幂等请求键分别建立唯一索引，员工范围与序号组合索引用于列表分页。数据库修订用于原子比较和替换。请求指纹用于拒绝同键不同请求。

业务快照和摘要存 JSON 文本。PostgreSQL 和 SQLite 使用 TEXT，MySQL 使用 LONGTEXT。二进制文件通过现有 NAS 引用存取。迁移只新增存储表和索引。旧版 P4 数据的导入和切换须另按耐久性与一致性验收。

首批新增工作区范围复用同一张表和现有索引。范围授权与凭据摘要由部署配置和 HA 契约管理。启用试点范围时沿用已登记的 0011。

<a id="rapido-platform"></a>
### RAPIDO 中台候选

常规促销沿用 0011 工作区和现有审计表。按服务范围、店铺、P3 应用及员工隔离，目录再按模块区分。每场一份可替换草稿，确认版按场次和版本追加，保留摘要、规范化标准、确认人和时间。读取任务另按任务编号保存，完成时记录活动列表或复查报告。原始网页、商家登录凭据及 Excel 原件不写入促销工作区。

优惠券沿用原任务与文件归档。浏览器接单后固定原券集合、设备和采集摘要。保留初始采集及每次人工复核文件，核实最新修订后才可确认停止。回退须保留这些绑定和历史，不能清表或覆盖旧版。无新增表或迁移。

### 上海 SIT 工作区滚动迁移

Core 的受控 Bee 工作区切换在 PostgreSQL 事务内创建 0010 和 0011 的增量表、登记账本并更新同一 HA 契约。先用同一镜像发布过渡副本。过渡副本根据配置和受控凭据计算本次唯一后继登记，启用后继续服务原有功能。普通启动沿用确切的配置和登记校验。实际发布顺序见 [Bee 滚动启用上海 SIT 工作区](DEVELOPMENT.md#bee-滚动启用上海-sit-工作区)。

ADR-023 首批试点的续登记要求任务绑定和工作区两项迁移均已登记且结构完整。启用事务持有同一个 PostgreSQL 迁移锁，对照完整旧契约后发布 BAPE 工具包，原子更新 `ha_contracts.source_version`、`config_digest`，并记录新旧源码版本。再次启用核对已登记的后继契约和工作区结构。恢复流程见 [Bee 滚动启用 ADR-023 首批试点](DEVELOPMENT.md#bee-滚动启用-adr-023-首批试点)。

## 0012_p4_review_sessions

`p4_review_session_grants` 记录专用于单笔 P4 任务的浏览器授权。唯一挑战、授权员工、品牌、应用、任务、执行、资源、登录会话摘要、凭据摘要及两种到期时间按同一行存储。兑换和创建执行资源在同一事务内完成。凭据摘要唯一，审批阶段该字段为空。租约、执行状态和账户锁仍由既有表维护。此版本迁移需 0010 已登记，服务启动仅校验迁移。已有登记版本拒绝未知迁移记录，发布须先完成支持此迁移的 Core 滚动切换方案。

P4 试点结果归档使用现有 `idempotency_records` 增加按服务身份与文件 ID 查询的已提交角色回执。该回执与 NAS 发布和 `file_records` 写入在同一归档操作中提交。按任务临时授权的收尾证明复用同一台账，键由服务身份、执行、资源世代、租约和围栏派生，内容指纹用于拒绝冲突重放。已接受的完成事件、账户释放、资源与执行修订和审计在同一事务提交。沿用 0012，无新增数据库结构。

`audit_events` 在会话创建的同一事务记录 `identity.login.success`；员工标识写入 `actor_id`，详情保存 `employee_id`、`request_id`、`match_method`。复用现有列和索引，无需迁移。分类 `AUTHENTICATION` 独立于审计汇总的 BUSINESS / MANAGEMENT 计数。

## 碧柔日报业务规则

PostgreSQL 迁移 `0013_biore_report_rules` 依赖 `0011_service_task_workspaces`。版本表 `biore_rule_versions` 保存三份原文及摘要，`biore_rule_pointers` 保存当前活动版本和各任务固定的版本、摘要。先让全部 Core 实例使用识别 0013 的镜像，回退也使用兼容提交 `a19427c13b7b36ac4f6e3bb3373fc17300378747` 或经验证的后续版本。

显式维护命令 `migrate-biore-report-rules` 安装空表。`publish-biore-report-rules` 从 `-rules-directory` 读取三份文件，以 `-rules-version`、`-expected-active-version` 和 `-reason` 在同一事务内发布并记录审计。首次发布预期版本为空。两条命令都需要 `-config` 和 `-expected-database-fingerprint`，使用可信部署配置中的 `biore_rule_operators` 映射本机操作身份，并核对其对应的中台在职超级管理员。正式上海 SIT 选择与当前服务一致的 `pilot-active` 或 `portable-active`，还须匹配数据库已登记的运行配置。迁移与发布均返回可核对的回执。

常规启动和通用迁移保持原行为。测试可在本机专用的 `ops_core_test_*` PostgreSQL 库运行 `TestBioreReportRulesPostgres`，设置 `BIORE_RULES_TEST_CORE_EXE` 可直接执行编译出的管理命令。
## 碧柔复查定时派发

显式运行 Core 的 migrate 命令并启用任务绑定校验时，安装 0013_review_schedules。每个已确认任务至多一条计划。保存执行时间、员工、品牌、应用、原绑定版本及执行编号；员工会话凭据不入库。计划和 SCHEDULED 执行记录在同一个事务持久化。只有到点核对原绑定、当前权限和有效期成功后，执行记录才进入 QUEUED 队列。取消或权限变更使执行停止。多个服务实例对同一计划加行锁并检查原执行状态。旧环境未迁移时继续提供原有即时派发。

员工执行计划列表复用该迁移已有的 `review_schedules`，只读匹配本人、品牌、应用、执行与任务编号一致的计划时间。无已执行迁移账本或无匹配行时省略计划时间。此读取能力没有新增表、索引或迁移。

员工反馈由标准 migrate 命令安装增量版本 0014_employee_feedback。反馈表以客户端 UUID 为主键，保存内部员工标识用于个人列表隔离；员工和管理端的接口均不公开该标识。测试环境部署前运行迁移，回退应用时保留已提交反馈。
旧版本 Core 的迁移账本校验可能拒绝 0014。公司测试环境需在迁移前备份并实际验证回退包对新表和账本的兼容性；如恢复迁移前快照，需先保全新增反馈。
标准 migrate 在 0014 后安装 0015_employee_feedback_scope，新增四个可空字段保存提交时的品牌应用标识及名称。既有反馈原样保留，无品牌归属。回退包需要识别 0015 账本版本。

`0018_workflow_templates` 由显式 `migrate` 安装 `workflow_templates`。表保存模板编号、内部所有者、个人或公司范围、品牌、工作台、应用、名称、说明、修订、归档状态和创建时间。`idx_workflow_templates_brand` 以品牌、应用和归档状态索引，未知或部分安装结构拒绝自动修复。没有改动历史执行或反馈表。回退版本需识别新增账本，或先验证数据库恢复路径。


## 0022_platform_task_notifications

独立迁移 MigrateTaskNotifications 使用已有迁移锁和账本，仅在显式迁移命令配置了 task_notifications 时执行。保留历史 0019–0021，不要求安装其业务专项表。启动校验本迁移账本、字段和 execution_id、trigger、event_revision 三列真实唯一索引。

TaskNotification 保存执行、员工、授权接收绑定、飞书应用快照、接收标识快照、原任务生成的文本、提醒时间、状态、认领期限、消息编号、版本及重试时间。执行号、触发类型和事件版本联合唯一，状态和提醒时间联合索引用于扫描。REMINDER 行保存 Enabled 偏好，WAITING_FOR_USER 行在有效租约、BUSY 资源及唯一已认证事件均核对后生成。

本人关联沿用 TaskNotificationRecipientBinding。brand_id、application_id 同为空且 kind=person 的记录专门表示已受信核实的员工本人飞书映射。employee_id 与 provider_application_id 固定归属；不得由姓名、联系人数量或普通范围绑定自动推断。每员工、每飞书应用必须只有一条有效本人映射，读取、登记和实际发送均核对唯一性及当前业务授权；缺失或重复时不选、不发。受信维护流程可以复用已核实的本人标识，不能跨飞书应用复制标识。原非空品牌/应用的范围绑定保留原语义。

TaskNotificationRecipientBinding 保存由受信管理配置的员工、品牌、应用、个人或群及飞书身份映射。普通员工 API 不创建和修改绑定。修改绑定不会改变已保存投递的接收人或所属飞书应用，发送前检测快照不一致并抑制。

先持久认领再发送，成功后记录 ACCEPTED 和 message_id，同时记录发送审计。认领后进程中断或提交结果不确定时保留 CLAIMED，超期归 UNKNOWN。取消、撤权、员工停用等资格变化在最终发送前重检。外部消息不具有数据库回滚能力，UNKNOWN 需核对原投递，不能盲目重放。

AF/HCO 订阅在同一事务保留主 REMINDER，并按收件人位置生成 REMINDER:01 至 REMINDER:19、RESULT:00 至 RESULT:19。位置只存在 trigger 中，event_revision 保留真实执行事件版本。结果行先处于 AWAITING，终态经核验后沿用原投递认领及审计。发送前读取结果暂时失败时，事务回滚后按本次认领版本恢复 AWAITING，延迟一分钟再检查。已尝试发送但回执不明时保留 UNKNOWN，不重发。执行已过期且仍无法核实结论时记为 SUPPRESSED。未订阅的历史记录不会生成结果行，无需结构迁移。

## 0023_task_notification_requests

立即提醒使用独立 task_notification_requests 表，以 notification_id 为主键保存规范化请求摘要（绑定编号和省略或明确的 UTC 时间）。与新提醒在同一事务保存，用于跨操作号及幂等键识别语义冲突。立即模式不通过未来秒数模拟，也不改 0022 的表结构或已有记录值。

显式 migrate 在 MigrateTaskNotifications 后调用 MigrateTaskNotificationRequests。升级将已有 REMINDER 按原显式时间回填摘要，不改通知编号、提醒时间、状态、版本或审计；WAITING_FOR_USER 子通知无需请求摘要。0023 账本存在时仅校验结构，不重复回填；无账本的未知同名表或部分结构拒绝自动修复。新运行版本要求完整 0023，旧 0022 单独存在时拒绝启用通知。回退前须使用能识别 0023 的代码，或先验证数据库恢复方案；不能只回退二进制而假定旧版接受新账本。仅在隔离合成库执行本次验证，不修改真实数据库。

## 0024_execution_display_names

显式 migrate 调用 MigrateExecutionDisplayNames 新建 execution_display_names，execution_id 为唯一主键，其他字段为 display_name、revision、updated_at。名称为独立展示元数据，不向 executions 新增字段，不改变既有执行版本、租约、信封或历史迁移。首次名称版本为 1，同名请求不修改版本和时间，不同名称仅增加本表版本。

迁移沿用全局迁移锁和账本，首次拒绝未知同名表；重复迁移只校验字段及主键。名称表和账本缺一时拒绝自动修复。既有库升级不回填或改写旧执行，也不删历史数据；旧库未安装 0024 时原有列表详情仍可按原契约读取，新接口写入返回迁移门禁。回退需选用能识别 0024 账本的版本或已验证数据库恢复路径，不删除账本实现回退。本次仅在隔离合成数据库验证。

## 基础平台合成验收应用候选

本应用无新增数据库迁移，复用 executions、resources、account_locks、resource_events、review_schedules、execution_display_names、审计及操作回执表。可选通知沿用0022/0023，任务与偏好、请求摘要、审计在同一受保护事务提交。历史读取以持久化员工/品牌/应用/逻辑来源/账户范围校验；配置停用不删除记录。真实 SIT 原17账本升级到含0022/0023的19账本须按独立授权及现场证据执行，不由本机测试推断完成。

## 已登记工作区服务端执行候选

不新增表、列、索引或迁移账本。真实服务执行复用executions、service_task_bindings、service_task_workspaces、review_schedules、idempotency_records及现审计/文件记录；同task的workspace CAS预留与execution创建/绑定处于一个事务，排期可复用已有0013。Kind=SERVER_WORKER、ResourceID为空，原LeaseID/Fence/LeaseExpiresAt/Revision守住领取与回报；到期不自动重算。没有服务器资源注册或新的队列，也不把合成验收应用当成业务执行器。显示名和提醒继续原有独立表及分步回执恢复。

## 0025_employee_device_bindings 候选

只增加 employee_device_bindings 一张基础表，复用 resources、login_sessions、identity_mappings、审计和操作回执；不新增业务任务。字段为 id、employee_id、login_hash、challenge、device_name、resource_id、generation、credential_hash、runtime_version、approved_at、redeem_by、expires_at、redeemed_at、revoked、revision。id 为主键；challenge、resource_id、credential_hash 各有独立唯一索引；employee_id 和 expires_at 为普通索引。批准挑战全表唯一，不能由不同员工重复认领；只存凭据摘要，不存明文设备凭据。

仅显式 migrate 且 employee_device_bindings=true 时调用增量；启动只核验。重复迁移核验字段、主键、唯一索引；未知同名表或部分结构拒绝自动修复。flag=false 的新版仍识别0025并保留历史、基础服务和回执。原 Core90/88 不认识0025，不能据A23的原19账本回退证据直接回退；须使用识别0025且功能关闭的兼容版本及匹配HA登记。未修改公司数据库。
