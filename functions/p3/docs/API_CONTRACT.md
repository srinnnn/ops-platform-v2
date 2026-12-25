# P3 只读预览契约 / Read-only preview contract

公共版本的[路由表](../api.py)为空。共享入口默认关闭。启用时必须同时配置 Core 和公共来源。`GET /api/p3/v1/health` 返回服务状态与是否配置授权校验，不能证明某个业务已接入。

An enabled listener requires both Core and public origins. Health indicates whether the authorizer is configured. The public build registers no project routes.

## 校验顺序 / Request checks

1. 未登记的路由或店铺返回 404。仅已登记的预览接受 POST，其他方法返回 405。
2. 缺少授权服务时返回 503。校验同源会话、CSRF 和对应店铺、P3、应用的查看权。未登录返回 401，缺少权限返回 403。权限查询只转交会话，不跟随重定向。
3. 在读取正文前检查 JSON 类型、编码、长度和 2 MiB 上限。拒绝无长度、重复字段、非有限数字与长度不符的正文。
4. 成功响应包含来源、店铺、应用、写入次数和预览摘要。如有标准快照，另核对快照摘要。响应不缓存。摘要不能作为审批、发布或复查通过的证明。

Unknown scopes return 404 before authorization or body reads. A registered handler requires POST, a same-origin session, CSRF and an exact P3 view grant. JSON must have a declared length at most 2 MiB. Previews are read-only. Digests do not confer approval.

[原项目版本与审批要求 / Prior project and approval contracts](https://github.com/srinnnn/ops-platform-v2/blob/bf8927f8fe72a16fd1b1b549c8dee833def3c327/functions/p3/docs/API_CONTRACT.md)留在原版本。跨模块使用已批准的版本或任务引用，禁止用最新配置替换历史依据。
