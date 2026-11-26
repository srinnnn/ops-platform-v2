# 架构 / Architecture

三目标及迁移范围以 ADR-024 为准。Portal 的本地 Nginx 可用隔离网络的服务地址分别代理 Core 与 Functions；公司构建定义继续保留。Core 的本地验收定义启用隔离 SQLite 及合成配置，Go Core 的生产配置由现有公司发布链提供。Functions 继承 P1/P4 的共享运行入口。P2/P3 候选源码单独保全，统一运行与现有 Portal 入口接入仍需验收。

ADR-024 defines the three targets and migration scope. The local Portal Nginx routes Core and Functions over an isolated network. The existing company build definition remains available. Local Core verification uses a synthetic configuration and isolated SQLite. Production configuration is supplied through the existing company release process. Functions inherits the shared P1/P4 entry point. The P2/P3 candidate sources are preserved separately pending shared-runtime and Portal integration verification.

[详细迁移治理 / Migration governance](../governance/en-US/migration.md)
