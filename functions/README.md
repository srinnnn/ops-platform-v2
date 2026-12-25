---
document_id: OPS-P1-DATA-README-MD
title: "ops-p1-data"
version: V1.1
status: DRAFT
created_at: 2026-11-05
updated_at: 2026-11-17
maintainer: "待用户指定（角色：ops-p1-data 文档维护负责人）"
applications: "ops-p1-data"
related_adrs: "见文档中心 ADR_INDEX.md"
---

# 中台 V2.0 Functions / Ops Platform V2.0 Functions

公共中台与浏览器插件按基础版本交付。各项目在独立分支按需调用 P1–P4。公共服务不内置店铺、业务规则或专属页面。项目接入、环境、授权、版本和验收范围分别核实。

The base release covers the platform and the public browser extension. Projects consume only the domains they need. Verify each project's version, scope and evidence independently.

| 业务域 / Domain | 当前能力与范围 / Scope |
| --- | --- |
| [P1 数据](p1_platform/) | 独立网关、授权、字段字典、任务与文件、周期、表格重算和指标。[路由示例](config/p1-routes.example.json)仅说明配置。 / Separate gateway, scoped files, reporting periods, recalculation and metrics. The sample does not enable a reporting application. |
| [P2 素材](p2-image/backend/deployment/CORE_ACCESS.md) | 保留独立服务和静态装配。Core 模式逐次核实员工和动作，成员写入受同源及 CSRF 保护。 / Independent runtime and assets. Check scoped access and same-origin CSRF protection in Core mode. |
| [P3 配置](p3/README.md) | 只读预览默认关闭。未登记的项目或路由返回 404。 / Shared preview is opt-in. No project routes are registered. |
| [P4 复查](p4/README.md) | 合成环境验证本人原单、权限、受控文件与回执。没有登记工具，不能创建或派发业务任务。 / Local verification covers original tasks, access and archives. No business execution targets are registered. |

[本机验证与离线构建](docs/V2_LOCAL_VERIFICATION.md)将本次源码检查与原版回放分开记录。旧的应用清单、运行配置和数据库不能直接用于公共候选。原版可复查，不代表当前环境允许启用。

Use the [local guide](docs/V2_LOCAL_VERIFICATION.md) to separate current checks from historical replay. Earlier configurations, authorization and test results do not carry over.

## 开发与验收 / Development and acceptance

[职责 / Architecture](docs/ARCHITECTURE.md) · [接口 / API](docs/API_CONTRACT.md) · [数据库 / Storage](docs/DATABASE.md) · [开发 / Development](docs/DEVELOPMENT.md) · [变更 / Changes](docs/CHANGELOG.md)

按[仓库规则](../AGENTS.md)和[中台治理](../docs/CORE-GOVERNANCE.md)明确项目、负责人、接口版本和验收回执。复用已发布 SDK 前先核实适用范围。确有公共缺口时说明现有接口为何无法满足，逐项获钱陈批准后才可开发。

Verify the owner, authorized scope, interface version and receipts. Each public SDK change requires evidence that the available interfaces cannot meet the need and prior approval from Qian Chen.

[原仓登记与项目实例 / Source records and examples](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/functions/README.md) · [原试点配置 / Historical pilot settings](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/functions/docs/SIT_FIRST_PILOTS.md) · [旧组合构建与实测范围 / Earlier build and test scope](https://github.com/srinnnn/ops-platform-v2/blob/7cb5276b7ccb335e95204a676e12ec134943dd4c/functions/README.md)
