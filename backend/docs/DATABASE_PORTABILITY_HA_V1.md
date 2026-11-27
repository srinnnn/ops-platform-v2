---
document_id: OPS_CORE_DATABASE_PORTABILITY_HA_V1
title: "数据库可移植性与双副本本地适配"
version: V1.0
status: REVIEW
created_at: 2026-11-10
updated_at: 2026-11-10
maintainer: "项目负责人实名待登记"
applications: "ops-core"
related_adrs: "ADR-019、ADR-020 APPROVED"
---

# OPS_CORE_DATABASE_PORTABILITY_HA_V1

TASK_GOAL=同源码配置选择MySQL/PostgreSQL、双节点共享必要状态，不新增Redis，不改变Portal/权限/冻结Envelope。BASE=62a07aa26cf3a66ca90add0234096d9541de78f4；BRANCH=feature/ops-core-database-portability-ha-v1。PR6已正式合并，代码与73ffacc树相同；起始工作区干净，原分支/历史保留。

权威中心origin/main b3455468bf777c26d9637525e77f61893f2cf9e6；DEVELOPMENT/GRANTED，RELEASE NOT_GRANTED。ADR020/公共DATABASE APPROVED仅架构，实际实现由本次用户任务授权。中心640d85b→b345546八文件变化已核对；既有完整阅读的架构/服务/消费者基线未变，重新完整阅读本轮变化的ADR020、DATABASE、索引、剩余门禁和相关本仓技术文档。中心/Portal只读。

Skill1.6.3固定MANIFEST f70b17c209046cd9adce02cc3fccccc59bdd7eec83ff5c8aa1f9505a4bef6b59实际一致，原validator81文件PASS、必需references/23/24/25及validator哈希匹配；完整suite162项159PASS/3主机symlink SKIP/0FAIL，173.070秒。包校验不证明业务。

REUSE=现有GORM/双驱动/模型、DB Session/幂等/审计、SecretStore接口、权限与Envelope；EXTEND=受控共享签名配置/AEAD秘密引用存储、共享cursor唯一台账、显式0002迁移、CAS helper、跨进程测试；不重写Core。无新依赖/升级/下载。

AGENT_MODE=MULTI_AGENT，root独占迁移/整合/CLI/文档/验证/Git；ha_cursor独占分页实现与测试及旧mgPage签名调用；ha_session独占ha.go/ha_test.go与Session错误分类；ha_audit独占数据库CAS helper/test和automation有限替换。共享core/app/model/migrations由root单writer。子agent不运行Git/真实连接，最终统一验证不累加子任务PASS。

USER_ENTRY=原HTTP/会话；CALL_CHAIN=入口HA contract重检→可信身份/权限→同一逻辑Core DB事务与原子约束→读取/投影；SOURCE_OF_TRUTH=共享数据库；根密钥只受控OS provider引用，HA秘密加密store不提交明文。SIDE_EFFECT_BOUNDARY=仅本地隔离合成数据；生产DDL/连接/外部身份/共享存储/部署不授权。文件元数据共享不等于文件本体可共享。

| ID | Gate | 本轮验收 |
|---|---|---|
| A1 | G1 | PR6合并、实际main/干净工作区、Skill、DEVELOPMENT与ADR020/契约实读；矩阵先于实现 |
| A2 | G2 | 单环境单引擎/无回退，时间/NULL/Decimal/JSON/排序/迁移，cursor签名+共享原子一次消费，版本真实，Envelope不变 |
| A3 | G3 | 原权限/品牌隔离不放宽；无秘密输出；DB故障503；错误配置/版本/密钥/Schema拒绝 |
| A4 | G4 | 本地回归/两独立进程正常、重放、并发、撤销、重启/故障、CAS/幂等/审计；真实引擎缺实例允许NOT_RUN并交付可重复suite |
| A5 | G5 | 固定干净源码测试/vet/modverify/Windows编译/OpenAPI对比及产物hash；配置/状态/迁移显式、不启动迁移 |
| A6 | G6 | 启动/注册/拒绝/恢复文档完整，Core组件边界；无Portal UI或真实运营提效声明 |

DONE_WHEN=本轮代码/测试准备与本地适用验证、逐文件Git/固定SHA/代理推送/DraftPR，真实引擎与生产分别状态。预算沿现有连接池10，SQLite快速测试单连接；cursorTTL5分钟、消费台账仅显式到期清理，过期签名拒绝；不承诺生产吞吐/RTO/RPO。共享DB不等于数据库HA；预登记身份不能证明被管理员完整克隆的独立库具有同一物理身份。

GIT_AUTOMATION_MODE=COMMIT_PUSH，唯一写仓ops-core，显式暂存、完整diff/secret审查、127.0.0.1:7897代理推送、远端读回/Draft PR；不合并/发布/生产/清理旧证据。LOCAL_BUILD待实测；RELEASE_CANDIDATE=NOT_CREATED；PRODUCTION_DEPLOYED/LIVE=NOT_RUN；RELEASE=NOT_AUTHORIZED。NEXT_ACTION=最终固定SHA等待ChatGPT独立审核。

## 工作源码实际结果

167 PASS（含子测试）/5 SKIP/0 FAIL，vet/modverify通过，OpenAPI与冻结Envelope保持原字节。两个独立Core测试进程PIDs已输出，cursor/Session/幂等/CAS/审计/kill接续/重启/错配置与断连通过；SQLITE_TEST_STATUS=PASS，真实MYSQL/POSTGRESQL=NOT_RUN，不创建正式候选。曾发现未来ledger校验、MySQL TEXT容量及OIDC故障误401/404，已最小修复并保留定向证据；当前内部静态复核不替代ChatGPT最终独立审核。最终SHA/干净构建/远端与PR由不可变外部记录绑定。
