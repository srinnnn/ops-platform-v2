---
document_id: OPS-PLATFORM-V2-MIGRATION
version: 1.0
---

# V2.0 迁移与架构

<a id="architecture"></a>

## 架构与契约

Portal Shell 和 Runtime Remote 由 Frontend 承载。Backend 提供 Go Core 公共能力。Functions 同时承载 P1–P4 的 Python 服务端功能。模块的业务所有者、授权和存储边界按 ADR-024、ADR-020 和 ADR-023 保留。P4 通过批准的接口引用 P3 快照或任务记录。员工侧工具仍是受控客户端制品。

<a id="source-provenance"></a>

## 来源与候选

[来源清单](../source-refs.json) 中的主线、候选及在评 PR 是不同的迁移输入。选择有效路径前对比已发布入口和实际依赖。保留原始 SHA 和作者。导入 Git 引用和二进制前审查敏感对象与访问范围。候选制品必须能够追溯到固定源码和实际构建证据。

<a id="delivery"></a>

## 交付与回退

根据实际依赖独立触发三个部署目标的检查。共享契约变更验证其下游。保留原有环境的已验证部署版本及回退步骤。生产和公司 GitLab 仍按现有单向交付与审批流程执行。

当前尚在本地迁移。GitHub 分支保护接口返回 HTTP 403，目标 `main` 通过 API 回读为未受保护。PR 流程必须由团队执行，等待账号具备私有仓保护能力。
