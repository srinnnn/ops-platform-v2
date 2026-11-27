---
document_id: OPS-CORE-RELIABILITY-REMEDIATION-V1
title: "Core 第一阶段可靠性整改基线"
version: V1.0
status: REVIEW
created_at: 2026-11-11
updated_at: 2026-11-11
maintainer: "ops-core 文档维护负责人（实名待核实）"
applications: ops-core
related_adrs: "ADR-019 APPROVED；ADR-020 APPROVED；ADR-008 DRAFT（仅用于多超级管理员边界，不作为批准依据）"
---

# OPS_CORE_RELIABILITY_REMEDIATION_V1

本文件是 Core 第一阶段最后一轮可靠性整改的唯一基线与 17 项问题状态登记。它固定当前真实源码、区分已修复/部分修复/待决策/待修复事项，并定义批次、文件边界和验收条件。本文档本身不修改运行代码、不冻结新 API、不授权真实数据库连接、部署、Release Candidate 或 LIVE。

This is the authoritative reliability-remediation baseline for OPS Core Phase 1. It records the verified source state, the status of all 17 findings, implementation boundaries, batch order and acceptance gates. This document alone does not authorize production integrations, deployment, release candidates or LIVE.

## 0. 控制面 / Control Plane

| 字段 | 固定值 |
|---|---|
| TASK | OPS_CORE_RELIABILITY_REMEDIATION_V1 |
| REPOSITORY | srinnnn/ops-core |
| BASE_BRANCH | main |
| BASE_SHA | 66433110c63e7fe0f1ca6ed733c6db77b436ce2e |
| BASELINE_SOURCE | PR #27 merge commit |
| PROJECT_STAGE | DEVELOPMENT |
| DEVELOPMENT_AUTHORIZATION | GRANTED（仅沿用 Core 本地开发、测试、构建与交付准备范围） |
| RELEASE_AUTHORIZATION | NOT_GRANTED |
| AI_LEVEL | L3（事务、权限、并发、状态机、存储恢复） |
| STANDARD_OWNER | Codex（L3 默认执行者；本机 Skill 门禁必须先通过） |
| EXECUTION_OWNER | PRODUCT_OWNER_TO_CONFIRM |
| REVIEWER | ChatGPT |
| BASELINE_STATUS | REVIEW |
| CODE_IMPLEMENTATION | NOT_STARTED |
| AUTO_MERGE | NO |
| RELEASE_CANDIDATE | NOT_CREATED |
| PRODUCTION_DEPLOYED / LIVE | NOT_RUN |

### 0.1 固定基线证据

- PR #27 已合并，合并提交：66433110c63e7fe0f1ca6ed733c6db77b436ce2e。
- 本次读取的 main 回读与上述 SHA 一致。
- PR #27 原 Head：a031116ad8dfe2e29e941575c599edc3700704c3。
- 本基线从该固定 main 重新读取源文件，不沿用旧分支的行号或状态。
- 后续每个代码批次开工前必须重新读取 main、分支、PR Head、工作区状态和完整 Git Diff。若 main 已变化，先分析新增提交并同步，不覆盖或回退他人修改。

### 0.2 Skill 门禁事实

全局治理要求开发前读取实际安装的 software-delivery-control v1.6.3、固定 MANIFEST、references 23/24/25、适用 templates，并运行原包 Validator。

本会话可访问的 Library 副本中，/Skills/software-delivery-control/SKILL.md 实际标注为 1.4.3，缺少 1.6.3 修订包要求的完整 references/templates/MANIFEST；另可读取到 2026-11-06 的 1.6.3 修订报告及其记录的 MANIFEST SHA256 f70b17c209046cd9adce02cc3fccccc59bdd7eec83ff5c8aa1f9505a4bef6b59，但不能据报告证明用户开发机的实际安装包完整。

因此：
- SKILL_COMPLIANCE=NOT_VERIFIED_IN_THIS_SESSION。
- 本文件只登记现状和整改边界，不声称已通过本机 Skill 门禁。
- 任何 Codex 代码开发批次开始前，必须由开发机上的 Codex 读取本机实际 1.6.3 包，核对固定 MANIFEST、references 23/24/25 和原 Validator。版本不符、文件缺失或校验失败立即停止。
- 不得用本会话 Library 的 1.4.3 副本替代 1.6.3。

## 1. 真实现状总表 / Verified 17-Issue Status

状态定义：
- OPEN：当前 main 中问题仍存在，需整改。
- PARTIALLY_FIXED：此前修复了主要路径，但当前 main 仍有明确残余。
- FIXED：当前 main 已包含修复，禁止重复开发。
- DECISION_REQUIRED：当前行为符合现有实现/策略记录；是否改变必须先由 Product Owner 决策。

| # | 优先级 | 当前状态 | 最新 main 的真实结论 | 预计修改文件（代码 / 测试 / 文档） |
|---|---|---|---|---|
| 1 | P1 | OPEN | core.go:366 的 Auth() 先开启 coreTransaction 再调用 Handler；files.go:222-281 在事务中解析 multipart 并 io.ReadAll 文件内容；非 SQLite 连接池在 app.go:231 上限为 10。已认证慢速上传可在读取期间长期占用连接。未认证请求会先经过 Identity.Authenticate()，不会直接进入上传 Handler 读取 10MB；原问题该部分描述不准确。 | internal/core/core.go、internal/core/files.go、internal/core/files_test.go；必要时新增专用上传入口/中间件；docs/API_CONTRACT.md、docs/DEVELOPMENT.md、docs/CHANGELOG.md |
| 2 | P1 | OPEN | automation.go:821 允许 CANCEL_REQUESTED -> CLEANUP_PENDING，但 armTransitions 没有 CLEANUP_PENDING 出边；armReport() 对缺失出边返回 INVALID_STATE_TRANSITION；armTerminal() 不包含该状态，armClose() 只有执行状态为 terminal 且清理证据验证成功时才释放 AccountLock。这是正常状态推进死路。租约到期/可信恢复仍可能转入 OUTCOME_UNKNOWN，故不是“绝对无法恢复”，但会依赖额外恢复流程。必须区分 Execution.State 与 ClosureState 两个不同字段。 | internal/core/automation.go、internal/core/automation_test.go、internal/core/automation_dependency_test.go；docs/API_CONTRACT.md、docs/CHANGELOG.md |
| 3 | P2 | DECISION_REQUIRED | internal/logging/logging.go:263-323 的 Logger.failed 是粘性熔断；cmd/core/logging.go:23-33 通过 sync.Once 调用 failed()；cmd/core/main.go:133-217 将其连接到服务 stop 并最终以 APPLICATION_LOGGING_FAILED 退出。现有 LOGGING_POLICY_V1.md 为 REVIEW、LOGGING_OPERATIONS_CONFIRMATION.md 为 DRAFT，均记录了日志故障后停止后续写入并有界停止服务的策略，但并非已批准的正式决策。先由 Product Owner 决定保留 fail-stop，还是区分关键/普通事件；未决前不得擅自改变日志策略。 | 决策后才可能修改：internal/logging/logging.go、cmd/core/logging.go、cmd/core/main.go、internal/logging/logging_test.go、cmd/core/logging_test.go；同步 docs/LOGGING_POLICY_V1.md、docs/LOGGING_OPERATIONS_CONFIRMATION.md、docs/CHANGELOG.md |
| 4 | P2 | PARTIALLY_FIXED | core.go:202 的 authorize() 已使用 authorizationLookup() 区分 ErrRecordNotFound 与其他数据库故障；management.go:153 的 mgBrandAccess() 对 Brand/Employee/BrandMembership 查询也会传播非 not-found 故障。残余：management.go:199-215 的 mgRolePermissions() 将 Application 查询的所有错误映射为 VALIDATION_ERROR/422，数据库故障仍被伪装为业务输入错误。 | internal/core/management.go、internal/core/management_test.go 或 internal/core/auth_dependency_test.go；docs/API_CONTRACT.md、docs/CHANGELOG.md |
| 5 | P2 | PARTIALLY_FIXED | “全链路没有 Context”不符合当前 main：core.go:366 的 Auth() 使用 a.DB.WithContext(r.Context())；数仓写入、OIDC 和管理读取路径也有 Context 传递。coreTransaction() 通过传入的 GORM DB 继承 Context，不必仅为签名形式重写。残余：未发现 MySQL innodb_lock_wait_timeout 或 PostgreSQL SET LOCAL lock_timeout 的受控事务级设置及统一超时映射。 | internal/core/app.go、internal/core/database_portability.go、必要时 internal/core/core.go；internal/core/request_db_context_test.go、internal/core/database_portability_test.go；docs/DATABASE.md、docs/API_CONTRACT.md |
| 6 | P2 | OPEN | ha.go:215-254 的 setupHA() 将完整 check() 赋给 a.haCheck；app.go:326-328 在 HA 已配置时对除 /health/live 外的每个请求调用它。checkHASchema() 会读取 migration ledger、检查表及 Brand Master schema 元数据。HA 模式下热路径重复执行完整探测。 | internal/core/ha.go、internal/core/app.go、internal/core/ha_test.go、internal/core/ha_process_test.go；docs/DATABASE.md、docs/DEVELOPMENT.md |
| 7 | P2 | OPEN | management.go:99-153 的 mgPage() 对完整 rows JSON 序列化并计算摘要后才内存切片；GET /employees、品牌、applications、roles、grants 等列表在进入 mgPage() 前已执行完整 Find()。audit_query.go:30-58 的 readAuditEventRows() 对审计事件完整 Find()。但 management_read.go 已有 keyset/一次性 Cursor 路径，必须复用其已批准的 CursorConsumption 语义，不能重造第二套。 | internal/core/management.go、internal/core/audit_query.go；必要时 internal/core/management_read.go；internal/core/management_test.go、internal/core/audit_query_test.go、internal/core/management_read_pager_test.go；docs/API_CONTRACT.md 及已批准的管理读取契约消费者对照 |
| 8 | P2 | FIXED | PR #26 已修复。当前 warehouse.go 对 WarehouseOperation 与 IdempotencyRecord 创建仅将明确 gorm.ErrDuplicatedKey 映射为 IDEMPOTENCY_CONFLICT/409，其他数据库错误向上返回；批次受理事务失败不会调用外部适配器写入，UNKNOWN 回读语义保留。 | 无本轮修改。仅保留 internal/core/warehouse.go、internal/core/warehouse_test.go 作为已修复证据；不得重复开发或改变 PR #26 语义。 |
| 9 | P2 | OPEN | automation.go:473-510 的资源撤销先锁 Resource 再锁相关 Execution；armLeased() 在 automation.go:765-775 先锁 Execution 再经 armResource() 锁 Resource；reconcileAutomation() 也存在 Execution 后锁 Resource 的路径。真实 MySQL/PG 上存在相反锁顺序及死锁风险。 | internal/core/automation.go、internal/core/automation_test.go、internal/core/automation_dependency_test.go、internal/core/database_portability_integration_test.go；docs/DATABASE.md、docs/CHANGELOG.md |
| 10 | P2 | OPEN | files.go:322-338 在数据库事务回调中直接创建并写入最终 storage key 文件，然后创建 FileRecord 和审计。数据库 Create、审计或 COMMIT 失败时，磁盘文件不会随数据库事务回滚；当前无完整的临时文件/持久状态/恢复协议。不能只做“DB commit 后 Rename”而不处理 Rename 失败导致的 DB 孤儿引用。 | internal/core/files.go、internal/core/models.go、如需持久化状态则 internal/core/migrations.go；可能复用/扩展 internal/core/file_inventory.go 与 cmd/core/main.go；internal/core/files_test.go、internal/core/file_inventory_test.go；docs/DATABASE.md、docs/API_CONTRACT.md、docs/CHANGELOG.md |
| 11 | P2 | OPEN | files.go:174-201 先调用 idem()，但无论首次创建还是命中缓存，随后都会回读 FileAuthorization 并检查 ExpiresAt。首次授权 60 秒后用原幂等键重放，返回的原授权会被过期检查拒绝。修复不得延长原授权有效期或创建第二条授权；需明确过期重放的 API 返回语义。 | internal/core/files.go、internal/core/files_test.go；必要时 docs/API_CONTRACT.md、docs/CHANGELOG.md |
| 12 | P1 | OPEN | app.go:334-354 的 Bootstrap() 在事务内先 Count superadmin=true 再 Create，没有固定 gate 行锁或等价串行化保证；并发初始化可同时看到 0。中央 Permission 设计方向支持多名超级管理员，ADR-008 仍是 DRAFT。禁止对 Employee.Superadmin 建“只能有一条 true”的唯一约束；应只保证首次 Bootstrap 原子单次执行，后续仍允许按正式权限规则增加管理员。 | internal/core/app.go、internal/core/models.go、必要时 internal/core/migrations.go；新增/扩展 internal/core/core_test.go 或专用 bootstrap_test.go；docs/DATABASE.md、docs/CHANGELOG.md |
| 13 | P3 | OPEN | models.go:83-89 的 IdempotencyRecord 有 CreatedAt 和完整响应，但无过期/保留策略；app.go:356 的 CleanupAuth() 只清理 OAuthAttempt、LoginSession、CursorConsumption，不清理幂等记录。不能对所有幂等记录做统一短 TTL 删除；需要按业务副作用/重试窗口/墓碑需求分类。 | internal/core/models.go、internal/core/app.go、必要时 internal/core/migrations.go 与配置；internal/core/core_test.go、internal/core/transaction_unknown_test.go；docs/DATABASE.md、docs/DEVELOPMENT.md |
| 14 | P3 | OPEN | oidc.go:203-208 每次 verifyIDToken() 都新建 gooidc.NewRemoteKeySet(ctx, d.JWKS)，缓存不跨 verifier 调用。需要 App 级按 Issuer/JWKS URL 复用 RemoteKeySet，并保留库本身的密钥刷新/轮换机制，不自行永久缓存公钥。 | internal/core/app.go、internal/core/oidc.go；internal/core/oidc_test.go、internal/core/oidc_ha_dependency_test.go；必要时 docs/DEVELOPMENT.md、docs/CHANGELOG.md |
| 15 | P2 | OPEN | automation.go 的管理员 GET /automation/resources/{resource_id} 分支将原始 tx.First() 错误直接返回：实际不存在会被统一错误处理映射成 503；资源身份分支的 armResource() 则明确把 ErrRecordNotFound 映射为 404。相邻 execution/coordination-evidence 读取也需检查是否把所有查询错误都折叠为 404。 | internal/core/automation.go、internal/core/automation_test.go、internal/core/automation_dependency_test.go；docs/API_CONTRACT.md、docs/CHANGELOG.md |
| 16 | P2 | OPEN | management.go:857-886 的 mgRevoke() 校验 revision 后直接将 Grant 设置为 REVOKED 并写 success 审计，没有检查当前 row.Status。非 ACTIVE 状态可能再次递增 revision 并产生虚假的成功变更审计。需定义新幂等键重复撤销的冲突/无副作用语义。 | internal/core/management.go、internal/core/management_test.go；docs/API_CONTRACT.md、docs/CHANGELOG.md |
| 17 | P2 | OPEN | management.go:92-95 的 mgFind() 固定使用 lock(tx)。当前确认的只读使用点包括 GET /roles?brand_id=...（约 514 行）和 GET /employees/{employee_id}/grants（约 608/611 行），它们会锁 Brand/Employee 行。当前未确认 brandDetail() 直接调用 mgFind()，不把该路径列为已证实受影响入口。不能全局移除写路径需要的锁。 | internal/core/management.go；必要时 internal/core/management_read.go；internal/core/management_test.go、internal/core/management_read_test.go；docs/API_CONTRACT.md、docs/CHANGELOG.md |

## 2. 重新分批 / Remediation Batches

所有批次都从各自最新 main 分支建立独立功能分支和 PR。由于 core.go、files.go、automation.go、management.go、app.go 有交叉修改，代码批次按以下顺序串行推进，不并行修改共享源码文件。只读审查、测试设计和证据整理可并行。

| 批次 | 范围 | 对应问题 | 主要源码边界 | 交付目标 |
|---|---|---|---|---|
| A | 上传生命周期 | #1、#10、#11 | core.go、files.go、文件存储状态/恢复边界 | 上传流式处理不占数据库连接；临时文件与 DB 状态可恢复；下载授权幂等重放不延长有效期 |
| B | 自动化状态机与锁 | #2、#9、#15 | automation.go | CLEANUP_PENDING 有安全出路；统一锁顺序；资源/执行读取错误分类一致 |
| C | Bootstrap 与权限一致性 | #4、#12、#16 | management.go、app.go、必要的 models.go/迁移 | mgRolePermissions 故障返回依赖错误；Bootstrap 单次初始化；撤销状态与审计一致 |
| D | 数据库与 HA 热路径 | #5、#6、#17 | app.go、ha.go、management.go、数据库适配 | 请求取消与锁等待边界明确；HA schema 热路径缓存有界；纯读路径不持写锁 |
| E | 管理与审计分页 | #7 | management.go、audit_query.go、必要时 management_read.go | SQL keyset/LIMIT；保留签名 Cursor 和一次性消费契约 |
| F | 长期运行优化 | #3、#13、#14 | logging、IdempotencyRecord 清理、OIDC | 先决策日志策略，再处理幂等保留和 JWKS 缓存；P3 可独立延期但必须登记 |

### 2.1 批次关键设计约束

- A：上传必须先完成身份认证；在事务外有界流式接收到受控临时文件；正式写入前在短事务内重新校验员工/品牌/应用权限，防止上传期间授权被撤销。限制请求大小、读取时长、并发和临时存储；崩溃恢复必须同时覆盖“临时文件存在但无 DB 记录”和“DB 已记录但最终文件未就绪”。下载授权幂等重放不得创建新授权或延长 60 秒有效期。
- B：CLEANUP_PENDING 不是“清理已完成”，不得简单加入 armTerminal() 以释放账号锁。只有可信停止/清理证据验证成功才允许释放 AccountLock；证据不完整进入隔离/UNKNOWN。锁顺序须形成全局图，覆盖 revoke、claim、renew、close、reconcile 等路径。
- C：Bootstrap 只需串行化“首次初始化”，不能禁止未来多名超级管理员。建议评估固定 BootstrapGate 单例记录/锁或数据库等价原子机制；不得用 UNIQUE(superadmin=true) 破坏多管理员设计。mgRevoke 非 ACTIVE 状态不能写 success 变更审计。
- D：HTTP Context 已存在，不能以“重写 coreTransaction 签名”作为目标；目标是每个事务/方言明确的锁等待超时、取消传播、错误映射及 HA 缓存最大陈旧时间。HA 缓存过期且刷新失败必须 fail-closed。
- E：复用现有 identifierKeyset 的跨引擎排序适配和已批准管理读取契约中的 CursorConsumption 一次性防重放语义；旧 Cursor 兼容/失效行为必须明确。审计事件读取必须由 SQL LIMIT 下推，不能先 Find() 全量再内存分页。
- F：日志行为目前有 REVIEW/DRAFT 策略文件，先由 Product Owner 决定是否改变 fail-stop；幂等记录按操作类型/重试窗口分层保留，不能无差别删除；JWKS 缓存使用库提供的 RemoteKeySet 刷新机制。

## 3. 统一验收标准 / Acceptance Gates

每批必须绑定 BASE_SHA → FINAL_SHA 的完整 Diff、测试证据和远端回读。

### G0 — Skill 与授权门禁
- 开发机实际 software-delivery-control=1.6.3、MANIFEST、references 23/24/25、适用 templates、原 Validator 全部核验通过。
- 当前 DEVELOPMENT/GRANTED 仅用于 Core 本地代码、测试、构建和交付准备；不得扩大为真实 UAC、真实 NAS/ELK、生产数据库、部署或 LIVE 授权。
- Skill 不可读、版本不符、MANIFEST/Validator 失败时停止代码开发。

### G1 — 代码与行为
- 原失败路径先能复现，再证明修复路径。
- P1 必须有失败注入、并发/竞态、回滚、重启/恢复和相邻回归测试。
- 业务缺失与数据库依赖故障必须区分；禁止吞异常、假成功、假空列表或 fail-open。
- 状态机必须有完整迁移矩阵；资源/账号锁只能在可信清理证据满足后释放。
- 文件和外部副作用必须有 durable recovery facts，不允许仅靠进程内 defer 解决崩溃窗口。

### G2 — 工程验证
- 固定源码全量 Go tests、go vet ./...、go mod verify。
- Windows/amd64 构建；如任务要求 Linux 构建，只将交叉编译结果标记为 build，不冒充 Linux 运行。
- OpenAPI 与冻结 Envelope 字节对比；没有契约变更时必须保持原字节。
- git diff --check、逐文件 Diff、敏感信息检查、工作区状态检查。
- 真实 MySQL/PostgreSQL 并发/锁/迁移测试未获单独授权时保持 NOT_RUN，SQLite 不替代真实引擎证据。

### G3 — 数据、API 与恢复
- 每个错误码保留明确语义：not found、权限拒绝、冲突、验证错误、依赖故障、提交 UNKNOWN。
- 同一幂等键重复请求不得产生第二次副作用；UNKNOWN 不得盲目重放。
- API 结构、Cursor、冻结 Envelope、数据库迁移必须与现有批准契约一致；需要变化时先做契约/消费者影响审查。
- 所有恢复操作可从持久状态推导，不依赖易失内存。

### G4 — Git 与独立审核
- 每批固定分支、PR、BASE_SHA、FINAL_SHA、完整 Diff 和测试报告。
- PR 默认 Draft，直到独立审核通过；不得由开发者自评 PASS。
- ChatGPT 按固定 SHA 审查 whole PR diff；P0/P1 全部关闭后才可请求合并授权。
- 合并、Release Candidate、部署和 LIVE 是独立门禁。

## 4. Core 第一阶段退出条件 / Phase 1 Exit Criteria

PHASE_1_CODE_COMPLETE 仅在以下条件全部满足后才能登记：

1. 17 项问题均有最终状态；P1 全部关闭。
2. 影响正确性/可用性的 P2 全部修复；日志策略等需 PO 决策的事项有明确批准或接受风险记录。
3. P3 全部修复，或由 PO 批准延期并登记责任人、原因和复查条件。
4. 每批完整 Diff、固定 SHA、测试和独立审核记录齐全；获准合并的 PR 已进入 main。
5. README、ARCHITECTURE、API_CONTRACT、DATABASE、DEVELOPMENT、CHANGELOG 与实际实现一致；无影响的文档项记录 DOCS_NO_CHANGE 和理由。
6. 本地 Go 测试、Vet、Mod Verify、Windows 构建、OpenAPI/冻结 Envelope 检查通过。
7. 真实 MySQL/PostgreSQL、UAC、NAS、ELK、Portal、部署若仍未执行，必须继续登记 NOT_RUN，不能被包装为生产就绪。

阶段结束时：
- PHASE_1_CODE_COMPLETE=YES（需最终证据和用户确认）。
- CORE_FEATURE_EXPANSION=FROZEN。
- RELEASE_CANDIDATE=NOT_CREATED，除非另行授权。
- PRODUCTION_DEPLOYED=NOT_RUN，LIVE=NOT_RUN。
- 第二阶段转入 Portal 与真实环境集成；Core 仅接受必要缺陷修复和兼容性维护，不继续无限扩大公共功能。

## 5. 当前明确不做 / Out of Scope

- 不新增 Core 业务功能，不重写框架，不拆分成多个服务，不改变 P1-P4 业务任务所有权。
- 不在本基线中直接修改任何 Go 运行代码。
- 不改变公共 API、Envelope、数据库迁移或权限范围，除非对应批次另有批准的变更说明。
- 不连接真实 MySQL/PostgreSQL/UAC/NAS/ELK，不执行迁移、部署、Release Candidate 或 LIVE。
- 不将当前日志策略问题自动改成降级模式；必须先有 Product Owner 决策。
- 不通过统一短 TTL 删除全部 IdempotencyRecord。
- 不对 Employee.Superadmin 添加唯一 true 约束。
- 不将 CLEANUP_PENDING 简单当作 terminal 并释放账号锁。

## 6. 文档影响与治理记录

本 PR 仅建立可靠性整改基线和状态登记，不修改运行行为：
- docs/API_CONTRACT.md：DOCS_NO_CHANGE，本 PR 不改变接口或错误语义。
- docs/DATABASE.md：DOCS_NO_CHANGE，本 PR 不改变模型、DDL、迁移或数据库承诺。
- docs/ARCHITECTURE.md：DOCS_NO_CHANGE，本 PR 不改变服务边界或总体架构。
- README、DEVELOPMENT、CHANGELOG 增加本基线入口和状态记录。
- 文档中心 ops-platform-docs 不新增全局架构/ADR；本任务是 Core 实现可靠性整改，不改变跨应用边界或已批准架构。

## 7. 当前门禁状态 / Current Gates

BASELINE_SOURCE_SHA=66433110c63e7fe0f1ca6ed733c6db77b436ce2e
ISSUE_INVENTORY=17_REVIEWED
P0=0
P1_OPEN=3
P2_OPEN_OR_PARTIAL_OR_DECISION=11
P3_OPEN=2
FIXED=1
CODE_IMPLEMENTATION=NOT_STARTED
MYSQL_INTEGRATION=NOT_RUN
POSTGRESQL_INTEGRATION=NOT_RUN
UAC_INTEGRATION=NOT_RUN
NAS_INTEGRATION=NOT_RUN
ELK_INGESTION=NOT_RUN
RELEASE_CANDIDATE=NOT_CREATED
PRODUCTION_DEPLOYED=NOT_RUN
LIVE=NOT_RUN
SKILL_COMPLIANCE=NOT_VERIFIED_IN_THIS_SESSION

本基线等待用户审阅与确认；确认后再启动 A 批代码开发。
