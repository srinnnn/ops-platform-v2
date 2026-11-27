# PORTAL_CORE_PROXY_FIX_V1

目标是恢复上海 SIT 入口的同源 Core API。旧镜像 1a8d501 在 Portal 返回固定 503。用户在 Portal 终端通过服务 DNS 的 8000 端口访问匿名 /api/core/v1/me，得到 Core 的 401 UNAUTHENTICATED。

范围为 Portal 反向代理及其公司构建验证。沿用 Core 鉴权和 UAC 回调契约。验收覆盖原始路径与查询、未登录响应、非 SIT 默认行为、滚动更新后的 DNS 解析，以及发布后的 SIT 域名和登录入口。线上结果单列在交付记录中。
