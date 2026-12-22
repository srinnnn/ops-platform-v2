# 架构 / Architecture

ToryBurch 渠道周报沿用员工工作台、中台任务和统一浏览器插件。插件在各自来源内请求中台、有数和内嵌报表，无页面自动操作。Core 负责身份、授权、平台字典只读投影、工作区、文件和审计。P1 负责单周校验、品牌分类、试算和两份可刷新 Excel。复用现有表结构，未迁移数据。详见 [P1 说明](../functions/README.md#toryburch-weekly)。

三目标及迁移范围以 ADR-024 为准。Portal 的本地 Nginx 可用隔离网络的服务地址分别代理 Core 与 Functions；公司构建定义继续保留。Core 的本地验收定义启用隔离 SQLite 及合成配置，Go Core 的生产配置由现有公司发布链提供。Functions 的组装入口保留 P1/P4 处理程序，并可按环境显式开启 P3 只读预览。P3 复用原 Core 授权和业务逻辑，接收请求体时执行原 2 MiB 限制。P2 保留独立后端和静态装配，正式同源挂载及完整运行依赖仍待验收。

ADR-024 defines the three targets and migration scope. The local Portal Nginx routes Core and Functions over an isolated network. The existing company build definition remains available. Local Core verification uses a synthetic configuration and isolated SQLite. Production configuration is supplied through the existing company release process. The Functions entry point retains the P1/P4 handlers and can explicitly enable P3 read-only preview per environment. P3 uses its original Core authorization and preview logic and enforces the existing 2 MiB limit as it receives the request body. P2 retains its backend and static asset assembly; its formal same-origin mount and full runtime dependencies await verification.

[详细迁移治理 / Migration governance](../governance/en-US/migration.md)
