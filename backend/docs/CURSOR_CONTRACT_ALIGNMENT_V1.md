---
document_id: OPS_CORE_CURSOR_CONTRACT_ALIGNMENT_V1
title: "Cursor 契约 V1.1 同步目标及验收"
version: V1.0
status: REVIEW
created_at: 2026-11-10
updated_at: 2026-11-10
maintainer: "项目负责人实名待登记"
applications: "ops-core；Portal仅消费者"
related_adrs: "ADR-020 APPROVED（本轮不修改）"
---

# OPS_CORE_CURSOR_CONTRACT_ALIGNMENT_V1

TASK_GOAL=关闭PR7 GET运营台账例外的契约不一致；不重开发数据库/HA/Session/幂等/revision，不修改业务字段/权限/Envelope。BRANCH=feature/ops-core-database-portability-ha-v1；PR7_BASE=62a07aa26cf3a66ca90add0234096d9541de78f4；PREVIOUS_HEAD=4b55c87be9d9b2713386976b6e2222e2c998b493；本地/远端一致且干净，PR7仍OPEN/DRAFT，不新建分支/PR。原Review COMMENTED指出契约P1，本轮不同于正式合并批准。

中央main `36c12d5067af2f6288642bb99a25ab9dc4f5daf9` 已包含指定合并，契约blob0fcca2ccb08626c64c82650f4c383549d3deb843为V1.1/APPROVED、CURSOR_LEDGER_EXCEPTION=APPROVED；实际读取契约/Index/Owner/Consumer/ADR020/DATABASE，中心与Portal只读。中心b345546→36c12d仅五份治理文档变化，其他本会话已完整读过的架构/公共服务内容未变。DEVELOPMENT/GRANTED、RELEASE NOT_GRANTED，当前任务另明确授权Core限定同步/测试/修复，不执行真实迁移/清理/外部集成。

Skill1.6.3完整实读，MANIFEST固定f70b17c209046cd9adce02cc3fccccc59bdd7eec83ff5c8aa1f9505a4bef6b59实际一致；原validator81文件PASS，references23/24/25及validator哈希匹配，适用模板/测试与协作规则沿同包。完整suite162项159PASS/3主机symlink限制SKIP/0FAIL，165.925s；原始工具输出日志保留，包测试不代替Core证据。

REUSE=既有共享cursor独立事务/唯一nonce+owner/UNKNOWN、原角色权限/三个GET/CLI清理函数/真实两进程SQLite测试；EXTEND=精确V1.1文档、18项边界回归及校验顺序显式化；不新增依赖/模型/迁移/API。USER_ENTRY=原三管理GET；CALL_CHAIN=可信身份→员工ACTIVE→requireAdmin→签名→TTL→当前上下文绑定→独立运营消费提交→分页SELECT；SOURCE_OF_TRUTH=共享cursor_consumptions与Core业务表，不新增状态源。

AGENT_MODE=MULTI_AGENT：root独占唯一目标卡/生产顺序微调/CHANGELOG/整合验证/Git；cursor_v11_docs独占API/ARCHITECTURE/DATABASE；cursor_v11_tests独占新cursor_contract_v11_test.go。两子任务可隔离，Skill完整门禁通过后才允许写入；最终统一验证不累加子agent报告。内部静态复核不替代ChatGPT第二轮审核。

| ID | Gate | 本轮必备验收 |
|---|---|---|
| A1 | G1 | Skill/PR7/main/干净工作区/中央V1.1与三角色批准实际核对 |
| A2 | G2 | 三GET路径/字段/Envelope/权限不变，唯一允许cursor_consumptions运营写，文档无当前绝对无写入矛盾 |
| A3 | G3 | 身份/状态/权限/签名/TTL/绑定失败不写台账；业务/审计/幂等不写，不扩权 |
| A4 | G4 | 18项正常/重放/owner/foundRows/两进程/rollback/SELECT故障/UNKNOWN/清理边界与全量回归 |
| A5 | G5 | 固定干净源码go test/vet/modverify/Windows构建/hash，OpenAPI仅静态核对不生成/覆盖，冻结文件字节不变 |
| A6 | G6 | 客户端确定未提交可恢复重试/已消费后SELECT故障新第一页/未知不猜不重放，TTL及独立清理说明准确 |

业务只读仍BUSINESS_READ_ONLY=true；OPERATIONAL_CURSOR_LEDGER_WRITE=ALLOWED仅下一页消费；BUSINESS_DATA_WRITE/BUSINESS_AUDIT_WRITE/BUSINESS_IDEMPOTENCY_WRITE=FORBIDDEN；AUTO_CLEANUP=FORBIDDEN。台账TTL5分钟；GET不清理。仅临时合成SQLite单测调用CleanupAuth函数验证第14项，不运行cleanup-auth CLI，不授予真实运维清理。共享库和真实引擎状态不因契约批准自动提升。

验证复用既有Go1.27.3/windows/amd64/CGO0，GOTOOLCHAIN=local/GOPROXY=off/GOFLAGS=-mod=readonly，清空两真实数据库测试入口，不下载/安装/升级/tidy。无正式运营性能/提效基线，不声称生产吞吐或用户提效；后端局部组件不新增UI。真实MySQL/PG分别NOT_RUN；双进程SQLite合成证据不等于真实双副本；本轮不创建数据库/Redis资源，不执行真实迁移、UAC、NAS或生产操作。

GIT_AUTOMATION_MODE=COMMIT_PUSH，仅原PR7功能分支逐文件暂存、完整staged diff/敏感扫描、指定127.0.0.1:7897代理推送/远端读回并更新原DraftPR描述；不force/main/merge/release/deploy。DONE_WHEN=契约/实现核对与本地适用验收、固定SHA交付完成；FINAL_REVIEW=PENDING_CHATGPT_SECOND_REVIEW，RELEASE_CANDIDATE=NOT_CREATED，PRODUCTION_DEPLOYMENT=NOT_AUTHORIZED，LIVE=NOT_RUN。保留原证据/工作树，无CURRENT更新或清理。

NEXT_ACTION=停止等待ChatGPT对新固定SHA第二轮独立审核。

## V1.1 实现核对与18项测试映射

生产偏差仅为原合并OR校验将context比较写在TTL之前；已拆成显式签名→TTL→绑定三段，拒绝码仍422且均在运营事务之前，不改字段/权限/消费流程。既有独立消费/nonce唯一/owner回读/commit后SELECT、清理expires_at<=now()均复用。授权与版本上下文必要SELECT在消费前用于验证；分页结果SELECT只在owner确认且提交成功后执行。

| 序号 | 要求 | 现有/新增证据测试 |
|---|---|---|
| 1 | 第一页不写台账 | CursorContractV11NonConsumingRequestsNeverWriteLedger：A/B2 first_page_with_next，B1 single_relation |
| 2 | 无下一页/无Cursor不写 | 同组A/B2 without_next；B1 single_relation |
| 3 | 身份非法不写 | anonymous/unknown_identity/disabled_employee |
| 4 | 权限非法不写 | ordinary/delegated/service；旧撤权continuation测试 |
| 5 | 签名非法不写 | bad_signature/InvalidSignatureEnvelope |
| 6 | 过期不写 | expired；ExpiryKeyAndScope |
| 7 | 上下文变化不写 | wrong_limit/filter/employee/brand/old_epoch；原caller绑定测试 |
| 8 | 一次消费一行 | OnlyOperationalConsumptionIsWritten（真实nonce/owner/TTL，业务全表快照） |
| 9 | 重复409 | 同组replay及原SharedLedgerAtomicReplay |
| 10 | 两独立节点最多1胜 | TestHATwoIndependentProcesses/cross_node_cursor_and_replay（SQLite） |
| 11 | 确定未提交恢复可重试 | UncommittedFailuresCanRetry：insert_error/owner_read_error/wrong_owner，0后续分页SELECT，恢复后200 |
| 12 | 提交后SELECT失败不复活 | TestManagementReadSelectFailureDoesNotResurrectCursor |
| 13 | 提交未知503/UNKNOWN | UnknownCommitDoesNotProceedOrReplay（提交成功回执丢失fixture，handler不推断，不SELECT/删除/重试） |
| 14 | 清理保留有效行 | CleanupBoundaryInIsolatedFixture：expiry_only/failure_preserves_authorization；仅单元方法调用不CLI |
| 15 | 不改业务数据 | 全modelList业务表快照及原NoBusinessDatabaseWrites回调 |
| 16 | 不写业务审计 | 上述快照包含audit_events |
| 17 | 不写业务幂等 | 上述快照包含idempotency_records |
| 18 | clientFoundRows仍1胜 | TestManagementReadCursorDuplicateFoundRowsCannotWin模拟返回1并回读owner |

额外发行TTL区间核对恰5分钟，GETDoesNotCleanExpiredLedger验证GET不清过期行。真实MySQL clientFoundRows/隔离/网络提交故障仍NOT_RUN；故障注入、SQLite和跨App组件测试分别标注，不称真实引擎证据。

## 工作源码实际结果

197 PASS（含子测试）/5 SKIP/0 FAIL，vet/modverify通过；OpenAPI及冻结字节静态核对一致，不执行生成器。新18项边界与既有两独立进程SQLite回归完整，真实MySQL/PG仍NOT_RUN。UNKNOWN注入fixture首轮保留GORM查询状态误404已修正为正常clone会话，原503/UNKNOWN/一次尝试/零结果SELECT断言通过；无消费算法重写。内部只读交叉复核未见阻断性实现遗漏；最终固定SHA/构建hash/远端PR7状态见不可变外部报告，ChatGPT第二轮独立审核仍PENDING。
