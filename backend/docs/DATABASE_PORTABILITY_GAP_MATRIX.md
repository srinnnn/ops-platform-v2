---
document_id: DATABASE_PORTABILITY_GAP_MATRIX
title: "Core数据库与HA缺口矩阵"
version: V1.0
status: REVIEW
created_at: 2026-11-10
updated_at: 2026-11-10
maintainer: "项目负责人实名待登记"
applications: "ops-core"
related_adrs: "ADR-020 APPROVED"
---

# DATABASE_PORTABILITY_GAP_MATRIX

下表为编码前62a07aa实际审计，修复/验证状态由后续同任务报告登记；不是两引擎通过证据。

| 项 | 当前实现 / 引擎专用性与事务差异 | MySQL | PostgreSQL | SQLite | 修复与测试要求 |
|---|---|---|---|---|---|
| 驱动/连接 | OpenDB显式单dialector，无fallback，DSN凭据由OS引用 | 已有驱动，未实测 | 已有驱动，未实测 | 仅test | 保留配置名称database_driver/单实例单引擎；目标与秘密保护 |
| SQL/主键/upsert | 参数化GORM+随机字符串PK；OnConflict由dialector生成 | ON DUPLICATE KEY；锁与gap差异 | ON CONFLICT/RETURNING；事务错误影响 | dialect语义不同 | 同源model，方言集中、DryRun引用/参数/冲突SQL；真实并发分别测 |
| 时间 | now微秒，mysql驱动默认datetime精度3 | 精度实缺口 | 通常6，待回读 | text快速适配 | 适配层precision6，显式0002升级原time列；分别微秒回读 |
| 排序/大小写 | MySQL表bin collation，PG locale未知 | bin方向已有 | locale可能影响ID keyset | BINARY快速 | ID ASCII语法不变，字节排序适配层；真实混合大小写排序 |
| NULL/Decimal/JSON | 可空引用、Decimal字符串/有理数、JSON text serializer | 需真实回读 | 需真实回读 | 快速原逻辑 | 不引入JSONB/浮点默认行为，不改业务null语义 |
| 唯一性 | PK与复合唯一约束，部分nullable引用不作为权限唯一性 | NULL唯一语义需测 | 同需测 | 快速验证 | 不猜测新业务唯一性；实际身份/审计/幂等复合键并发 |
| revision | 行锁读取+比较+Save，无显式CAS谓词 | 有锁但Save可upsert | 有锁但Save可upsert | 单连接掩盖竞争 | 统一CAS helper WHERE PK+旧revision，RowsAffected1，保留原权限 |
| 幂等 | sharedDB PK/owner/事务内结果，首次缺行先锁 | RR gap-lock可能死锁 | RC并发不同 | 单连接不是实证 | 原子预留先于锁结果读，唯一约束不允许双执行；跨进程同键异参/回滚 |
| 审计 | sharedDB source/event唯一，管理与业务写同事务 | 待测 | 待测 | 快速已有 | 保留；双进程读回/去重/回滚 |
| Cursor | key进程随机+nonce内存mutex | 无跨节点 | 无跨节点 | 单App仅 | 无状态签名无法兑现一次消费，选共享消费唯一台账+独立事务；所有签名key受控一致 |
| Session | LoginSession摘要/CSRF已DB；tokens/attempt引用指向OSVault | DB有基础，秘密不共享 | 同 | 合成store | 保留session，HA AEAD DB SecretStore+同受控密钥；跨进程认证/撤销/错误503 |
| 迁移 | 0001发现即no-op，非空未知库拒绝 | DDL隐式提交 | DDL事务不同 | test初始化 | 显式0002升级，schema版本重检；未知/部分失败保留拒绝，不启动DDL |
| 文件 | 元数据DB，本体本地目录 | 元数据待测 | 同 | 合成路径 | HA需明确共享存储ID，生产本地adapter拒绝；NAS独立门禁 |
| 配置/健康 | 无跨节点契约/源码/schema一致性检查 | 未实现 | 未实现 | 未实现 | 预登记共享HA contract；启动/请求重检，DB身份/config/source/key/schema匹配 |

真实MySQL/PostgreSQL资源未提供，不尝试生产、不创建资源。SQLite双进程仅证明本地共享实现，MYSQL/POSTGRESQL_INTEGRATION与TWO_REPLICA_TEST实际结果分别登记，不互相替代。

## 本轮实施与本地证据增量

已实现：MySQL精度6/LONGTEXT与UTC、PG UTC与显式ID排序、CAS/先原子幂等预留、0002/advisory迁移锁及schema拒绝、共享消费台账、受控签名/Session密文store和预登记HA guard；原Decimal/JSON/NULL、权限和字段语义保留。事务提交回执未知返回UNKNOWN无自动重试。

工作源码167 PASS/5 SKIP/0 FAIL；离线SQL检查只是生成检查；统一真实suite及独立进程suite均已编码，真实suite缺资源未运行。两个独立测试进程+SQLite测试通过，不代表MySQL/PG或数据库服务器HA。最终固定源码/产物证据在本轮交付报告绑定；真实MYSQL/POSTGRESQL_INTEGRATION仍NOT_RUN。剩余：真实DDL/迁移锁/隔离/容量/微秒及large text回读、真实双副本、共享存储/物理拓扑/密钥轮换、生产运维独立审批。
