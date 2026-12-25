---
document_id: OPS-PORTAL-DOCS-DATABASE-MD
title: "数据库边界"
version: V0.1
status: REVIEW
created_at: 2026-11-09
updated_at: 2026-11-12
maintainer: "项目负责人实名待核实"
applications: ops-portal
related_adrs: "ADR-019 APPROVED；总体架构以文档中心为准"
---

# 数据边界

星系主题版本没有数据库、迁移或持久状态变更。品牌搜索与图表汇总均在当前页面内存中完成。

工作总览派发搜索将关键词提交给 Core，关键词和游标仅保留在当前页面内存。

全部品牌工作台的授权应用分组来自 Core 只读接口，仅保留在当前页面内存。

审计页改为读取 Core 汇总，Portal 仅在界面内存中保留当前结果及 Cursor。数据不写入浏览器存储，Portal 无数据库变更。

NONE_FRONTEND_NO_DIRECT_DATABASE。Portal无业务数据库、DDL或迁移，无浏览器持有数据库/数仓凭据。

Core/P1-P4分别持有各自数据。浏览器在内存中保存非敏感表单与展示状态。OperationGuard 在当前员工的标签页 sessionStorage 保存原 Idempotency-Key、操作类型、锁状态及必要的对象标识、作用域和版本，以支持刷新后核验。品牌切换清除旧应用和权限，退出清除身份。Cookie 由服务端管理。标签页记录不含身份凭据、完整请求或文件内容。

V1 收尾夹具以固定 Core 源码启动独立内存 SQLite，合成 OIDC 和 MemoryVault 仅在本次进程内使用。文件由 Core 本地适配器写入本次运行目录。Portal 无数据库结构变化。MySQL、PostgreSQL、真实 NAS 和数仓均未连接。

未完成操作的恢复记录须按员工、品牌和应用隔离，下载申请还须绑定任务与文件。状态不明时使用原幂等键核验，不重复创建。[旧版工作区存储说明](https://github.com/srinnnn/ops-platform-v2/blob/c12357f26c3d43b2e4ee5d71b54137bbc8dff650/frontend/docs/DATABASE.md#L31)仅用于追溯。

跨电脑复查确认页仅在需要完成公司登录时，把公开挑战和任务引用保留在本标签页 sessionStorage，最长三分钟。登录返回页面消费并清除该记录。执行凭据和挑战的私密验证值不进入 Portal 存储。
