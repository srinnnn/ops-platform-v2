# 接口契约 / API contracts

| 接口与责任方 / Interface and owner | 版本化入口 / Versioned reference |
| --- | --- |
| Core HTTP、权限、审计与回执 / Core HTTP, permissions, audit and receipts | [生成的 OpenAPI / Generated OpenAPI](../backend/docs/openapi.json) · [执行信封 / Execution envelope](../backend/docs/execution-envelope.schema.json) |
| Portal 客户端 / Portal client | [Portal API](../frontend/docs/API_CONTRACT.md) |
| P2 Core 访问 / P2 Core access | [会话、品牌与 CSRF / Session, brand and CSRF](../functions/p2-image/backend/deployment/CORE_ACCESS.md) |
| P3 只读预览 / P3 read-only preview | [请求与响应 / Requests and responses](../functions/p3/docs/API_CONTRACT.md) |

同源入口按路径把请求转发到对应服务。受保护的服务端端点按员工会话、品牌和相应操作复核权限。P3 向 P4 提供配置快照或任务引用，跨域交付还须验收对应契约和调用方。共享契约的变更触发三个目标的检查。

The same-origin entry routes requests by path. Protected server endpoints verify the employee session, brand and operation. P3 supplies snapshots or task references to P4. Cross-domain delivery requires validation of the contract and its consumer. Shared contract changes select all three verification targets.
