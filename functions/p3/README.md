# P3 只读预览

本地候选提供 BAPE 基础售价调整、单品直降和 ANF/HCO 新品排序的差异预览。P3 根据员工有权查看的品牌、已整理的数据和本次提供的业务快照计算结果。共用 Functions 入口支持显式启用预览。Portal 路由和上海 SIT 的部署仍待验证。接口详情及可用样例见 [P3 只读预览 V1](docs/API_CONTRACT.md)。

[AAPE 与 BAPE 活动配置](docs/API_CONTRACT.md#promotion-local)在原工作台提供模板、预览和待核对文件。未接入采集时按表内资料核对。BAPE 可由 Chrome 插件与中台按授权读取商品状态，使用 Core 工作区保存进度。执行及 P4 独立复查仅在[隔离回归](workbook_tests/test_isolated_promotions.py)启用。运行配置不能启用商家写入。测试样例见 [普通券和阶梯券](tests/test_promotion_preview.py)及[折扣专区](tests/test_sale_preview.py)。

先用 BAPE 工作台下载的三种标准表测试。[标准表回归](workbook_tests/test_promotion_workbook.py)覆盖普通券两种渠道、阶梯券金额与件数两种门槛、折扣专区的标签、售价和导航。业务原表到位后，在 P3 将原表字段映射到同一套规则，保留原行号，对照标准表核对结果。AAPE 等 BAPE 测试完成后单独开通。

[原版导入表验证](workbook_tests/test_merchant_templates.py)和[浏览器联调](../../tests/promotion_browser/test_promotions.py)可通过测试进程的 `BAPE_EMPTY_TEMPLATES` 指向已核实的两份本地空模板所在目录，文件名为 `promotion-item-import.xlsx` 与 `goods_template_edit_spu.xlsx`。原件保留在本机。未提供原件时，原版表格专项用例跳过，常规浏览器测试只验证合成模板。已指定目录但缺失、错用或换版的模板会阻止测试继续。

## 独立运行 / Standalone runtime

调价、排序与规则单测使用 Python 3.12 标准库。优惠活动表格功能需要 [Functions 共用依赖](../requirements-ci.txt)中的 openpyxl 和 defusedxml。其[回归用例](workbook_tests)随 `p1-p4` 检查运行。以下命令在 `functions` 目录执行。

Use Python 3.12 from `functions`. The workbook path needs openpyxl and defusedxml from the shared environment, with regression tests in the existing `p1-p4` suite.

```powershell
py -3.12 -m unittest discover -s p3/tests -v
py -3.12 -m p3 --port 8733
```

本地命令仅监听 `127.0.0.1`，健康检查路径为 `/api/p3/v1/health`。本地启动默认关闭员工预览请求。通过测试中的合成 Core 权限回执执行两条预览正向链路和错品牌拒绝。

The standalone WSGI command listens on `127.0.0.1` and exposes `/api/p3/v1/health`. Employee previews require authorization configuration. The suite exercises both preview paths and a brand denial with synthetic permissions.

## 共用入口 / Shared listener

共用 Functions 入口默认对 `/api/p3/v1` 及其子路径返回 404。获准的环境需显式设定 `OPS_FUNCTIONS_P3_PREVIEW=1`，并同时配置 `OPS_P3_CORE_ORIGIN` 和 `OPS_P3_PUBLIC_ORIGIN`。部署 Origin 使用 HTTPS。许可配置缺失或无效时，显式启用会使入口启动报错。

The shared Functions listener returns 404 for `/api/p3/v1` and its subpaths by default. An approved environment can set `OPS_FUNCTIONS_P3_PREVIEW=1` and configure both `OPS_P3_CORE_ORIGIN` and `OPS_P3_PUBLIC_ORIGIN`. Use HTTPS for deployed origins. Explicit enablement fails at startup if authorization configuration is incomplete or invalid.

两个入口沿用同一套 P3 权限和预览逻辑。员工请求须满足同源与 CSRF 校验。授权适配器只向固定 Core 权限和工作台入口端点转发员工会话。JSON 请求须声明 `Content-Length`，上限 2 MiB。根据 ADR-022，转发前需核对相应 Core 应用注册、品牌开通、本人授权和同源联调。优惠活动额外核对执行、上传与下载权限。

Both entry points use the same P3 authorization and preview logic. Employee requests must pass same-origin and CSRF checks. The authorizer sends the employee session to the configured Core permission and task entry endpoints. JSON requests require `Content-Length` and are limited to 2 MiB. Under ADR-022, verify Core registrations, brand enablement, required employee grants and same-origin integration before enabling Portal forwarding.

预览仅用单次请求的内存数据。后续如需保留原表、快照文件、任务或结果，需接入 ADR-023 的 Core 持久化。

Previews use in-memory request data. Persistence of original sheets, snapshots, tasks or results requires the Core boundary defined in ADR-023.
