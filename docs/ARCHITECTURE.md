# 架构 / Architecture

三目标及迁移范围以 ADR-024 为准。Portal 的本地 Nginx 可用隔离网络的服务地址分别代理 Core 与 Functions；公司构建定义继续保留。Core 的本地验收定义启用隔离 SQLite 及合成配置，Go Core 的生产配置由现有公司发布链提供。P1 保留独立网关。Functions 本机组合入口加载 P4 协调服务，可显式开启 P3 只读预览。P3 复用原 Core 授权，公共版本没有项目路由，接收请求体时执行原 2 MiB 限制。P2 保留独立后端和静态装配，正式同源挂载及完整运行依赖仍待验收。

ADR-024 defines the three targets and migration scope. The local Portal Nginx routes Core and Functions over an isolated network. The existing company build definition remains available. Local Core verification uses a synthetic configuration and isolated SQLite. Production configuration is supplied through the existing company release process. P1 retains a separate gateway. The local Functions listener loads the P4 coordinator and can explicitly enable read-only P3 previews. P3 registers no project routes, uses its original Core authorization and enforces the existing 2 MiB limit as it receives the request body. P2 retains its backend and static asset assembly; its formal same-origin mount and full runtime dependencies await verification.

公共版本只提供[已登记的通用能力](API_CONTRACT.md)。专项业务的采集、计算和版本确认见[历史原件 / Historical source](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/docs/ARCHITECTURE.md)。公共插件当前仅处理连接、登记、心跳和版本。

Use the [public contracts](API_CONTRACT.md) for available interfaces. Project-specific collection, calculation and approval remain in the linked revision. The public extension handles connection, device registration, heartbeat and version checks.

[详细迁移治理 / Migration governance](../governance/en-US/migration.md)
