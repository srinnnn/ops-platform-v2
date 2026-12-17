# 数据库及归属 / Database ownership

统一插件沿用现有设备登记、操作回执、排期、执行与复查工作区。服务端核实原员工、设备代次、授权时效与任务范围。登记不迁移旧端权限，业务站点登录信息留在浏览器。见 [Core 存储说明](../backend/docs/DATABASE.md)。

Core 的迁移账本、鉴权、回执、幂等、审计、文件元数据和 HA 登记继续沿用原 Go 模块。沿用 ADR-020 的 MySQL/PostgreSQL 兼容要求。隔离 SQLite 仅用于开发回归。原迁移顺序及失败后的恢复约束见 [Core 数据库文档](../backend/docs/DATABASE.md)。

Core retains its Go module for migration history, authorization, receipts, idempotency, audits, file metadata and HA registration. ADR-020 governs MySQL and PostgreSQL compatibility. Isolated SQLite supports development regression tests. [Core database documentation](../backend/docs/DATABASE.md) records migration ordering and recovery constraints.

P1 数据、P2 素材、P3 配置、P4 复查各由对应业务域负责。共享能力按 ADR-023 通过 Core 的已批准接口访问。P4 通过引用或快照消费 P3 结果，P3 现有预览按请求处理。此仓库迁移没有执行任何生产 DDL 或数据搬迁。

P1 owns reporting data, P2 assets, P3 configuration, and P4 reviews. Access shared capabilities through the approved Core interfaces under ADR-023. P4 consumes P3 results through references or snapshots. The current P3 preview is request-scoped. No production DDL or data migration was executed for this source migration.

## 平台字典元数据存储

腾讯有数平台公共字典存为Core源码内版本化JSON，嵌入构建制品。完整文件SHA256及历史版本可回读，筛选不改变版本身份。首期维护经代码审核及部署，无运行时数据库写入或新增迁移；原品牌字段字典表及历史消费者保留。
