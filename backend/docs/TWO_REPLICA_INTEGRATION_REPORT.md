---
document_id: OPS_CORE_TWO_REPLICA_RUNTIME_V1
title: "M5 本机双进程与负载分流验收"
version: V1.0
status: REVIEW
created_at: 2026-11-10
updated_at: 2026-11-10
maintainer: "Core负责人实名待登记"
applications: ops-core
related_adrs: "ADR-019、ADR-020（APPROVED）"
---

# M5 范围与目标卡

## 当前第二轮同步记录

本轮任务 OPS_CORE_PR13_M5_SECOND_REVIEW_V1，从旧 HEAD `f07272b0d560a0de01241b48c7dc4186d2002551` 非破坏性合入 main `1301e230207cfa8937e6c2d9bc3a00f1b702aad8`。以下原始 M5 范围、M1 PR8 尚未合并及初始基线叙述均按当时日期理解；当前 main 已包含日志、品牌/0003、request_id、UAC 与两个数据库离线工具，不撤回其修复。

已先复现旧 brand.create 审计断言误判，再仅将测试查询动作改为 PR9 的 BRAND_CREATED；精确一条及全部旧夹具和其他断言不变。生产审计/Session/Cursor/幂等/权限原字节保留。修复后工作树定向通过；最终固定 SHA 从干净 archive 新跑 M5、全量、vet/mod verify、Windows 构建和 OpenAPI/冻结 Envelope 比较，原始日志和 SHA256 由本轮外部记录绑定，旧批次 PASS 不替代。Skill 本轮完整性与原 validator 重新核对；完整 Skill suite 复用同会话未变包的既有证据并明确未重跑。当前为 SINGLE_AGENT 紧耦合修复；下文 MULTI_AGENT 仅指最初并行开发。

原 Draft PR13 保持 Draft，普通代理推送并读回 SHA 后停止等待独立复审。本机 SQLite 两进程不是公司 LB/真实数据库/生产 HA 验证，所有真实集成 NOT_RUN，不创建 RC、不合并、不部署。

## 初始 M5 记录（历史）

TASK=OPS_CORE_COMPLETE_DELIVERY_V1/M5；BRANCH=feature/ops-core-two-replica-runtime-v1；BASE= `c7b66613a6e4f736c87604bcbadbf480c7bff0c7` ，中央main `36c12d5067af2f6288642bb99a25ab9dc4f5daf9` 。DEVELOPMENT/GRANTED，生产/RELEASE/RC不授权。用户最新授权M2–M8独立分支并行，UAC/真实DB/NAS测试暂缓，双节点明确选择“先测本机两独立进程（SQLite 合成）”。M1 PR8仍Draft，不将未合并日志代码混入本分支。

本批重新读取固定Skill1.6.3、refs23/24/25与适用模板，MANIFEST固定f70b17c209046cd9adce02cc3fccccc59bdd7eec83ff5c8aa1f9505a4bef6b59、关键哈希/原validator及独立完整包测试通过（每批当前receipt，162项159PASS/3主机symlinkSKIP）；不引用旧包测试替代。本批是组件验证，前端/公司负载均衡/真实数据库不在当前执行范围。

REUSE=ha_process_test.go现有同一测试二进制启动两个独立Core进程、HA预登记、受控合成Session及共享SQLite；EXTEND=loopback测试专用负载分流/健康选择及故障切换、未知写结果不重放。生产代码/配置/模型/迁移/权限/三个GET/Envelope不改。原双进程并发Cursor、幂等、revision、审计和错配置拒绝测试照常回归，不重写HA。新增路由只存在_test.go子进程，不进入服务二进制。

CALL_CHAIN=父测试私有DB初始化→两独立Core测试二进制进程/独立pool→loopback httptest负载选择→原管理API/Session/Cursor/共享台账→故障/重启与读回。LB在转发前检查ready，转发后即使回执丢失也只返回503、不尝试另一个节点。不是生产负载均衡器实现。跨App状态事实源仍共享数据库，无Redis或sticky session。

| ID | Gate | 必须验证 |
|---|---|---|
| A1 | G1 | 实读Skill/阶段/基线/PR7与用户本机双进程范围，复用现有fixture |
| A2 | G2 | 两节点同二进制/配置/schema/key/逻辑SQLite库；原公共API与冻结字节不变 |
| A3 | G3 | loopback专属，LB不暴露__fixture；当前授权重检/撤销，不扩权，不发送真实凭据 |
| A4 | G4 | Node1与Node2均经LB访问；Node1停止后Node2继续Session、幂等、未消费Cursor；重复409、审计不重复、重启不复活；原并发CAS/配置拒绝回归 |
| A5 | G5 | forwarded写回执丢失不转交另一个节点；测试进程及监听清理，固定SHA回归/vet/modverify/Windows构建/hash |
| A6 | G6 | 报告明确本机SQLite合成与公司双节点边界、命令/失败/跳过，保全证据不清理外部资源 |

## 验证映射与差距

| 项目 | 现有/新增证据 | 当前范围 |
|---|---|---|
| 同配置及错误配置拒绝 | TestHATwoIndependentProcesses/configuration_mismatch_startup_refusal | 既有SQLite测试，本轮回归 |
| 两节点Cursor竞争 | TestHATwoIndependentProcesses/cross_node_cursor_and_replay | 最多一个200另一个409 |
| 并发幂等/revision/审计 | TestHATwoIndependentProcesses/shared_idempotency_revision_and_audit | 跨进程SQLite |
| LB节点分流 | TestTwoReplicaLoopbackLoadBalancerFailover | 两个真实独立OS进程，各自处理请求 |
| kill与健康选择 | 同上 | 只终止本测试创建的Node1，LB下一次转发前选择Node2 |
| 跨节点/重启Session和撤销 | 同上及原session_node_exit_and_restart | 合成Session，不是公司UAC登录 |
| 幂等/审计持久化 | 新LB测试，父DB读回Brand和AuditEvent均一条 | 不产生重复业务操作 |
| Cursor重启墓碑 | 新LB测试 | 首次消费后409，重启仍409 |
| 提交后响应丢失 | TestSyntheticBalancerNeverRetriesForwardedWrites | 后端A记已执行后断连接，LB503，B零次；不虚构业务未执行 |
| 真实MySQL/PG及公司LB/物理拓扑 | 无资源且用户暂缓真实库测试 | NOT_RUN |

本批定向两个测试通过，实际本机两个Core进程及重启PID仅写外部原始日志；完整固定SHA结果/时间/命令/产物hash由最终交付报告绑定。Go使用现有1.27.3 Windows/amd64、CGO0、GOTOOLCHAIN=local/GOPROXY=off/GOFLAGS=-mod=readonly，清空真实库入口。主机非故障测试对象，不终止其他进程。未执行go race（本机CGO0），并发功能断言不冒充race检测。

TWO_REPLICA_TEST=LOCAL_TWO_PROCESS_SQLITE_SYNTHETIC；REAL_TWO_NODE_DATABASE_TEST=NOT_RUN；MYSQL_INTEGRATION=NOT_RUN；POSTGRESQL_INTEGRATION=NOT_RUN；COMPANY_LOAD_BALANCER=NOT_RUN；PRODUCTION_HA=NOT_VERIFIED。SQLite WAL/immediate串行写模型不能证明真实数据库隔离/锁/DDL/故障恢复，也不证明数据库自身HA。文件/NAS及ELK未进入本批。

AGENT_MODE=MULTI_AGENT总控，root独占M5，其他agent在M2/M3/M4/M6/M7工作树隔离开发；不将各分支PASS加成集成PASS。GIT_AUTOMATION_MODE=COMMIT_PUSH，逐文件stage/diff/敏感检查、指定代理push/readback、独立DraftPR，不合并/部署。RUNTIME_BUDGET=两子进程+一个临时loopbackLB、临时SQLite目录；请求/探测/启动/退出均有测试超时，生产容量NOT_TESTED。

DONE_WHEN=当前本机双进程范围验证/固定SHA交付与DraftPR；真实环境另验。不更新CURRENT，不创建RC，不清理旧成果。NEXT_ACTION=停止等待ChatGPT固定SHA独立审核。
