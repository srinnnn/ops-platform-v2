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

RAPIDO 中台候选用 `rapido_activity` 在工作台链接中定位场次。确认版本和复查历史从服务端读取，切换员工不沿用原输入。Portal 不新增数据库。

星系主题版本没有数据库、迁移或持久状态变更。品牌搜索与图表汇总均在当前页面内存中完成。

工作总览派发搜索将关键词提交给 Core，关键词和游标仅保留在当前页面内存。

全部品牌工作台的授权应用分组来自 Core 只读接口，仅保留在当前页面内存。

审计页改为读取 Core 汇总，Portal 仅在界面内存中保留当前结果及 Cursor。数据不写入浏览器存储，Portal 无数据库变更。

NONE_FRONTEND_NO_DIRECT_DATABASE。Portal无业务数据库、DDL或迁移，无浏览器持有数据库/数仓凭据。

Core/P1-P4分别持有各自数据。浏览器在内存中保存非敏感表单与展示状态。OperationGuard 在当前员工的标签页 sessionStorage 保存原 Idempotency-Key、操作类型、锁状态及必要的对象标识、作用域和版本，以支持刷新后核验。品牌切换清除旧应用和权限，退出清除身份。Cookie 由服务端管理。标签页记录不含身份凭据、完整请求或文件内容。

V1 收尾夹具以固定 Core 源码启动独立内存 SQLite，合成 OIDC 和 MemoryVault 仅在本次进程内使用。文件由 Core 本地适配器写入本次运行目录。Portal 无数据库结构变化。MySQL、PostgreSQL、真实 NAS 和数仓均未连接。

碧柔复查在 localStorage 保存未完成上传的幂等键、任务标识和原表摘要，以及未确认的确认请求，按员工、品牌和应用隔离。文件下载申请的幂等键另外绑定任务及文件。服务确认后清除对应的待恢复记录。关闭标签页后可从员工任务列表重新进入业务任务。文件字节只随请求发送。旧的待创建记录继续按原键恢复。

跨电脑复查确认页仅在需要完成公司登录时，把公开挑战和任务引用保留在本标签页 sessionStorage，最长三分钟。登录返回页面消费并清除该记录。执行凭据和挑战的私密验证值不进入 Portal 存储。
