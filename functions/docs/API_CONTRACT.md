---
document_id: OPS-P1-DATA-DOCS-API-CONTRACT-MD
title: "API 契约状态"
version: V1.1
status: DRAFT
created_at: 2026-11-05
updated_at: 2026-11-23
maintainer: "待用户指定（角色：ops-p1-data 文档维护负责人）"
applications: "ops-p1-data"
related_adrs: "见文档中心 ADR_INDEX.md"
---

# API 契约 / API contracts

本页说明仓内实现。路由存在不表明已部署或获准调用。访问权限、版本兼容和实际结果以相应环境的同版回执为准。

These contracts describe source behavior. Check the candidate, authorization and receipts in the target environment separately.

## P1 网关、工作区与指标 / Gateway, workspace and metrics

- [独立网关](../p1_platform/gateway.py)校验公共 Host，只向配置的上游转发。按 `/p1/{brand_id}/{application_id}/` 选择已登记范围，未知范围返回 404。静态读取先验查看权限。业务服务另验调用人、操作与任务归属。浏览器不能指定上游或覆盖服务端确认的身份。
- [工作区](../p1_platform/workspace.py)按原任务、员工、幂等键和请求摘要核实创建结果。核对修订号后更新。恢复时读取已提交文件，禁止用新任务掩盖原写入结果未知。计算耗时与交付耗时分别核对。
- [任务指标](../p1_platform/task_metrics.py)使用 `GET /api/p1/v1/task-metrics/summary`。网关只接受各一次的 `brand_id` 和 `application_id`，必须匹配配置范围和登记路由。服务端单独核对只读凭据。缺失或来源不完整时不得推算为零。

The gateway fixes the upstream and scope. Workers verify action and ownership. Reconcile original task and file receipts before recovery. Metrics have their own read grant and require a registered scope.

## P2 工作台 / Asset workbench

[Core 模式](../p2-image/backend/deployment/CORE_ACCESS.md)逐次调用本人及权限接口，核对项目、应用和操作。成员 POST 另验公共 Origin 及匹配的 CSRF 凭据。本地目录不能替代平台开通与成员授权。验证拒绝时须核对文件和状态未变。

In Core mode, check the current session and exact action. Member POST requests require matching origin and CSRF credentials. Verify that denied requests leave files and state unchanged.

## P3 预览 / Read-only preview

遵循[预览契约](../p3/docs/API_CONTRACT.md)。默认关闭，启用后用 `GET /api/p3/v1/health` 核实授权配置。公共登记为空，未知路由返回 404。测试登记的处理器仍须核对查看授权、同源、会话、CSRF、JSON 声明长度和 2 MiB 上限。预览不保存版本、不创建任务，不代表已批准发布。

The shared preview is opt-in. Health is independent of project enrollment. A preview digest does not authorize a change or establish business success.

## P4 本机任务 / Local review tasks

[协调服务](../p4/platform.py)只接受本机合成配置，使用 `X-P4-Identity` 选择合成身份。只向回环 Core 查询身份与权限。依赖不可用与身份或权限拒绝须分开记录。

| 操作 / Request | 约束 / Behavior |
| --- | --- |
| `GET /api/p4/v1/tasks/{tid}` | 未找到返回 404。已有任务必须匹配员工本人及原品牌、P4、应用的查看权限，否则拒绝。已登记归档时附带 `file_archive`。 / Enforce ownership and the exact view grant. Include archive status when present. |
| `POST /api/p4/v1/tasks` | 请求模型限定工具、品牌、店铺、应用、标准摘要和操作，要求 `Idempotency-Key`。公共工具表为空，未登记工具返回 422，不建单。 / No tool is enrolled. An unknown tool cannot create a task. |
| `POST /api/p4/v1/tasks/{tid}/dispatch` | 任务缺失返回 404，未登记工具返回 422，不触发执行。旧数据和授权均不能启用工具。 / Missing tasks and unenrolled tools cannot dispatch. |

[归档](../p4/file_archive.py)区分原始输入与产物。使用[服务端文件传输](../p4/core_service_files.py)时，工作负载按范围换取任务凭据。写入沿用同一操作号，核实已提交回执、作用域、大小与摘要。指定的未找到回执只允许按原操作号恢复，不能据此推定原写入已停止。服务端停止确认须匹配任务、执行及证明摘要。组件存在不能证明项目已启用签名或已停止执行。

Reconcile staged inputs and outputs with scoped, committed receipts. A missing receipt does not rule out a pending upload. Keep the original operation ID. Verify task, execution and digest on a stop acknowledgement.

## 项目接入和原单恢复 / Project integration and recovery

专项应核对原始输入、本人授权、应用和店铺、任务、设备、租约、活动和文件。恢复前确认原执行、外部操作与在途写入。结果未知先只读核实，不清除待处理标记，不重复采集或写入。能安全续跑时继续原任务。需要新单时另获授权。业务结论由中台基于原始输入重算，执行结束、回传和归档分别核验。

Verify the original scope, inputs, lease and outstanding operations. Reconcile uncertain outcomes read-only. Resume the original task when safe. A replacement needs separate authorization. The server determines business results independently of execution and file transfer.

[项目路由、归档和租约 / Earlier routes, archives and leases](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/functions/docs/API_CONTRACT.md#L15-L103) · [执行协议有限冻结 / Limited execution envelope freeze](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/functions/docs/API_CONTRACT.md#L105-L118) · [原单、停止证明、复核与确认 / Original tasks, stop evidence and confirmations](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/functions/docs/API_CONTRACT.md#L120-L244)

当前仅按适用版本使用[执行信封](../../backend/docs/execution-envelope.schema.json)。原 `1.1-draft.1` 仅有限冻结已确认的字段、类型、条件和 `payload_ref` 结构，不授予完整运行契约、真实身份、外部访问、租约、数据库或发布权限。

The earlier freeze covers the approved envelope structure only. Runtime behavior, identity, access and deployment require separate evidence and authorization.
