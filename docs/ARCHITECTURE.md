# 架构 / Architecture

三目标及迁移范围以 ADR-024 为准。Portal 的本地 Nginx 可用隔离网络的服务地址分别代理 Core 与 Functions；公司构建定义继续保留。Core 的本地验收定义启用隔离 SQLite 及合成配置，Go Core 的生产配置由现有公司发布链提供。Functions 的组装入口保留 P1/P4 处理程序，并可按环境显式开启 P3 只读预览。P3 复用原 Core 授权和业务逻辑，接收请求体时执行原 2 MiB 限制。P2 保留独立后端和静态装配，正式同源挂载及完整运行依赖仍待验收。

ADR-024 defines the three targets and migration scope. The local Portal Nginx routes Core and Functions over an isolated network. The existing company build definition remains available. Local Core verification uses a synthetic configuration and isolated SQLite. Production configuration is supplied through the existing company release process. The Functions entry point retains the P1/P4 handlers and can explicitly enable P3 read-only preview per environment. P3 uses its original Core authorization and preview logic and enforces the existing 2 MiB limit as it receives the request body. P2 retains its backend and static asset assembly; its formal same-origin mount and full runtime dependencies await verification.

[详细迁移治理 / Migration governance](../governance/en-US/migration.md)

P2 交付候选使用独立的 Debian/Python 3.13 镜像，P1/P4 与按需启用的 P3 保持原 Alpine/Python 3.12 运行。公司模板绑定两个运行单元的能力待验证。 / The P2 candidate uses a separate Debian/Python 3.13 image. P1/P4 and opt-in P3 retain the Alpine/Python 3.12 runtime. Binding both units in the company template remains unverified. [Functions verification](FUNCTIONS_FOUR_DOMAIN_READINESS.md)
