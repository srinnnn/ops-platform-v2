# 公共 SDK 审批前先查哪些现有接口

本轮已按负责人要求将两类现有调用提取为[独立的本地安装包](../sdk/README.md)。原工作台中的调用需要内部源码，插件连接绑定专用接单，现有消费者无法直接独立安装。两包保留服务端协议、身份检查与既有发布权限。新公共接口、业务包、接入包及服务端兼容扩展另行核对和审批。

[中台治理入口](CORE-GOVERNANCE.md) · [首批能力目录](../governance/core-catalog.json) · [审批要求](SDK-GOVERNANCE-PLAN.md#approval)

查阅[本地安装包](../sdk/README.md)和当前实现时，区分本机候选、已部署接口和规划能力。Core、Business、Brand、Plugin 是目标分工。接口路径、消息和安装包使用不同版本，不能据此判断四类 SDK 均已发布。[原始调用、消费者、测试与版本](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/docs/SDK-INVENTORY.md)保留迁移前的实例和行号。实际可用性与公司 SIT 版本另验。

## Core · 查询品牌应用开通情况

管理中心 [readOpenings](../frontend/frontend/src/api/management.ts)按品牌分页调用 `GET /api/core/v1/brands/{brand_id}/application-openings`。可传模块、应用、页大小及游标，返回 `items` 和 `next_cursor`，分别体现应用是否有效、品牌是否已配置及是否启用。[Core 读取逻辑](../backend/internal/core/management_read.go)要求管理员身份，品牌不存在返回 404。游标关联调用人、品牌版本与筛选范围，切换范围后须重新分页。[回归用例](../backend/internal/core/management_read_test.go)覆盖开通状态、历史范围和游标重用。

**差距**　应用开通仅说明配置。[历史范围判断](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/docs/SDK-INVENTORY.md#L13)还核对店铺绑定、授权和服务信任。单靠开通记录不能让工具自动接单。申请更改映射时，逐个说明原消费者、店铺限制、历史任务和权限保护。不得因共用应用而合并授权。

## Business · 按需调用 P1–P4

| 能力与调用方 | 已有输入、输出与拒绝条件 | 复用边界和验证入口 |
| --- | --- | --- |
| P1 数据 · [公共服务](../functions/p1_platform/) | 复用网关授权、字典与文件读取、周期、表格重算及任务指标。原应用按幂等键提交清单和原表，须同时核对执行及上传权限 | [公共回归](../functions/tests/test_p1_platform.py)与[原日报调用](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/docs/SDK-INVENTORY.md#L19)分别验。确认输入模型、工作区、任务恢复及归档，不能假定已支持任意模板 |
| P2 素材 · [品牌选择器](../frontend/modules/p2-image/brands.js) | [图片服务](../functions/p2-image/backend/brand_registry.py)调用 `GET /api/brands`，按授权范围过滤并返回品牌列表。[Core 鉴权模式](../functions/p2-image/backend/image_naming_ui/core_auth.py)检查员工、品牌、应用和操作，缺权限返回 403 | 这是图片域的本地品牌目录，不能替代全平台开通清单。须核对实际启用的鉴权模式、目录编码和 Core 标识对应关系。见[品牌登记测试](../functions/p2-image/backend/test_brand_registry.py)和[授权测试](../functions/p2-image/backend/image_naming_ui/test_core_auth.py) |
| P3 配置 · [只读预览](../functions/p3/docs/API_CONTRACT.md) | [公共入口](../functions/p3/api.py)保留请求校验和权限核对，公共版本没有登记项目路由。未登记返回 404 | [公共用例](../functions/p3/tests/test_previews.py)验证只读范围和授权。具体计算、排序与审批在项目分支分别验证，见[原验收要求](https://github.com/srinnnn/ops-platform-v2/blob/bf8927f8fe72a16fd1b1b549c8dee833def3c327/docs/SDK-INVENTORY.md) |
| P4 复查 · [公共协调服务](../functions/p4/platform.py) | 仅使用本机合成配置。按本人和原任务的应用范围核实权限，未登记工具不能创建或派发 | [本机验证](../functions/delivery/p4/README.md)与[原业务调用](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/docs/SDK-INVENTORY.md#L22)分开。领取、回传和结果按获准项目另验 |

## 双店项目如何核对原调用

以下是核实历史项目的步骤。当前[公共插件](../frontend/public-extension/extension/manifest.json)提供设备连接、登记、心跳与版本管理。原项目业务消息没有随公共插件分发。

原始版本、调用方、字段、拒绝条件和测试见[历史复查记录](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/docs/SDK-INVENTORY.md#L24-L41)。按该记录查到具体服务和插件后，再核实当前可用接口。

两家店铺按一个项目管理，分别核对原标识、店铺绑定、授权、任务和回执。下表适用于已有执行编号的任务。

| 步骤 | 谁调用、传递什么 | 核对依据 |
| --- | --- | --- |
| 1. 登记原任务 | 工作台先查询原任务，未登记时提交原任务号、执行号和任务名。若响应丢失，先取回原单 | 服务端核实本人、品牌、应用及店铺，查看、执行和上传权限必须属于同一人 |
| 2. 接单与回传 | 项目插件与工作台核实同窗口、同源、操作和消息内容。领取、进度及结果沿用同一任务 | 核实预览摘要、活动和领取标识，拒绝错配。登录中断保留原任务，结果待核时禁止重复提交 |
| 3. 中台计算 | 服务端核实店铺、活动、编号完整性和领取关系，使用原始输入重算差异并写回原任务 | 区分等待本人、执行结束和业务结论。缺少规则或证据时保持待核 |
| 4. 读回结果 | 工作台读取原任务，按工作表核实匹配数与双向差异 | 检查旧记录缺少附加字段时的兼容性。两家店铺分别留同版回执，核实历史可读、无重复任务和跨店拒绝 |

**Brand 差距。** 页面能显示明细，仍需确认已发布接口是否允许品牌独立读取完整结果、是否已有独立展示入口。以“按表复制活动缺少的编号”为例，先核对明细与原结果逐行相符、旧记录完整性和共用组件影响。若只需品牌内配置或已有接口即可实现，由品牌完成。

**Plugin 差距。** 原页面消息约定只覆盖相应项目。接入其他平台前，逐一核实其消息格式、接单范围、兼容版本、恢复和回执语义。插件只采集与传输，业务计算留在中台。合成测试不能代替已登录实店、插件实际加载版本和管理中心结果读回。

## 提交审批前

每项需求先核实实际发布版本和权限，记录复用尝试、预期与实得、最小可复核证据。测试缺失、版本未知和未部署先分别查证。确有公共能力缺口时再按[审批要求](SDK-GOVERNANCE-PLAN.md#approval)列出变更范围、兼容性、影响、成本、恢复与验收安排。钱陈逐项批准前只调查和规划。
