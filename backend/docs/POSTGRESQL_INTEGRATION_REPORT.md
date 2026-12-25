---
document_id: OPS-CORE-POSTGRESQL-INTEGRATION-REPORT
title: "POSTGRESQL 集成准备与真实验收状态"
version: V1.0
status: REVIEW
created_at: 2026-11-10
updated_at: 2026-11-10
maintainer: "Core与数据库测试负责人待登记"
applications: ops-core
related_adrs: "ADR-019、ADR-020（APPROVED）"
---

# OPS_CORE_POSTGRESQL_INTEGRATION_V1 / M4

INITIAL_M4_BASE_SHA= `c7b66613a6e4f736c87604bcbadbf480c7bff0c7` ；BRANCH=feature/ops-core-postgresql-integration-v1。中央main `36c12d5067af2f6288642bb99a25ab9dc4f5daf9` ，DEVELOPMENT/GRANTED，RELEASE NOT_GRANTED。用户最新明确“隔离数据库测试也可以暂时不测试”；本批只开发离线目标核对与验收准备，不连接、创建或迁移任何真实数据库。其他并行分支独立，M1 PR8未合并的日志实现不混入本批。

## 第二轮同步说明（历史与当前基线）

上段记录初始 M4 开发时状态；“M1 PR8 未合并”仅适用于当时。当前同步 main 为 `0d04bd28de8fad1a2c946b0adb46751489c7f3e9`，已包含 M1 日志、品牌管理、服务端 request_id 及 M2 UAC 修复。原 PR12 HEAD `d305845daebeb84be08e250323ac3b79f49219a6` 的离线工具和测试原字节保留；本轮没有生产适配器、模型、依赖或迁移改动。

下文迁移矩阵是初始 M4 的缺口记录；当前迁移版本链以 [DATABASE](DATABASE.md) 为准，已包含品牌 0003 增量。初始空库/升级矩阵不构成当前完整迁移验证，本轮所有真实迁移和真实引擎测试仍 NOT_RUN。Skill 当前身份及原 validator 重新核对；完整 Skill 测试复用同一会话已验证且所有清单文件未变的证据，Core 全量检查则在本轮最终固定 SHA 上重新执行，结果保存在本轮外部交付记录。旧批次结果不替代本轮结果。

## 实现与实际验证

IMPLEMENTED：cmd/postgres-readiness只读非秘密配置，经原LoadConfig及引擎专属规则检查，输出固定JSON。配置有效时仅configuration=VALIDATED_OFFLINE；connection、migration、integration始终NOT_RUN。没有execute参数或执行路径，不读取OS凭据，不消费真实引擎测试环境变量，不调用OpenDB/Ping/DNS/Migrate，不自动调用旧测试脚本；未知参数安全拒绝。配置错误仅固定码，不输出DSN、密码、文件路径或秘密引用。

USER_ENTRY：构建好的postgres-readiness -config <非秘密隔离配置路径>。开发期可使用已批准锁定Go工具链：go run ./cmd/postgres-readiness -config <路径>（离线构建后执行静态配置检查，不连接数据库）。配置需要mode=local/test、driver=postgres、明确secret_ref、数字loopback及独立ops_core_test_*库名；HA/production/错误引擎/内联密码/远程目标拒绝。本核对不是服务器身份、库存在、账号权限或目标归属的证明，配置名称/loopback均不替代真实资源授权。

本批定向测试已实际通过：目标拒绝、离线不拨号、报告脱敏、缺配置/非法参数/execute拒绝。输出见本批外部readiness-targeted.log与readiness-command.json；测试仅临时非秘密JSON和本地TCP监听哨兵，未接入真实引擎。父任务负责最终固定SHA全回归/vet/modverify/编译/远端回读。SKILL1.6.3本批MANIFEST固定f70b17c209046cd9adce02cc3fccccc59bdd7eec83ff5c8aa1f9505a4bef6b59匹配，原validator及完整suite PASS（当前批原始证据绑定）。

## 编码前差距与后续真实矩阵

| 验收项 | 既有实现/准备 | 当前结果 | 后续最小真实证据 |
|---|---|---|---|
| 目标隔离与密码引用 | 原真实suite有loopback/namespace守卫；新增纯离线CLI避免准备阶段误执行 | 配置单测PASS；真实NOT_RUN | IT资源批准、精确引擎版本/库身份/最小权限、凭据provider |
| 空库0001+0002 | Migrate+现有portability suite可用 | NOT_RUN | 独立专属空库结构/索引/ledger回读 |
| 0001升级0002 | 初始/HA迁移代码及SQLite迁移回归存在；统一真实suite并不独立证明此升级路径 | NOT_RUN | 另一个保留0001夹具库显式升级，保留原数据并回读 |
| 未知/部分schema拒绝 | 现有迁移门禁，本批不改 | NOT_RUN | 未知表/部分DDL实例拒绝，不自动drop或修复 |
| 类型/UTC/微秒/JSON/NULL | 现有统一suite UniqueIdentityNullJSONMicroseconds；SQL生成不是驱动证据 | NOT_RUN | 实际DDL、驱动版本、跨连接值回读 |
| 唯一性/幂等/CAS | 现有suite有原子预留、冲突及两个App/pool竞争 | NOT_RUN | 真实连接并发、同键异参、旧revision拒绝 |
| Cursor与三个管理GET | 已有真实suite复用共享台账与真实version投影 | NOT_RUN | 实际引擎owner回读/唯一nonce和字段结果；两个App不等于两个进程 |
| ReadCommitted/回滚 | 原suite显式真实引擎分支 | NOT_RUN | 事务内第二次读观察已提交状态、回滚后另一连接无记录 |
| 迁移锁 | 适配层已实现数据库专属锁 | NOT_RUN | 独立连接持锁、竞争等待/超时/释放；不能用代码存在标PASS |
| UNKNOWN/断连/恢复 | 原合成故障注入存在，不证明真实网络提交结果 | NOT_RUN | 获准故障窗口、脱敏503/UNKNOWN、原引用读回，无盲重放 |
| 两独立Core进程 | M5另行本地SQLite验证 | 此引擎NOT_RUN | 两真实进程共享此引擎，不能用SQLite替代 |

PostgreSQL专项：Advisory Lock、ON CONFLICT/RETURNING、TEXT序列化、时区与微秒精度、字节排序分别取证。离线核对只允许既有sslmode/connect_timeout/application_name查询参数且不重复，sslmode=require/verify-ca/verify-full；connect_timeout若配置须1–30秒。sslmode=require不等同于verify-full身份验证，CA/服务端身份仍需真实资源契约。

## 范围与恢复

既有scripts/validate_database_portability.ps1是有副作用的真实测试入口，会打开获准目标、迁移并写合成数据；本批没有运行它。不能把本离线检查的成功退出码当作该脚本获准或真实测试PASS。后续仅在重新核对正式资源/权限并取得执行授权后运行；当前用户已暂缓真实测试，无自动测试/迁移/实例创建。

DOCS_NO_CHANGE(API_CONTRACT/ARCHITECTURE/DATABASE)：不改变业务接口、模型/迁移、驱动实现、事务、权限、Session、Cursor或已冻结Envelope；两数据库驱动和go.mod/go.sum保留。README/DEVELOPMENT/CHANGELOG更新使用入口与实际边界。

| ID | Gate | 本批必备验收 |
|---|---|---|
| A1 | G1 | 本批Skill与阶段、独立worktree/base、搜索复用/差距矩阵 |
| A2 | G2 | 只读配置核对、精确引擎、统一JSON且真实状态始终NOT_RUN |
| A3 | G3 | 不读秘密/不拨号、错误脱敏、错误目标/模式拒绝 |
| A4 | G4 | 目标负例、无拨号监听哨兵及正常离线报告单测 |
| A5 | G5 | 锁定工具链本地编译与固定SHA回归由总控记录；真实部署不执行 |
| A6 | G6 | 说明离线成功≠真实测试，执行入口/未知/部分迁移恢复边界清楚 |

DONE_WHEN：本批限定离线准备、测试及独立DraftPR交付；真实集成保持未完成，等待后续环境。UI/业务提效N/A，本命令只做只读准备，无真实运营提效声明。AGENT_MODE=MULTI_AGENT（总控分配独立M3/M4 worktree），本子任务单writer；统一受审证据由总控固定提交，不能累加其他分支PASS。

REAL_DATABASE_CONNECTION=NOT_RUN；MIGRATION_EXECUTION=NOT_RUN；INTEGRATION_TEST=NOT_RUN；RELEASE_CANDIDATE=NOT_CREATED；PRODUCTION_DEPLOYMENT=NOT_AUTHORIZED；LIVE=NOT_RUN。停止等待固定SHA独立审核，不更新CURRENT，不清理历史成果。

POSTGRESQL_INTEGRATION_TEST=NOT_RUN；离线格式核对不能证明版本、身份、TLS或真实行为。
