# 数据库及归属 / Database ownership

Core 的迁移账本、鉴权、回执、幂等、审计、文件元数据和 HA 登记继续沿用原 Go 模块。沿用 ADR-020 的 MySQL/PostgreSQL 兼容要求。隔离 SQLite 仅用于开发回归。原迁移顺序及失败后的恢复约束见 [Core 数据库文档](../backend/docs/DATABASE.md)。

Core retains its Go module for migration history, authorization, receipts, idempotency, audits, file metadata and HA registration. ADR-020 governs MySQL and PostgreSQL compatibility. Isolated SQLite supports development regression tests. [Core database documentation](../backend/docs/DATABASE.md) records migration ordering and recovery constraints.

P1 数据、P2 素材、P3 配置、P4 复查各由对应业务域负责。共享能力按 ADR-023 通过 Core 的已批准接口访问。若 P4 需消费 P3 结果，应由相应项目提供经授权的引用或快照，P3 现有预览按请求处理。此仓库迁移没有执行任何生产 DDL 或数据搬迁。

P1 owns reporting data, P2 assets, P3 configuration, and P4 reviews. Access shared capabilities through the approved Core interfaces under ADR-023. Projects using P3 results in P4 must supply authorized references or snapshots. The current P3 preview is request-scoped. No production DDL or data migration was executed for this source migration.

## 项目工作区 / Project workspaces

按本人、应用和获准数据范围核对工作区、版本、任务修订和文件归档。历史本机 SQLite 与模拟记录独立保存，不导入中台。原数据归属及迁移范围见[历史原件 / Historical source](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/docs/DATABASE.md)。

Check workspace access, revisions and archives against the employee, application and authorized scope. Local simulations and SQLite records remain separate from platform data. See the linked revision for the historical migration boundary.

## 平台字典元数据存储

腾讯有数平台公共字典存为Core源码内版本化JSON，嵌入构建制品。完整文件SHA256及历史版本可回读，筛选不改变版本身份。首期维护经代码审核及部署，无运行时数据库写入或新增迁移；原品牌字段字典表及历史消费者保留。
