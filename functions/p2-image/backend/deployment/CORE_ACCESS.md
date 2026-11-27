# P2 工作台接入 Core

Core 模式复用同源 HTTPS 门户上的 `__Host-ops-core-session`。反向代理需要将 `/api/core/v1/*` 交给 Core，并将工作台请求交给 P2。Core 登录完成后回到公共入口首页，由门户再打开工作台。工作台仅向配置的 Core 上游传递 Core 会话 Cookie。

| 环境变量 | 配置值 |
| --- | --- |
| `P2_CORE_ORIGIN` | Core 服务上游 origin，HTTPS 或回环 HTTP。设置后启用 Core 模式 |
| `DAM_PUBLIC_ORIGIN` | 门户对外 HTTPS origin，与 Core PublicOrigin 一致 |
| `P2_CORE_BRAND_CODE` | 工作台已登记的品牌代码 |
| `P2_CORE_BRAND_ID` | 对应 Core 品牌 ID |
| `P2_CORE_APPLICATION_ID` | Core 中登记且对该品牌开放的 P2 应用 ID |
| `P2_CORE_READ_ACTION` | Core 中已登记的成员读取动作 |
| `P2_CORE_POST_ACTION` | 可选。仅授予可访问全部现有成员 POST 操作的人员，包括检索、导出及活动看板更新 |

Origin 不带路径和末尾斜杠。Core 模式与 `PORTAL_SSO_URL` 互斥。启用后工作台不读取本地账户和品牌授权文件，每次用 `/me` 与 `/me/permissions` 校验当前会话和精确作用域。品牌代码与 Core ID 由接入配置绑定。工作台入口需要带 `?brand=<品牌代码>`，后续请求沿用现有品牌上下文。

成员 POST 需要携带公共 origin 以及与 `__Host-ops-core-csrf` Cookie 一致的 `X-CSRF-Token`。V2 的 P2 前端候选已为八条获准的同源 POST 接入请求头，实际 Portal 入口及员工会话仍待联调。管理员页面、上传及跨品牌管理未开放。Core 会话退出由门户调用同源 Core 登出接口。独立运行和旧 Portal SSO 仍可按原配置使用。

The V2 P2 client attaches the matching CSRF header on the eight permitted same-origin member POST routes after confirming Core identity mode. Portal routing and the actual employee session require integration verification.

本次验证使用模拟 Core 响应。真实 UAC、门户路由、品牌动作配置和浏览器联调待验证。
