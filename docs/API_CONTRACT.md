# 接口契约 / API contracts

| 接口与责任方 / Interface and owner | 版本化入口 / Versioned reference |
| --- | --- |
| Core HTTP、权限、审计与回执 / Core HTTP, permissions, audit and receipts | [生成的 OpenAPI / Generated OpenAPI](../backend/docs/openapi.json) · [执行信封 / Execution envelope](../backend/docs/execution-envelope.schema.json) |
| Portal 客户端 / Portal client | [Portal API](../frontend/docs/API_CONTRACT.md) |
| P2 Core 访问 / P2 Core access | [会话、品牌与 CSRF / Session, brand and CSRF](../functions/p2-image/backend/deployment/CORE_ACCESS.md) |
| P3 只读预览 / P3 read-only preview | [请求与响应 / Requests and responses](../functions/p3/docs/API_CONTRACT.md) |
| 业务域与本机核对 / Domains and local checks | [Functions 契约与边界 / Functions contracts and limits](../functions/docs/API_CONTRACT.md) |

同源入口按路径把请求转发到对应服务。受保护的服务端端点按员工会话、品牌和相应操作复核权限。如项目需要在 P4 使用 P3 的配置，须按批准的版本引用快照或任务，跨域交付还须验收对应契约和调用方。共享契约的变更触发三个目标的检查。

The same-origin entry routes requests by path. Protected server endpoints verify the employee session, brand and operation. Where a project needs P3 configuration in P4, use approved, versioned snapshots or task references. Cross-domain delivery requires validation of the contract and its consumer. Shared contract changes select all three verification targets.

专项标准的人工确认、原设备授权和按原任务读回要求见[历史原件 / Historical source](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/docs/API_CONTRACT.md)。公共入口不注册这些业务路由。

Project routes, manual confirmations and task-specific grants remain documented in the linked revision. The public entry point does not register those routes.

公共版本不登记项目预览，未登记请求返回 404。P3 只读预览的可选路由为 `/api/p3/v1/`。Functions 需显式配置开关、Core 和公共 Origin。启用后，原契约中的授权、CSRF、2 MiB 请求体和只读约束在共享入口生效。

Unregistered previews return 404. The optional P3 route uses `/api/p3/v1/`. Enable it with the Functions switch plus Core and public origins. The shared listener enforces the original authorization, CSRF, 2 MiB request limit and read-only preview semantics.

## 腾讯有数平台字典

管理中心复用既有字典入口，读取Core独立管理员平台字典；契约见 `backend/docs/API_CONTRACT.md` 的平台字典段落。平台公共元数据不依赖品牌/P1授权，不启用历史业务服务。当前版本覆盖授权可见的28个候选分析入口，分别保存页面标签、模型配置、官方参考与独立公告口径；出现次数不代表唯一字段数。未知属性为空，相关参考不自动绑定定义；模型编号与原始类型码不是物理列或取数API键。完整范围仍待核实。
