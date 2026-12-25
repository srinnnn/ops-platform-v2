---
document_id: OPS-P1-DATA-DOCS-DATABASE-MD
title: "数据库边界"
version: V1.0
status: DRAFT
created_at: 2026-11-05
updated_at: 2026-11-19
maintainer: "待用户指定（角色：ops-p1-data 文档维护负责人）"
applications: "ops-p1-data"
related_adrs: "见文档中心 ADR_INDEX.md"
---

# 数据库边界 / Storage boundaries

各域只通过批准的 API 使用其他服务的能力。项目工作区、受控文件和本机合成数据库分开核对。这里的开发配置不授予真实库访问、迁移或删除权限。

Use approved APIs across domain boundaries. Verify workspaces, controlled files and synthetic stores independently. Local configuration does not grant access to a live database or authorize migrations or deletion.

## P1 工作区与文件 / Workspaces and files

[日报工作区组件](../p1_platform/workspace.py)核对任务归属、员工、幂等键、请求摘要和修订。文件回执按原任务与类型保存。已有版本变化时拒绝覆盖。恢复时以 Core 已提交记录为准，核实业务结果后再补齐缺失产物。历史应用的租约、字典、原始材料和文件生命周期见[原工作区契约](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/functions/docs/DATABASE.md#L19)。

The workspace adapter checks ownership, request identity and revisions. Preserve file receipts and verify the original result before completing missing artifacts.

## P2 与 P3 / Assets and previews

P2 按登记范围管理本地工作台、素材文件和索引。启用 Core 授权不代表可以合并不同店铺的存储。公共 P3 只读预览不持久保存标准或任务。需要历史版本时，由相应项目依据已批准的快照或原任务引用读回，不得跨库查询。

P2 separates workbench data by registered scope. Public P3 previews persist no standards or tasks. Projects must retrieve the approved version through their own contracts.

## P4 本机任务与归档 / Local tasks and archives

[任务存储](../p4/platform.py)在指定目录创建 `tasks.sqlite`。任务表以 `owner` 和 `key` 的组合防重复。相同键的请求摘要不符时拒绝，更新须匹配 `revision`。未登记的工具不能通过本机请求创建或派发任务。

[归档台账](../p4/file_archive.py)用 `task_file_archive` 记录任务和输入、输出阶段，用 `task_archive_files` 记录对象、角色、大小、摘要、操作号、上传键和文件编号。旧台账缺少角色列时补齐，保留原操作号与文件编号。暂存时在事务内核实文件，传输确认后保存文件编号并清空对应暂存字节。两阶段均核实后归档才可标记为已验证。归档状态独立于业务结论。

新建本机库不再创建专项队列表。打开旧库保留原数据。不得从浏览器标记、日志或文件时间推断受信身份、任务归属、首次创建时间和执行成功。生产暂存的加密、期限及配额仍需按授权另验。

The synthetic task store checks owner, key, digest and revision. Preserve original IDs when opening earlier ledgers. Reconcile staged input and output files independently of any business result. Do not infer identity, creation time or completion from local markers.

专项示例、旧版实现及当时的验收范围见[历史原件 / Historical source](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/functions/docs/DATABASE.md)。历史结果不代表当前候选通过。 / Refer to the linked revision for project examples and test scope. Recheck the current candidate independently.
