# P3 只读预览

本地候选提供 BAPE 基础售价调整、单品直降和 ANF/HCO 新品排序的差异预览。P3 根据员工有权查看的品牌、已整理的数据和本次提供的业务快照计算结果。共用 Functions 入口支持显式启用预览。Portal 路由和上海 SIT 的部署仍待验证。接口详情及可用样例见 [P3 只读预览 V1](docs/API_CONTRACT.md)。

另有 [AAPE 与 BAPE 活动配置预演](docs/API_CONTRACT.md#promotion-local)，只接受本地规范化数据。它没有 HTTP 路由，启用共享入口也不会开放活动操作。测试样例见 [普通券和阶梯券](tests/test_promotion_preview.py)及[折扣专区](tests/test_sale_preview.py)。

## 独立运行 / Standalone runtime

在 `functions` 目录使用 Python 3.12 标准库。 / Run from `functions` with the Python 3.12 standard library.

```powershell
py -3.12 -m unittest discover -s p3/tests -v
py -3.12 -m p3 --port 8733
```

本地命令仅监听 `127.0.0.1`，健康检查路径为 `/api/p3/v1/health`。本地启动默认关闭员工预览请求。通过测试中的合成 Core 权限回执执行两条预览正向链路和错品牌拒绝。

The standalone WSGI command listens on `127.0.0.1` and exposes `/api/p3/v1/health`. Employee previews require authorization configuration. The suite exercises both preview paths and a brand denial with synthetic permissions.

## 共用入口 / Shared listener

共用 Functions 入口默认对 `/api/p3/v1` 及其子路径返回 404。获准的环境需显式设定 `OPS_FUNCTIONS_P3_PREVIEW=1`，并同时配置 `OPS_P3_CORE_ORIGIN` 和 `OPS_P3_PUBLIC_ORIGIN`。部署 Origin 使用 HTTPS。许可配置缺失或无效时，显式启用会使入口启动报错。

The shared Functions listener returns 404 for `/api/p3/v1` and its subpaths by default. An approved environment can set `OPS_FUNCTIONS_P3_PREVIEW=1` and configure both `OPS_P3_CORE_ORIGIN` and `OPS_P3_PUBLIC_ORIGIN`. Use HTTPS for deployed origins. Explicit enablement fails at startup if authorization configuration is incomplete or invalid.

两个入口沿用同一套 P3 权限和预览逻辑。员工请求须满足同源与 CSRF 校验。授权适配器只向固定 Core 权限端点转发员工会话。JSON 请求须声明 `Content-Length`，上限 2 MiB。根据 ADR-022，Portal 转发 `/api/p3/v1` 前需核对两项 Core 应用注册、品牌开通、员工 `view` 权限和同源联调。

Both entry points use the same P3 authorization and preview logic. Employee requests must pass same-origin and CSRF checks. The authorizer sends the employee session to the configured Core permission endpoint. JSON requests require `Content-Length` and are limited to 2 MiB. Under ADR-022, verify both Core application registrations, brand enablement, employee `view` grants and same-origin integration before enabling Portal forwarding.

预览仅用单次请求的内存数据。后续如需保留原表、快照文件、任务或结果，需接入 ADR-023 的 Core 持久化。

Previews use in-memory request data. Persistence of original sheets, snapshots, tasks or results requires the Core boundary defined in ADR-023.
