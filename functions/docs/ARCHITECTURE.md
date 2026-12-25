---
document_id: OPS-P1-DATA-DOCS-ARCHITECTURE-MD
title: "应用架构与职责"
version: V1.1
status: DRAFT
created_at: 2026-11-05
updated_at: 2026-11-23
maintainer: "待用户指定（角色：ops-p1-data 文档维护负责人）"
applications: "ops-p1-data"
related_adrs: "见文档中心 ADR_INDEX.md"
---

# 应用架构与职责 / Architecture and ownership

各项目按需组合业务域。应用在服务端维护业务规则、输入模型、生命周期和结果。Core 管理身份与权限，提供任务、回执、审计和受控文件接口。Portal 展示授权入口与读回结果。浏览器登录态留在本人浏览器，项目插件只按批准范围采集、传输和报告进度。公共插件负责连接、登记、心跳和版本。

Projects consume the domains they need. Applications own business logic and results on the server. Core provides access control, task coordination, files and audit. Portal presents authorized operations. Project extensions collect and transfer authorized inputs without exporting login state.

## 运行边界 / Runtime boundaries

- [P1 网关](../p1_platform/gateway.py)按已登记的项目与应用隔离路由。公共库支持字典、任务、文件、报表周期、表格重算和指标读取。具体模板和数据源在项目分支维护。
- [P2 工作台](../p2-image/backend/deployment/CORE_ACCESS.md)保留独立运行环境与素材目录。核对实际运行的鉴权模式及静态装配，不能用本机账户代替 Core 会话。
- [P3](../p3/README.md)提供独立的本机入口。默认关闭的[组合入口](../functions_listener.py)在获准时将预览路径转交 P3，其他路径交给本机 P4 协调服务。两种预览入口均核对 Core 授权、来源、CSRF 和正文上限。公共版本没有登记项目计算，跨域引用须指向已获批的版本或原任务。
- [P4](../p4/README.md)保留通用任务、文件归档与服务端回执检查。公共工具清单为空。本机镜像单独启动协调服务，不装入项目工具、专项日报或预览计算。

P1 retains a scoped gateway and reusable data services. P2 runs independently. The local listener can route approved read-only requests to P3. Other routes go to the local P4 coordinator. The P4-only image has no project tools or preview handlers.

## 数据与恢复 / Data and recovery

日报、周报、月报的业务生命周期、指标/周期与校验独立归 P1，不能将日报汇总直接冒充周/月报。空值与缺失不得转零，金额/精度依确认数据契约，原始证据、来源、批次和 SHA256 需可追溯。P1 采集引擎与 P3 写入引擎独立。

原任务、执行和结果必须保持关联。出现中断时先从服务端读回已完成阶段。恢复写入前核对身份、租约、实际执行、回执和归档。结果不明保留原单，待证据完整后按授权恢复。执行成功、业务通过、文件归档及通知送达分别判断。

Retain source evidence, batch, digest and the authorized period. Daily, weekly and monthly metrics need their own definitions. Reconcile task ownership, leases, execution and archives before resuming. Treat missing values and uncertain outcomes explicitly.

## 技术分工 / Implementation ownership

本业务模块的后端工具服务统一采用 Python。具体 Python 运行版本、Web 框架和依赖由本模块实施目标卡确定，本 ADR 不强制 FastAPI 或统一框架。模块继续独立管理自身业务规则、任务生命周期、业务数据和数据库；通过版本化标准 API 使用 ops-core 的公共能力，不跨库访问。ops-core 唯一公共平台后端采用 Go；ops-portal 仅为统一前端，不新增 Portal 后端。详见 [ADR-019](https://github.com/srinnnn/ops-platform-docs/blob/main/05_DECISIONS/ADR/ADR-019.md)。

Python services use approved Core APIs. Go Core owns the common backend. Portal is the unified frontend. Do not access another domain's database.

专项示例、旧版实现及当时的验收范围见[历史原件 / Historical source](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/functions/docs/ARCHITECTURE.md)。历史结果不代表当前候选通过。 / Refer to the linked revision for project examples and test scope. Recheck the current candidate independently.
