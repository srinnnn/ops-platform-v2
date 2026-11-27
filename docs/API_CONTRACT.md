# 接口契约 / API contracts

| 接口与责任方 / Interface and owner | 版本化入口 / Versioned reference |
| --- | --- |
| Core HTTP、权限、审计与回执 / Core HTTP, permissions, audit and receipts | [生成的 OpenAPI / Generated OpenAPI](../backend/docs/openapi.json) · [执行信封 / Execution envelope](../backend/docs/execution-envelope.schema.json) |
| Portal 客户端 / Portal client | [Portal API](../frontend/docs/API_CONTRACT.md) |
| P2 Core 访问 / P2 Core access | [会话、品牌与 CSRF / Session, brand and CSRF](../functions/p2-image/backend/deployment/CORE_ACCESS.md) |
| P3 只读预览 / P3 read-only preview | [请求与响应 / Requests and responses](../functions/p3/docs/API_CONTRACT.md) |

同源入口按路径把请求转发到对应服务。受保护的服务端端点按员工会话、品牌和相应操作复核权限。P3 向 P4 提供配置快照或任务引用，跨域交付还须验收对应契约和调用方。共享契约的变更触发三个目标的检查。

The same-origin entry routes requests by path. Protected server endpoints verify the employee session, brand and operation. P3 supplies snapshots or task references to P4. Cross-domain delivery requires validation of the contract and its consumer. Shared contract changes select all three verification targets.

P3 可选路由为 `/api/p3/v1/`。Functions 需显式配置开关、Core 和公共 Origin。启用后，原契约中的授权、CSRF、2 MiB 请求体和只读约束在共享入口生效。

The optional P3 route uses `/api/p3/v1/`. Enable it with the Functions switch plus Core and public origins. The shared listener enforces the original authorization, CSRF, 2 MiB request limit and read-only preview semantics.

公司 Portal 候选提供 `/workbench/p2/` 和 `/api/p3/v1/`，未设置上游时返回 503。P2 只有静态 JS/CSS 由 Portal 直接提供，HTML 和业务请求仍由 P2 授权。现有会话、品牌、权限、Origin 与 CSRF 契约保持。 / The company Portal candidate adds `/workbench/p2/` and `/api/p3/v1/` and returns 503 for missing upstreams. Portal serves static JS/CSS while P2 authorizes HTML and business requests. Existing session, brand, permissions, Origin and CSRF contracts are preserved. [Portal verification](PORTAL_PRODUCTION_DELIVERY_READINESS.md)
