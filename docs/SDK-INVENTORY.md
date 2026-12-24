# 公共 SDK 审批前先查哪些现有接口

本轮已按负责人要求将两类现有调用提取为[独立的本地安装包](../sdk/README.md)。原工作台中的调用需要内部源码，插件连接绑定专用接单，现有消费者无法直接独立安装。两包保留服务端协议、身份检查与既有发布权限。新公共接口、业务包、接入包及服务端兼容扩展另行核对和审批。

[中台治理入口](CORE-GOVERNANCE.md) · [首批能力目录](../governance/core-catalog.json) · [审批要求](SDK-GOVERNANCE-PLAN.md#approval)

以下是 GitHub 源码 `7306631645d973796cc2326f08043a47438cc8da` 的代表性调用，行号均对应此版本。Core、Business、Brand、Plugin 是规划分工。路径里的 v1、消息里的 V2 和客户端包版本各有含义，均不能证明四类 SDK 已发布。未标版本的路由按上述提交定位。测试链接指向用例，执行结果及公司 SIT 版本须另行核验。

## Core · 查询品牌应用开通情况

管理中心 [readOpenings](../frontend/frontend/src/api/management.ts) 第 50–62 行按品牌分页调用 `GET /api/core/v1/brands/{brand_id}/application-openings`。可传模块、应用、页大小及游标，返回 `items` 和 `next_cursor`，分别体现应用是否有效、品牌是否已配置及是否启用。[Core 读取逻辑](../backend/internal/core/management_read.go) 第 163–178、234、252–299 行要求管理员身份，品牌不存在返回 404。游标关联调用人、品牌版本与筛选范围，切换范围后须重新分页。[回归用例](../backend/internal/core/management_read_test.go)覆盖开通状态、历史范围和游标重用。

**差距**　应用开通仅说明配置。[复查范围判断](../backend/internal/core/released_review.go) 第 20–48 行仍通过固定分支将 BAPE 应用映射到店铺 22，并列出 RAPIDO、RITUALS 和 Columbia，再校验配置、授权和服务信任。单靠开通记录无法让新的同类工具自动接单。该映射不适用于 AF/HCO。若申请替换映射，须逐个说明现有消费者、店铺限制和旧任务如何保留。

## Business · 按需调用 P1–P4

| 能力与调用方 | 已有输入、输出与拒绝条件 | 复用边界和验证入口 |
| --- | --- | --- |
| P1 日报历史调用 · [工作站](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/frontend/frontend/src/workspace/StoreDailyReport.tsx) 第 32、89–102 行 | [日报服务](https://github.com/srinnnn/ops-platform-v2/blob/d988dd04c17f629c8c5d39a0dc6025058760c212/functions/p1_anf_daily/worker.py) 第 54–68、102–116、197–212 行。工作站按品牌和应用转发到 `POST /api/daily-reports`，提交清单、原表和幂等键。要求执行、上传权限，幂等键无效返回 422。读回任务号、状态、报表结果和归档状态 | 此路径按品牌处理日报，无法据此确认可接收任意品牌模板。先对照[日报输入模型](https://github.com/srinnnn/ops-platform-v2/blob/d988dd04c17f629c8c5d39a0dc6025058760c212/functions/p1_anf_daily/contract.py)和[工作区用例](https://github.com/srinnnn/ops-platform-v2/blob/d988dd04c17f629c8c5d39a0dc6025058760c212/functions/p1_anf_daily/tests/test_workspace.py)，核实历史任务恢复 |
| P2 素材 · [品牌选择器](../frontend/modules/p2-image/brands.js) 第 123–135 行 | [图片服务](../functions/p2-image/backend/brand_registry.py) 第 263–275 行。调用 `GET /api/brands`，按授权范围过滤并返回品牌列表。[Core 鉴权模式](../functions/p2-image/backend/image_naming_ui/core_auth.py) 第 96–117 行检查员工、品牌、应用和操作，缺权限返回 403 | 这是图片域的本地品牌目录，不能替代全平台开通清单。须核对实际启用的鉴权模式、目录编码和 Core 标识对应关系。见[品牌登记测试](../functions/p2-image/backend/test_brand_registry.py)和[授权测试](../functions/p2-image/backend/image_naming_ui/test_core_auth.py) |
| P3 配置 · [排序预览](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/frontend/frontend/src/workspace/ConfigPreview.tsx) 第 23–49 行 | [预览服务](../functions/p3/api.py) 第 26–30、84–103 行。`POST /api/p3/v1/brands/{brand_id}/anf-hco-sort-previews` 接收上新日期、分类、规则快照和新品。无授权返回 403，未配置授权校验返回 503 | [排序逻辑](../functions/p3/sort_preview.py) 第 63–91 行返回原顺序、建议顺序和问题。规则未发布时建议顺序为空。该接口只预览，不能执行发布。见[预览测试](../functions/p3/tests/test_previews.py)第 177 行起 |
| P4 复查 · [工作站](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/frontend/frontend/src/api/anfBrowserJobs.ts) 第 134–176 行 | `/api/p4/v1/anf/browser-comparisons` 按任务登记、接单、回传和查询。输入原任务与采集证据，输出分表差异。校验本人及店铺权限，接单或采集信息错配返回 409 | 已有正式任务和历史记录的语义必须保留。商品核对完成仍可能有待核实的优惠规则。见下方调用过程和[服务端测试](https://github.com/srinnnn/ops-platform-v2/blob/e8c03c406fa2876a7372b31d23b0d8633e76ccf5/functions/p4/tests/test_anf_preparation.py)第 1500–1552 行 |

## AF/HCO 复查的历史调用路径

以下插件调用对应原版 0.2.7。当前[公共插件](../frontend/public-extension/extension/manifest.json)只提供设备连接、登记与版本管理，这些历史调用不作为公共 SDK 能力。

[公共复查入口](../functions/p4/platform.py)只接受本机合成配置。以下业务映射以原服务版本为准。

**品牌范围。** [工作站包](../frontend/frontend/package.json)源码版本 0.1.0。[原 P4 应用映射](https://github.com/srinnnn/ops-platform-v2/blob/e8c03c406fa2876a7372b31d23b0d8633e76ccf5/functions/p4/pilot.py)第 33–49 行共用 `p4-anf-hco-review`，AF（`ANF`）绑定 `ANF0S01`，HCO 绑定 `HCO0S01`。两者归一个品牌项目，各自核对授权、原始标识和历史任务。下表只跟踪已有执行编号的浏览器任务。

| 步骤 | 谁调用、传递什么 | 核对依据 |
| --- | --- | --- |
| 1. 登记原任务 | [复查工作台](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/frontend/frontend/src/workspace/AnfReviewPreparation.tsx) 第 509–520 行核对原任务，尚未登记时由 [registerBrowserStart](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/frontend/frontend/src/api/anfBrowserJobs.ts) 第 165–176 行发送 `X-Anf-Job: register`，带原任务号、执行号和任务名。登记结果不明时核对原单 | [P4](https://github.com/srinnnn/ops-platform-v2/blob/e8c03c406fa2876a7372b31d23b0d8633e76ccf5/functions/p4/anf_preparation.py) 第 359–376、485–502 行核实品牌、应用、店铺，查看、执行及上传权限必须属于同一人 |
| 2. 插件接单与回传 | [Chrome 插件清单](https://github.com/srinnnn/ops-platform-v2/blob/7306631645d973796cc2326f08043a47438cc8da/frontend/anf-extension/extension/manifest.json)第 2–6 行为 0.2.7，最低 Chrome 120。[插件](https://github.com/srinnnn/ops-platform-v2/blob/7306631645d973796cc2326f08043a47438cc8da/frontend/anf-extension/extension/desk.js)第 259–275 行通过 `OPS_ANF_RPC_V2` 发送品牌、操作及请求体。[工作站](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/frontend/frontend/src/api/anfTaskBridge.ts)第 39–76 行检查同窗口、同源、品牌和内容，再调用 P4，通过 `OPS_ANF_RPC_RESULT_V2` 回传状态及进度。品牌或请求体不符返回 400 | 领取、进度和完成回传关联原任务、预览摘要、活动和领取标识。错配拒绝。登录中断保留原任务。见[页面消息测试](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/frontend/frontend/src/api/anfTaskBridge.test.ts)和[店铺范围测试](https://github.com/srinnnn/ops-platform-v2/blob/7306631645d973796cc2326f08043a47438cc8da/frontend/anf-extension/activity-scope.test.mjs) |
| 3. 中台计算 | [P4](https://github.com/srinnnn/ops-platform-v2/blob/e8c03c406fa2876a7372b31d23b0d8633e76ccf5/functions/p4/anf_preparation.py) 第 131–156、217–239 行校验店铺、活动、编号完整性和领取关系，再用原预览重算差异，写回同一任务 | 第 800–812 行将正式任务的插件 `COMPLETED` 映射为业务 `INCOMPLETE`。登录中断映射为 `WAITING_FOR_USER`。核对结束不能直接判定所有促销规则通过 |
| 4. 读取结果 | [工作站查询](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/frontend/frontend/src/api/anfBrowserJobs.ts) 第 35–100、134–149 行按原准备任务读取详情，核对每张表的匹配数与双向差异数。[结果组件](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/frontend/frontend/src/workspace/AnfJobHistory.tsx) 第 55–60、153–180 行按工作表展示“活动缺少”和“本次范围未列” | 用[结果测试](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/frontend/frontend/src/api/anfBrowserJobs.test.ts)核对旧记录无附加复查字段时的兼容性。AF、HCO 分别留同版回执，核实历史可读、无重复任务和跨店拒绝 |

**Brand 差距。** 页面能显示明细，仍需确认已发布接口是否允许品牌独立读取完整结果、是否已有独立展示入口。以“按表复制活动缺少的编号”为例，先核对明细与原结果逐行相符、旧记录完整性和共用组件影响。若只需品牌内配置或已有接口即可实现，由品牌完成。

**Plugin 差距。** 现有页面消息约定只覆盖这条 AF/HCO 调用路径。接入其他平台前，逐一核实其消息格式、接单范围、兼容版本、恢复和回执语义。插件只采集与传输，业务计算留在中台。合成测试不能代替已登录实店、插件实际加载版本和管理中心结果读回。

## 提交审批前

每项需求先核实实际发布版本和权限，记录复用尝试、预期与实得、最小可复核证据。测试缺失、版本未知和未部署先分别查证。确有公共能力缺口时再按[审批要求](SDK-GOVERNANCE-PLAN.md#approval)列出变更范围、兼容性、影响、成本、恢复与验收安排。钱陈逐项批准前只调查和规划。
