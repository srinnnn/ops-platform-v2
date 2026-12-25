# 接口契约 / API contracts

| 接口与责任方 / Interface and owner | 版本化入口 / Versioned reference |
| --- | --- |
| Core HTTP、权限、审计与回执 / Core HTTP, permissions, audit and receipts | [生成的 OpenAPI / Generated OpenAPI](../backend/docs/openapi.json) · [执行信封 / Execution envelope](../backend/docs/execution-envelope.schema.json) |
| Portal 客户端 / Portal client | [Portal API](../frontend/docs/API_CONTRACT.md) |
| P2 Core 访问 / P2 Core access | [会话、品牌与 CSRF / Session, brand and CSRF](../functions/p2-image/backend/deployment/CORE_ACCESS.md) |
| P3 只读预览 / P3 read-only preview | [请求与响应 / Requests and responses](../functions/p3/docs/API_CONTRACT.md) |
| RAPIDO 中台候选 / RAPIDO platform candidate | [工作台 / Portal](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/frontend/docs/API_CONTRACT.md#rapido-platform) · [标准 / Standards](https://github.com/srinnnn/ops-platform-v2/blob/bf8927f8fe72a16fd1b1b549c8dee833def3c327/functions/p3/docs/API_CONTRACT.md#rapido-platform) · [采集和复查 / Collection and review](../functions/docs/API_CONTRACT.md#rapido-platform) · [版本与审计 / Versions and audit](../backend/docs/API_CONTRACT.md#rapido-platform) |

同源入口按路径把请求转发到对应服务。受保护的服务端端点按员工会话、品牌和相应操作复核权限。P3 向 P4 提供配置快照或任务引用，跨域交付还须验收对应契约和调用方。共享契约的变更触发三个目标的检查。

The same-origin entry routes requests by path. Protected server endpoints verify the employee session, brand and operation. P3 supplies snapshots or task references to P4. Cross-domain delivery requires validation of the contract and its consumer. Shared contract changes select all three verification targets.

RAPIDO 中台候选通过已登记的 P4 试点服务提供常规促销专用路径。P3 经本人确认保存复查标准，P4 只读采集并按同场确认版本比对。优惠券沿用原任务、本人设备授权和人工复核。未部署，不修改商家配置。

The RAPIDO candidate exposes dedicated promotion routes in the enrolled P4 pilot service. P3 stores employee-confirmed standards. P4 compares read-only observations with the matching version. Coupons retain per-task device approval and human review. This candidate has not been deployed.

公共版本不登记项目预览，未登记请求返回 404。P3 只读预览的可选路由为 `/api/p3/v1/`。Functions 需显式配置开关、Core 和公共 Origin。启用后，原契约中的授权、CSRF、2 MiB 请求体和只读约束在共享入口生效。

RAPIDO 的[常规促销预览](https://github.com/srinnnn/ops-platform-v2/blob/bf8927f8fe72a16fd1b1b549c8dee833def3c327/functions/p3/docs/API_CONTRACT.md#rapido-promotion-preview)只返回草稿和摘要。仅当本地工作台通过 `WORKSTATION_RAPIDO_CORE_FIXTURE` 接入 Core 测试程序时，可用[本地模拟接口](https://github.com/srinnnn/ops-platform-v2/blob/bf8927f8fe72a16fd1b1b549c8dee833def3c327/functions/p3/docs/API_CONTRACT.md#rapido-simulation)确认版本、校验并读回模拟配置。P4 按活动、版本和内容摘要引用标准，另行读取模拟商城的当前配置。共享入口不提供这些模拟接口。

RAPIDO [本机文件比对](RAPIDO_PROMOTION_REVIEW_PLAN.md#standard-workbench)由启动方登记授权场次。[P3](https://github.com/srinnnn/ops-platform-v2/blob/bf8927f8fe72a16fd1b1b549c8dee833def3c327/functions/p3/docs/API_CONTRACT.md#rapido-standard) 逐场预览 Excel，经本人确认后在 SQLite 追加并读回版本。多场模式通过 `POST /api/p3/v1/rapido/standard/activities` 和 `POST /api/p4/v1/rapido/activities` 分别读取可选场次。场次请求正文为 `{}`。后续单场操作以 `X-Rapido-Activity` 指定已登记编号，不接受页面自报的商家实况。

[P4 复查](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/frontend/docs/API_CONTRACT.md#rapido-standard)沿用 `POST /api/p4/v1/rapido/promotion-observation`。多场模式每次重新读取获准场次，核对本次请求、场次和当前确认版本。原单场模式复用启动快照，[独立报告](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/frontend/docs/API_CONTRACT.md#rapido-observation)只展示固定汇总，两者均不接收场次请求头。缺少标准、排除清单或逐件品牌证据时只展示可核实结果。上述本机模式分开启动，均未接入共享入口、平台审批或正式任务。

Unregistered previews return 404. The optional P3 route uses `/api/p3/v1/`. Enable it with the Functions switch plus Core and public origins. The shared listener enforces the original authorization, CSRF, 2 MiB request limit and read-only preview semantics.

## 腾讯有数平台字典

管理中心复用既有字典入口，读取Core独立管理员平台字典；契约见 `backend/docs/API_CONTRACT.md` 的平台字典段落。平台公共元数据不依赖品牌/P1授权，不启用历史业务服务。当前版本覆盖授权可见的28个候选分析入口，分别保存页面标签、模型配置、官方参考与独立公告口径；出现次数不代表唯一字段数。未知属性为空，相关参考不自动绑定定义；模型编号与原始类型码不是物理列或取数API键。完整范围仍待核实。
