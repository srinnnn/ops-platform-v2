---
document_id: OPS-P1-DATA-DOCS-DEVELOPMENT-MD
title: "开发流程"
version: V1.1
status: DRAFT
created_at: 2026-11-05
updated_at: 2026-11-17
maintainer: "待用户指定（角色：ops-p1-data 文档维护负责人）"
applications: "ops-p1-data"
related_adrs: "见文档中心 ADR_INDEX.md"
---

# 开发流程 / Development

先读[仓库规则](../../AGENTS.md)、[业务域分工](ARCHITECTURE.md)和[接口契约](API_CONTRACT.md)，核实任务所属项目、分支、授权及预期结果。项目在自己的长期分支维护 Agent、任务记录和 Markdown。能复用已发布 SDK 的，由项目实现。组合调用或配置仍无法满足时，先给出现有接口、实测结果、缺口、影响和恢复办法，按[逐项审批要求](../../docs/SDK-GOVERNANCE-PLAN.md#approval)办理。钱陈批准前仅核实和规划。

Confirm ownership, scope and acceptance criteria before development. Use existing SDKs from the project's own branch. If they cannot meet the requirement, document the observed gap and alternatives. Obtain Qian Chen’s approval for each change to a public SDK before development.

## 定向核验 / Focused checks

本机使用 [V2 验证入口](V2_LOCAL_VERIFICATION.md)。在独立临时目录使用合成身份和样本。不要把测试凭据、真实员工资料或公司配置带入仓库。

| 范围 / Scope | 核对内容 / Checks |
| --- | --- |
| P1 | 检查网关授权、字典、报表周期、公式重算、工作区归属和指标不完整时的显示。 / Cover routing, dictionaries, periods, recalculation, ownership and incomplete metrics. |
| P2 | 分开验证装配、同源会话、查看与写入权限、CSRF 拒绝后状态不变、项目数据隔离。 / Check assembly, session, grants, CSRF denial without mutation and isolated storage. |
| P3 | 验证默认关闭、缺少配置启动失败、未知路由拒绝和合成登记的只读行为。 / Verify opt-in, missing configuration, unknown routes and read-only synthetic handlers. |
| P4 | 核对健康探针、原任务归属、错人拒绝、未登记不能派发、文件大小和摘要、已提交回执和停止证明。 / Verify health, ownership, denial, no dispatch for unregistered tools, file integrity, committed receipts and stop evidence. |

## 恢复与验收 / Recovery and acceptance

1. 保存原任务、执行、操作号和输入摘要。中断后先读回服务端状态，确认租约、在途写入、外部操作及实际结果。安全时续跑原任务，不确定时保持待确认。
2. 对已授权的项目验证重复提交、跨店错单、断线、回包丢失、原文件校验失败与撤权。逐件核对输入和归档，调用成功不能替代业务结果。
3. 按[整批验收范围](../../docs/CORE-GOVERNANCE.md)实测当前项目、中台、公共插件及全部登记范围。固定版本、实际命令、执行结果及原始回执。历史回放、单元测试、实际业务验收、独立复审和发布分别留证。

Preserve original identifiers. Reconcile leases, in-flight writes and external actions before resuming. Verify denials, duplicates and recovery. Focused tests and historical replay do not replace full candidate checks, independent review or authorized business acceptance.

## 旧版构建和专项验证 / Historical builds and project tests

[旧镜像及联调目录](https://github.com/srinnnn/ops-platform-v2/tree/c12357f26c3d43b2e4ee5d71b54137bbc8dff650/functions)、[原脚本、样例和构建补丁](https://github.com/srinnnn/ops-platform-v2/tree/c12357f26c3d43b2e4ee5d71b54137bbc8dff650/functions/delivery/p4)、[原试点 / Original pilot](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/functions/docs/SIT_FIRST_PILOTS.md)及[原开发说明 / Earlier procedures](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/functions/docs/DEVELOPMENT.md)仅供追溯。旧脚本不再用于当前验收。公司构建、配置、签名者发放、真实数据操作、SIT 与发布均须分别获授权。

The earlier recipes, smoke scripts and rollout instructions are retained only for traceability. Corporate builds, credentials, live data, SIT and release require separate authorization.
