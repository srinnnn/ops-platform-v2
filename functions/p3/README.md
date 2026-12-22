# P3 只读预览与复查标准

[RAPIDO 中台候选](docs/API_CONTRACT.md#rapido-platform)由已登记的 P4 试点服务单独挂载。配置工作台按场次预览 Excel 或手工输入，本人确认后保存版本供 P4 复查。原只读预览、本机文件和模拟模式保留。未部署，不修改商家配置。

The enrolled P4 pilot mounts separate RAPIDO routes for employee-confirmed promotion standards. Existing preview, local file and simulation modes remain available. The candidate does not change merchant settings.

本地候选提供 BAPE 基础售价调整和单品直降、ANF/HCO 新品排序的差异预览，以及 RAPIDO 常规促销标准草稿。接口详情及合成样例见 [P3 只读预览 V1](docs/API_CONTRACT.md)。

RAPIDO 原只读预览按档期、满减或满件折阶梯、参与货号生成 `rapido-promotion-v1` 草稿。`standard_sha256` 标识规范化后的草稿内容，`preview_sha256` 覆盖本次预览响应中除自身外的字段。两者均不代表运营批准。该接口不保存草稿、不读写商家后台，也不向 P4 提交复查任务。

[本机文件模式](docs/API_CONTRACT.md#rapido-standard)由启动方指定获准场次。每场使用独立模板，按定稿填写品牌、档期、优惠和商品范围。本人在原工作台预览并确认后，P4 可沿用该场版本，无需重复填写。原双品牌确认记录仍可读。仅本机使用，未开放线上审批或商家写入。

仅在本地工作台通过 `WORKSTATION_RAPIDO_CORE_FIXTURE` 指定 Core 测试程序时，可用合成员工和模拟商城[确认版本、模拟配置并按版本复查](docs/API_CONTRACT.md#rapido-simulation)。版本和历史仅在本次服务运行期间保留。以下独立服务和共用入口均不提供这些操作。

## 独立运行 / Standalone runtime

在 `functions` 目录使用 Python 3.12 标准库。 / Run from `functions` with the Python 3.12 standard library.

```powershell
py -3.12 -m unittest discover -s p3/tests -v
py -3.12 -m p3 --port 8733
```

本地命令仅监听 `127.0.0.1`，健康检查路径为 `/api/p3/v1/health`。本地启动默认关闭员工预览请求。测试使用合成 Core 权限回执，核对三个入口的预览结果及跨品牌拒绝。

The standalone WSGI command listens on `127.0.0.1` and exposes `/api/p3/v1/health`. Employee previews require authorization configuration. Tests exercise all three routes with synthetic grants and cross-brand denials.

## 共用入口 / Shared listener

共用 Functions 入口默认对 `/api/p3/v1` 及其子路径返回 404。获准的环境需显式设定 `OPS_FUNCTIONS_P3_PREVIEW=1`，并同时配置 `OPS_P3_CORE_ORIGIN` 和 `OPS_P3_PUBLIC_ORIGIN`。部署 Origin 使用 HTTPS。许可配置缺失或无效时，显式启用会使入口启动报错。

The shared Functions listener returns 404 for `/api/p3/v1` and its subpaths by default. An approved environment can set `OPS_FUNCTIONS_P3_PREVIEW=1` and configure both `OPS_P3_CORE_ORIGIN` and `OPS_P3_PUBLIC_ORIGIN`. Use HTTPS for deployed origins. Explicit enablement fails at startup if authorization configuration is incomplete or invalid.

两个入口沿用同一套 P3 权限和预览逻辑。员工请求须满足同源与 CSRF 校验。授权适配器只向固定 Core 权限端点转发员工会话。JSON 请求须声明 `Content-Length`，上限 2 MiB。根据 ADR-022，按目标品牌逐项核对 Core 应用登记、品牌开通、员工 `view` 权限和 Portal 同源转发。

RAPIDO 实际接入还需在获准环境验证 `p3-rapido-promotion` 的 P3 权限查询可达、员工有对应品牌和应用的查看权、配置工作台可访问该入口。现有 P4 复查权限不能用于此预览。合成回执仅供本地验证，上海 SIT 尚未验收。

Both entry points require a same-origin session, CSRF validation and a JSON body of at most 2 MiB with `Content-Length`. Under ADR-022, check the targeted Core app, brand enablement, `view` grants and Portal routing. RAPIDO requires its own `p3-rapido-promotion` grant. Its draft and two digests convey no approval or P4 review result.

预览仅用单次请求的内存数据。后续如需保留原表、快照文件、任务或结果，需接入 ADR-023 的 Core 持久化。

Previews use in-memory request data. Persistence of original sheets, snapshots, tasks or results requires the Core boundary defined in ADR-023.
