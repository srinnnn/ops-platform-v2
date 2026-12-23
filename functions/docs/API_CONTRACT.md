---
document_id: OPS-P1-DATA-DOCS-API-CONTRACT-MD
title: "API 契约状态"
version: V1.1
status: DRAFT
created_at: 2026-11-05
updated_at: 2026-11-23
maintainer: "待用户指定（角色：ops-p1-data 文档维护负责人）"
applications: "ops-p1-data"
related_adrs: "见文档中心 ADR_INDEX.md"
---

# API 契约状态

<a id="rapido-platform"></a>
## RAPIDO 中台候选（未部署） / RAPIDO platform candidate

[促销接口](../rapido_platform.py)只在已登记 RAPIDO 店铺、具备 Core 工作区客户端的 P4 试点服务挂载。以下均为同源 POST，校验员工会话、Origin 和 `X-CSRF-Token`，不带查询参数。除 `promotion-reader/*` 外，必须传唯一的 `X-Rapido-Employee` 并与当前员工相符。单场操作须用 `X-Rapido-Activity` 指定 `rule_id`，活动列表和 reader 请求不带场次头。除 Excel 预览外用 JSON 对象，正文上限 2 MiB，reader 的 `complete` 为 16 MiB。成功 JSON 含 `mode: "PLATFORM"`。

P3 前缀为 `/api/p3/v1/rapido/standard/`，P4 为 `/api/p4/v1/rapido/`。按发起模块核验本人 `view`，标准预览与确认、新发起的单场复查另需对应应用的 `execute`。[P3 标准契约](../p3/docs/API_CONTRACT.md#rapido-platform)。

| 路径 | 请求与结果 |
| --- | --- |
| P3 或 P4 的 `activities` | `{"stored":true}` 读取本人在该模块上次保存的活动列表。具有当前模块执行权时传 `{}` 新建列表读取任务，返回 202 和 `task_id` |
| P4 的 `promotion-observation` | `{}` 发起所选场次的读取，返回 202 和 `task_id`。服务端绑定当时的本人确认版本，缺标准时只返回可核实的实况 |
| P4 的 `promotion-history` | `{}` 返回该场最近 10 份已完成报告 `reports`，保留原任务、取数时间及当时的比对依据 |
| P4 的 `promotion-reader/claim` | `{task_id}` 限本人领取一次，返回 `employee_id`、`claim_id`、`action` 和 `scope`。列表任务为 `catalog`，单场为 `capture` |
| P4 的 `promotion-reader/complete` 或 `fail` | 传 `task_id` 和 `claim_id`，成功附 `result`，失败附 `reason`。仅接受 `LOGIN`、`MISMATCH`、`INTERRUPTED` 或 `UNAVAILABLE` |
| P4 的 `promotion-reader/status` | `{task_id}` 查询原任务。处理中返回 202，完成后 200 返回 `activities` 或该场报告。冲突或过期返回 409，登录中断或错配返回 422，读取中断或不可用返回 503 |

列表回传 `{activities,listing}`，单场回传 `{scope,packet,listing,evidence}`。P4 核对场次身份和采集证据后独立计算 `comparison`。确认版本在取数期间有变化时拒收旧结果。缺标准时 `comparison=null`。保留已知差异，未核实的排除项、商品或品牌仍待核对。商家只读，登录信息留在浏览器。

The enrolled pilot serves dedicated same-origin POST routes. An employee header binds workspace calls to the active session. Reader calls use employee-bound tasks. P4 computes comparisons on the server and rejects a version change during collection. Read completion and the business outcome are separate.

## AF / HCO 活动复查（本地候选）

本人在授权范围使用 GET 或 POST `/api/p4/v1/anf/browser-comparisons`。原任务、活动和预览摘要共同绑定一次核对。仅当前领取者能上报进度和完成结果。已派发排队或执行中的任务可以取消。未到期的预约沿用原排期取消。仅旧草稿允许失败后在原草稿恢复，新领取会排除旧领取标识。完成时检查分页及商品唯一性，复核活动时间与共同商品，保存结果供本人查阅。仅凭时间重叠、商品交集或展示标签无法确认优惠叠加，结果不作为员工机正式结论。

## 上海 SIT P4 停止回执就绪状态

`GET /api/health` 兼容既有探针。上海 SIT 的 `first-pilots-shanghai-sit` 配置显式启用 `OPS_P4_REQUIRE_PORTABLE_PROOF=0` 或 `1` 时，HTTP 200 保留 `status` 和 `service`，增加 `portable_stop_proof`，其 `anf`、`hco`、`bape` 字段均为布尔值。品牌已配置试点，且该品牌的每个已登记应用与店铺范围均有可用的停止回执验签配置时，对应字段为 `true`。该接口只读出 P4 服务端配置状态。默认响应继续为 `{"status":"ok","service":"p4"}`。

## ADR-023 碧柔 P1 单日报

选用 Core 工作区后，`POST /api/runs` 使用必填的 `Idempotency-Key` 和输入文件 SHA-256 新建或恢复同一任务。当前员工可用 `POST /api/runs/{job_id}/resume` 恢复本次运行，原字典恢复接口兼容同一动作。越权任务按不可见处理。同提交标识的日期或输入内容发生变化时返回 409。已有文件和仍不明确的提交先按原操作 ID 核对回执。

下载授权只对已经核准并登记到 Core 的产物签发，文件摘要或大小不符时拒绝交付。试点启动配置仅装载单日报 API。

P1 worker 使用同范围工作区凭据通过 `PUT /api/core/v1/service-task-workspaces/P1/{application_id}/{brand_id}/tasks/{task_id}/files/{operation_id}` 归档原表和结果。GET 原操作地址回读回执，GET 其 `/content` 仅回读已提交原件。回执的任务范围、文件角色、文件名、大小、SHA-256 及文件 ID 均受校验。员工读取结果仍走现有文件授权。

## 2026-11-19 P4 五套工具隔离文件归档

2026-11-23 碧柔服务归档消费 [Core PR #62 的固定契约](https://github.com/srinnnn/ops-core/blob/7b7a3794c4666ab1532ad35a63767fa3f77b1f49/docs/API_CONTRACT.md#共享容器签发与-p4-文件归档)。P4 用工作负载凭据调用 `POST /api/core/v1/service-credentials`，再用短期任务凭据调用 `PUT` 和 `GET /api/core/v1/service-file-uploads/{operation_id}`。PUT 传原始字节、文件角色、文件名、大小和 SHA-256。P4 核对回执的任务范围、操作 ID、文件角色、文件名、大小和 SHA-256。只有明确的回执未找到允许按原操作 ID 补传。两个阶段均取得匹配的已提交回执时，服务归档标为 `VERIFIED`。员工按既有授权下载接口另行核对字节。

碧柔隔离交接启用后，由本机员工端调用 `PUT /api/p4/v1/tasks/{task_id}/biore-archive-handoff`，以 `application/zip` 提交已有任务证据包，并携带 `X-P4-Identity`、`X-P4-Execution-Id` 和 `X-P4-Archive-Sha256`。成功返回暂存时的归档状态。启用服务传输后，P4 在暂存提交后开始归档，员工可查询任务跟踪结果。员工及业务权限错误返回 401 或 403，错误执行或同任务变更文件返回 409，包大小或格式错误分别返回 413、415 或 422。此接口在隔离回环协调器中显式启用，远程格式待 PR #19 评审。

协调器启用后台归档时，交接响应仍表示 P4 已持久暂存。Core 超时、限流及 5xx 由 P4 后台用原操作 ID 恢复。权限拒绝、操作冲突或文件校验拒绝暂停自动重试，错误沿用 `file_archive` 对应阶段字段。

碧柔本机 UI 令牌保护三个归档入口，供已绑定任务的 P4 本机 Agent 使用。

- `GET /api/v1/p4-standards/{plan_id}/source-files` 返回冻结清单摘要及文件 ID、名称、大小和 MIME。
- `GET /api/v1/p4-standards/{plan_id}/source-files/{artifact_id}` 返回清单内的原始字节。
- `GET /api/v1/p4-standards/{plan_id}/runs/{run_id}/evidence-package` 返回该清单下已完成证据生成的运行 ZIP。

ANF/HCO 由配置启用的 `/api/p4-archive/workbooks/{workbook_id}`、`/runs/{review_id}` 及对应文件子路径提供本机读取。归档结果读取同时校验工作簿、品牌、活动及标准摘要，使用独立本机 Bearer 令牌。

P4 Native Host 在配置启用的任务 context 返回可选 `archive_enabled`。扩展以 `archive_inputs` 提交当前任务的本机批次或标准引用，P4 Native Host 核对来源、任务绑定和 Core 执行状态后从受限本机目录读取；扩展的结果消息携带落盘摘要。Rituals Native Host 生成任务专属证据清单。

P4 消费既有 Core 文件上传、元数据、下载授权、内容和操作回执查询/确认。既有 `GET /api/p4/v1/tasks/{id}` 在试点任务上追加可选 `file_archive` 字段，包含总体状态和两个阶段的状态、错误、文件角色、文件 ID、操作 ID、大小和 SHA-256。权限沿用任务查询的员工归属和 Core 授权。试点范围为本机合成环境。

## 2026-11-17 P4 本地消费者整改

无公共 HTTP、Core API 或 Envelope 变更。哥伦比亚/Rituals 扩展新增消费既有 Native `binding_status`，与 RAPIDO 一样只在本地和 Core 完成、归属与 result_ref 全部匹配后解除待协调标记。三套插件本地 P4 RPC 15 秒无响应则拒绝，不自动重试或清除标记；超时不等于未执行。Rituals `inspect_batch` 的平台任务在原本机引擎调用前验证绑定、Core 与标准摘要，原独立流程无待协调任务时保持兼容。已有未协调任务会保守阻止同扩展独立流程，需完成协调。见 [范围与验证](../p4/validation/P4_SIDE_FIXES_20261117.md)。

P4 本地 Native Messaging 新增只读 `binding_status`（`op`、`task_id`），返回任务 ID 与 `released`；仅配置的扩展及工具可调用。本地与 Core 完成状态、来源、结果引用均确认才允许解除 RAPIDO 待协调记录；不改变公共 HTTP 或冻结 Envelope。见 [验证记录](../p4/validation/RAPIDO_RESTART_20261116.md)。

## 2026-11-16 本地启动保护

未新增或修改公共 HTTP API。本机 HTTP 工具创建请求和租约失败登记以同一锁串行，后续轮询不持有该锁。绑定 Core 的扩展通过 Native Host 请求 `context` 时，合成环境需配置 `core_url`，由服务身份读回 Core 执行/租约并再次检查本地任务绑定和状态；缺少确认客户端拒绝。Rituals 显式带 `p4_task` 的采集入口先取 context。配置旧合成 Host 的消费者需增加 `core_url`；无 Core 执行 ID 的原本地测试路径保持原处理。扩展 URL 发布检查与回调仍可竞争，状态读回不保证后续执行持续有效；真实设备身份和直接使用 Agent 的消费者仍待评审。

## P4 启动前查询

新增对现有 Core GET /api/core/v1/automation/executions/{execution_id}?brand_id=... 的本地合成消费：校验 RUNNING、execution_id、task_id、source_application、lease_id 与非空未来 lease_expires_at。查询失败、取消、过期和错绑不启动，P4 记录 UNKNOWN。Core API 与冻结 Envelope 未变；服务身份及租约语义的正式契约仍待确认。

## 2026-11-13 P4 完成确认消费者修正

消费者为p4/agent.py及p4/runtime.py；复用GET /api/core/v1/automation/executions/{execution_id}?brand_id=原任务品牌，不新增或修改Core API。查询使用P4服务owner身份，不能以执行端事件回执代替状态回读。响应execution的execution_id/task_id/source_application须匹配原P4任务，dispatch_state须为EXECUTION_COMPLETED，顶层result_ref须为已绑定本机结果的task_id。任何不一致、查询失败或缺少确认客户端均不得写COMPLETED；保留UNKNOWN供协调，禁止盲重放事件或重跑业务。直接调用Agent的集成方须提供completion_client；原本机无Core任务路径不受影响。

## 2026-11-13 P4 消费者复核

Core固定e465139。P4本地API身份/授权查询收到上游5xx时，保留上游状态码，detail分别改为CORE_IDENTITY_UNAVAILABLE/CORE_AUTHORIZATION_UNAVAILABLE；401/403等拒绝仍保留原REJECTED标签。这样不把依赖故障提示为撤权。没有新增Core公开API或P4业务写入。

Core开启operation_receipts/operation_receipt_uploads时，指定管理写入和文件上传须携带稳定Operation-Id及Idempotency-Key；重放可能返回COMMITTED回执，不能按首次业务对象解析。读回/确认由/operations契约约束。P4运行时的调度、执行事件和正式审计不在本次受保护路由清单内；文件仍只做合成契约测试，未自动上传原证据。新增测试显式开启回执并验证上传/回放/读回/确认；不是Portal消费者真实浏览器验收。

## 2026-11-11 P4 本地联调接口

仅 p4/ 专项实现：POST /api/p4/v1/tasks、GET /api/p4/v1/tasks/{id}、POST /api/p4/v1/tasks/{id}/dispatch；身份来自测试配置映射，当前品牌/员工/应用权限逐次查询 Core；创建使用 Idempotency-Key。工具范围 anf/biore/rapido/rituals/columbia。新增原工具只读标准端点：ANF GET /api/p4-standards/{workbook_id}，碧柔 GET /api/v1/p4-standards/{plan_id}，返回 standard_sha256，消费者为本机 P4 HTTP 适配器，原接口保持兼容。Native host context/result 仅接受配置的扩展来源及对应工具；输入/结果必须匹配任务、工具和标准摘要。见 ../p4/README.md。真实服务/设备身份未接入，不对外开放；P1 接口历史状态不变。

P1 初始化基线实现状态：NOT_STARTED。P4 本地合成接口以本文件的 P4 专项记录为准。

后续契约必须明确 owner、消费者、版本、用户/品牌/板块/应用/操作权限、请求响应、空值/精度、错误、幂等/事务/重试、审计和兼容验证。

模板：[API_CONTRACT_TEMPLATE](https://github.com/srinnnn/ops-platform-docs/blob/main/07_TEMPLATES/API_CONTRACT_TEMPLATE.md)。不得把规划示例视为已实现接口。

## V1.1 执行协议依赖

P1 通过 [统一协议草案](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/contracts/V1_1_EXECUTION_PROTOCOL.md) 与 [Runtime A/B 契约](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/contracts/V1_1_RUNTIME_CONTRACT.md) 申请执行资源；协议方向已由用户确认采用 EMPLOYEE_AGENT / SERVER_WORKER / SERVER_EPHEMERAL_BROWSER 与 payload_ref；Envelope 结构已有限冻结，完整运行契约与 ARM 新 API 草案未冻结；不另造 API 或扩大冻结范围。P1 持有业务任务/指标/校验规则与最终结果，core 仅路由/租约/执行审计；执行成功不等于报表或入仓成功。
实施前先确认一个品牌/店铺的指标、模板、来源粒度、时区、幂等/数仓回读与授权测试数据集；不把空值转零，不修改日周月独立口径。无 endpoint、数据库迁移、客户端或实际契约测试；T1-T4 均 NOT_TESTED。

## 2026-11-06 用户澄清：BASELINE 与协议方向

当前阶段为 BASELINE：先评审并冻结契约，再决定开发范围；尚无 DEVELOPMENT/发布授权。执行目标采用 V1.1 正文 EMPLOYEE_AGENT / SERVER_WORKER / SERVER_EPHEMERAL_BROWSER，并使用 payload_ref；Envelope 结构已获用户有限冻结批准（协议 `1.1-draft.1`），ENVELOPE_STATUS=FROZEN_AFTER_APPROVAL；FULL_CONTRACT_STATUS=NOT_FROZEN；AUTH_STATUS=PENDING；LEASE_STATUS=PENDING；DATABASE_STATUS=PENDING；B2_SECURITY_STATUS=PENDING；CONSUMER_CONFIRMATION=PENDING。运行语义和 ARM 新 API 草案仍待分别评审，不授予业务实现或临时浏览器真实登录权限。


## Envelope 有限冻结记录与责任人状态

协议 `1.1-draft.1` 的已审核字段/类型、条件及 payload_ref 结构按用户批准有限冻结，精确文件身份与168项结构用例绑定见 [ENVELOPE_FREEZE_RECORD](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/contracts/ENVELOPE_FREEZE_RECORD.md)。ENVELOPE_STATUS=FROZEN_AFTER_APPROVAL；FULL_CONTRACT_STATUS=NOT_FROZEN；AUTH_STATUS=PENDING；LEASE_STATUS=PENDING；DATABASE_STATUS=PENDING；B2_SECURITY_STATUS=PENDING；CONSUMER_CONFIRMATION=PENDING。
岗位按用户指定登记：API Owner 为 ops-core 后端技术负责人；P1-P4 各技术负责人、Windows Agent/Server Worker 技术负责人分别承担消费者职责，最终批准岗位为项目负责人。实际姓名均须核实，OWNER_UNCONFIRMED；portal 独立岗位仍待指定。见 [OWNER_REGISTER](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/contracts/OWNER_REGISTER.md) 与 [CONSUMER_CONFIRMATION_MATRIX](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/contracts/CONSUMER_CONFIRMATION_MATRIX.md)，本仓未代替任何消费者签署。完整运行契约、真实身份/租约/数据库/B2 安全及 ARM-01 至 ARM-10 新 API 草案均不在此次冻结范围，见 [REMAINING_CONTRACT_GATES](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/contracts/REMAINING_CONTRACT_GATES.md)。仍为 BASELINE，无 DEVELOPMENT/发布授权。

## BIORE_WEB_REVIEW_V1 联调接口

下列路径以 `/api/p4/v2` 为前缀。范围固定为 `P4 / f394db42f21dc0b14546113c6bad3224 / p4-biore-review`。Portal 经员工同源会话访问，写请求带原始 Origin 和 CSRF。员工身份来自 Core。P4 在每次员工请求复核对应品牌、应用的 view 或 execute 权限。

| 方法与路径 | 输入及结果 |
| --- | --- |
| POST /inputs?filename=... | 原始 XLSX 字节。返回 upload_id、name、sha256、size、sheets、options、recommended_id。|
| GET /inputs/{upload_id} | 当前员工的上传摘要与工作表候选。|
| POST /inputs/{upload_id}/preview | sheet、start_row、end_row、columns、absent_fields、phase_start、phase_end、shop_id。可选 phase、price_tolerance、stock_remaining、gift_rule_sources。返回 input_manifest_ref、standard、entries、gift_rules、warnings。时间使用 ISO 8601。|
| GET /standards | 当前员工已生成的标准摘要列表。|
| GET /device | 当前员工设备的 state 与 message。|
| POST /tasks | 提交预览的 standard、input_manifest_ref、shop_id、tool=biore、operation=review、brand_id、application_id，带 Idempotency-Key。先持久创建，再向 Core 登记可信任务，返回本任务。|
| POST /tasks/drafts | 员工选择 XLSX，提交 filename、size、sha256 和 Idempotency-Key。登记 Core 任务意图并返回 task_id、AWAITING_UPLOAD、source。重试沿用任务，同键不同原表返回 409。|
| PUT /tasks/{task_id}/original | Portal 用本员工绑定 Core 后，以 application/octet-stream 提交与草稿完全一致的原表字节。Core 回执确认后进入 AWAITING_CONFIRMATION，返回 source 的 file_id、name、size、sha256、sheets、options、recommended_id。|
| POST /tasks/{task_id}/preview | 使用既有工作表映射格式，从 Core 读取并校验同一任务的原表，再返回原有预览结构。|
| PUT /tasks/{task_id}/confirmation | 提交本任务的 input_manifest_ref，保存冻结标准并进入 PREPARED。用同一预览引用重试返回当前任务。|
| GET /tasks 或 /tasks/{task_id} | 列表支持 cursor、idempotency_key。新建碧柔复查返回 UTC 创建时间 created_at，重试沿用首次时间。历史记录可能缺少此字段或返回 null。详情提供 execution_state、progress、review_outcome、findings、archive_state、original_file_id、result_file_id。新链路任务同时提供 source，确认前标准摘要为空。|
| POST /tasks/{task_id}/intent | 上次登记回执未取得时，向 Core 幂等重送已持久化的任务意图。随后 Portal 用当前员工会话 PUT Core 的 service-task-bindings/{task_id}。|
| POST /tasks/{task_id}/dispatch | 已完成规则确认且 Core 绑定有效才能派发，重放使用同一任务与原始 issued_at。|
| GET /tasks/{task_id}/input 或 /input/files/{sha256} | 已核验员工设备租约可取得本次 plan、standard_sha256、files 清单及对应字节。|
| POST /tasks/{task_id}/progress | execution_id、channel (merchant/oms)、status (WAITING/RUNNING/WAITING_LOGIN/COMPLETED/UNKNOWN/FAILED)。|
| POST /tasks/{task_id}/results | execution_id、result_id、result，绑定 task_id、tool、standard_sha256，载有既有引擎 details.run 及归一化 complete/outcome。|
| GET /tasks/{task_id}/result-receipts/{result_id} | 按原标识找回含 result_sha256 的回执。|
| PUT /tasks/{task_id}/archive | 结果落库后提交原始 ZIP 及 X-P4-Archive-Sha256，内含与冻结任务一致的原表、计划与本轮证据。新链路只在验证 Core 结果回执后返回双文件已确认台账。|
| GET /toolkits?brand_id=... 或 /toolkits/{id}/content | 仅隔离模式使用。Portal 网页模式通过 Core 的 /api/core/v1/brand-toolkits/{brand_id} 查看和下载安装包。 |

设备专用接口使用 Bearer 凭据及 X-P4-Resource-Id、X-P4-Resource-Generation、X-P4-Execution-Id、X-P4-Lease-Id、X-P4-Fencing-Token；由服务端向 Core 逐次验证任务与员工归属、资源代次及有效租约。归档状态 PENDING、PARTIAL、ARCHIVED 分别表示无已确认文件、部分已有回执、两份独立文件均收到回执。结果包下载由 Core 按员工当前权限办理。

新链路为 Portal 与员工助手扩展。Portal 设置任务草稿后自动绑定再上传，确认后才调用派发。员工助手的任务输入响应带 `workspace_storage: "core"`，归档要求双文件已确认。P4 使用同任务 Bearer 调用 `GET /api/core/v1/service-file-uploads/{operation_id}/content` 读取原表，并校验响应长度、SHA-256 头和实际内容。旧 Portal 的 /inputs、POST /tasks 和标准列表仅适用于隔离旧链路。正式切换前按开发说明先核对需要保留的任务。

P4 使用独立工作区凭据 `OPS_P4_BIORE_WORKSPACE_SECRET` 调用 `/api/core/v1/service-task-workspaces/P4/{application_id}/{brand_id}/tasks`。创建提交 `task_id`、`employee_id`、`idempotency_key`、`request_sha256`、`payload`、`summary`，同员工、同键、同摘要返回已建立的任务。同键异摘要返回 409。详情保留完整工作区，列表按员工及可选幂等键读取摘要，并透传 Core 的数字分页标记。更新提交 `expected_revision`、`payload` 和 `summary`。并发冲突时回读后尝试同一变更，达到上限返回 409。工作区大小上限为 12 MiB，摘要上限为 128 KiB。业务结果与原始文件的读写仍使用各自的设备及文件凭据。

同一未确认任务的最新预览可被确认，跨标签页提交过时预览返回 409。已经确认的同一预览可重复提交并返回当前任务。

工作表候选的 `item_rows` 为商品行数。有效商品行之间有间隔时，候选同时提供 `row_numbers`，其中是按升序排列的实际行号。预览可将这些行号直接用于本次核对范围。

员工机本地控制面使用助手进程的 UI 访问令牌。PUT `/api/v1/p4-web-tasks/{task_id}/run` 接受 execution_id、standard_sha256 和已冻结 plan。重试返回相同 plan_id/run_id。GET 同路径下的 `/result`、`/evidence-package` 分别返回本轮冻结结果和证据 ZIP。GET `/api/v1/p4-device-status` 汇总当前版本扩展的配对与在线状态。原 v1 采集接口保留。

## P4 试点员工端短期任务授权

AF/HCO 的本人指定设备可在确认创建后使用单次授权。统一员工机向 Core 轮询已到期且入队的任务，只将一次证明经标准输入交给隔离子进程。子进程沿用原兑换接口并核对品牌、应用和任务。证明无效或范围不符时停止，外链不能传入证明。手动入口仍走下述流程。

Portal 对已排队的 ANF/HCO 活动复核、BAPE 价格核验任务提供 `ops-p4-review://start?brand_id=…&application_id=…&task_id=…`。员工端把本次生成的随机校验值的 SHA-256 摘要，通过 Portal 页 `/p4/connect#brand_id=…&application_id=…&task_id=…&code_challenge=…` 交给员工确认。Portal 以员工会话和 CSRF 调用 Core `POST /api/core/v1/automation/my-review-session-grants`。

员工端调用同源 Core `POST /api/core/v1/automation/review-session-grants/redeem`，JSON 仅含 `code_verifier`。授权前返回 404，员工端在有界窗口内重试。成功回执的 `brand_id`、`application_id`、`task_id` 必须与启动链接一致，同时提供 `device_bearer`、`resource_id`、`resource_generation`、`expires_at`。员工端继续使用既有资源、租约、任务输入、结果与回执接口，拒绝领取或恢复其他任务。已登记的执行端保持原接口与启动参数。

短期授权执行端在提交结束事件前使用当次租约读回 `GET /api/p4/v1/tasks/{task_id}/input`。读回须匹配任务、应用、品牌、执行编号、结果回执及已验证输出文件的摘要和大小。Core 事件响应以 `event_id`、`dispatch_state`、`lease_current` 和 `execution_revision` 表示执行状态和修订。最终事件保留 `business_validation_required`。持有有效租约且业务读回通过后按下列流程处理停止证明。Core 核验结束前，由执行端将清理状态记为 `PENDING`。

## 三品牌中台计算候选（未发布）

员工机仅采集、下载和上传原始材料；业务解析、映射、核价及结果由Functions独立完成。三品牌旧 `/tasks/{task_id}/results` 与 `/archive/output` 不接受员工自报结果。

三品牌内联原表的创建、Columbia预览及BAPE检查入口在原表解析或创建任务前同时核对本人execute与file.upload；缺上传权直接返回403，不创建任务或触发归档，Core原有写入前和提交时的上传权限校验仍保留。

Rapido/Columbia通过 `POST /{tool}/tasks/{task_id}/dispatch` 使用已有任务派发。设备端 `collector-context`、`collector-result` 的GET及 `collector-captures` 的POST均使用当前execution/lease/fencing和既有设备授权验证，不以任务编号代替租约。context仅返回任务范围、标准摘要和文件元数据，不把标准Excel交给本机计算。采集必须明确 `collection_complete=true`；结果读回核Functions来源、标准/采集/结果摘要和实际归档。

Rapido 原员工机的券 context 附 `coupon_state={revision,capture_sha256,rules,records,reviews,timeReview}`，未采集时规则和时间核查为 null。时间核查由服务端原算法产生，客户端仅展示。该路径的 `POST /rapido/tasks/{task_id}/collector-coupon-reviews` 经同一租约校验，使用与员工会话 `/coupon-reviews` 相同的标准和采集摘要、`expected_revision` 和人工 `reviews` 契约。旧版本返回 409，未知响应先查原单。初始归档和历次人工复核文件不可变，同包重试只恢复该次归档。

[Chrome 优惠券候选](../p4/chrome_coupon.py)仅接本人指定浏览器的立即任务。校验原单、商家主体、券编号、设备和租约。`collector-context` 的 `coupon_state` 仅含 `capture_sha256`。采集归档核实后，限本人通过员工会话 `/coupon-reviews` 逐券复核，插件代交返回 403。本人在采集或人工意见归档中断后，通过 `POST /api/p4/v1/tasks/{task_id}/coupon-archive/retry` 继续核实原单，仅允许已绑定的浏览器券单。`collector-result` 返回复核进度，不含员工评语和历史决定。所有券均已判定且最新修订归档核实后，才可返回 `stop_ready=true` 和 `local_run_id`。停止证明绑定该版结果，登记后锁定复核。回执不明查原单，不重复派发。保留商家全局券的店铺、品牌范围待核提示。

Rapido上架前后 `POST /rapido/tasks/{task_id}/issue-handling` 使用本人会话及execute权限，精确接收 `{standard_sha256,result_sha256,expected_revision,issue_id,handled}`。仅原结果中的非“一致”项可标记“已处理／特殊要求”或取消；服务端绑定原结果、保存处理时间及原状态。`issue_handling_revision` 控制并发，同一请求重试不增加修订；旧修订或摘要不符返回409。处理记录随原任务恢复，原核对结果、业务结论和报告文件保持不变。

上架前任务可选 `POST /rapido/tasks/{task_id}/generate-products`，本人会话且同时具备execute和file.download权限，body仅 `{standard_sha256}`。该响应包含可下载加工文件，服务端在读表/生成前逐次核对两项权限，缺下载权返回403；Portal对应隐藏可选生成入口，原人工加工表执行路径不受影响。服务端读取该任务已冻结的original三列表、rules和size_mode，调用原generateProducts；缺三列表拒绝。响应 `{task_id,standard_sha256,generated:{sheets,issues,count,sizeMode},processed:{name,base64}}`，加工表含原生成商品信息、待确认明细和生成依据三个工作表。预览不改变任务或结论；员工可下载服务端字节，或将processed按既有同任务captures提交，中台再按原规则复核。任务公开standard_files只含冻结文件role/name，旧任务缺此可选元数据仍保留人工加工表路径；员工机不解析Excel或生成业务字段。

以上候选仍须真实客户端、独审及SIT验收，不继承下方历史本机核价实绩。现有员工客户端内集成，不另增客户端版本或独立安装入口。

## ANF/HCO 本机停止回执

现有本机 `POST /api/reviews` 支持可选的 `p4_execution` 对象，供 P4 短期授权执行端使用。传入此对象须提供现有本机归档 Bearer。启动绑定 `task_id`、`execution_id`、`brand_id`、`application_id`、`store_id`、`resource_id`、`resource_generation`、`lease_id`、`fencing_token` 及 `input_sha256`。工具核对品牌 UUID、店铺和原表字节，生成本机 `review_id`。同一任务和执行 ID 的相同请求读回原本机任务，对绑定的修改返回 409。普通本机复查继续使用原请求格式。

同一 Bearer 可调用 `GET /api/p4-stop-receipts/capabilities`，以 `scopes` 返回配置了签发方的品牌 UUID 和店铺。`POST /api/p4-stop-receipts` 接受启动绑定及 `local_run_id`。浏览器控制会话关闭、执行线程结束且本机复查快照已保存后，返回 `{payload, signature}`。载荷含同一绑定及 `version=P4_STOP_V1`、`key_id`、UTC `stopped_at`、`active_operations=0` 和 `control_channel=CLOSED`。签名为规范化 UTF-8 JSON（键排序、紧凑分隔、不转义 Unicode）的 HMAC-SHA256 十六进制小写值，key 为独立配置的 32 字节。绑定不符返回 404，关闭未确认返回 409。进程重启后，工具拒绝重复执行已领取的本机请求。已取得的签名可从 P4 执行端日志状态按原请求继续提交。

## P4 受信工具停止证明

获得同一次有效任务租约后，`GET /api/p4/v1/tasks/{task_id}/input` 在对应品牌、应用和店铺已配置受信签名者时包含 `stop_proof_required: true`。短期员工端在本机复核启动前检查本机工具声明的停止证明范围，并在启动时绑定任务、执行、设备代次、租约、栅栏编号及原表 SHA-256。已登记设备继续使用原启动协议。

AF/HCO 活动复查的受控工具在领取有效任务后，向 POST /api/p4/v1/tasks/{task_id}/stop-credential 提交原始 43 字节的本人批准证明，携带该次执行的设备会话和租约头。服务验证证明与 Core 兑换的会话一致，复核员工、原表、品牌、店铺、任务及租约后才返回仅限本次的 key_id、key 和 scope。响应禁止缓存。密钥仅留在工具内存，执行器只转交签名回执。结果产生后不再签发，租约失效后停止回执不再接受。旧版受信工具仍可使用已登记的签名。该机制信任受控客户端及其子程序，批准证明不能独立验证程序身份。请勿记录请求体、响应或凭据。

执行端取得本机工具签发的 `{payload,signature}` 后，调用 `POST /api/p4/v1/tasks/{task_id}/stop-proof`。请求使用同一次设备租约。签名为 HMAC-SHA256 的小写十六进制，内容为 UTF-8 编码、键排序、无空格的 `P4_STOP_V1` JSON payload。签名绑定 `key_id,task_id,execution_id,brand_id,application_id,store_id,resource_id,resource_generation,lease_id,fencing_token,local_run_id,input_sha256,stopped_at,active_operations,control_channel`。有效回执要求原工具正在处理的活动数为 0 且控制通道为 `CLOSED`。P4 校验配置信任、当次租约、结果与已核验归档后，通过 Core 的任务级服务凭据登记证明。成功响应为 `{task_id,execution_id,proof_sha256,state:'RECORDED'}`，摘要覆盖完整签名回执。

短期执行端完成事件的 `result_ref` 为本次持久化结果编号。直到 Core 明确返回 `closure_state=RECEIVED`，任务保持待核对状态。ANF/HCO 工具暂时返回 `409 P4_STOP_NOT_CONFIRMED` 时，员工端在授权时间内继续等同一份回执。

Rapido/Columbia 原员工机采集任务沿同一停止证明接口，员工本体须先可信读回服务端结果及当前已验证归档，停止接收采集 RPC 并等待所有请求退出，再实际关闭本次独立 Chrome，才签发原 P4_STOP_V1 证明。业务结果与归档文件摘要分别核对。`local_run_id` 绑定任务、业务摘要及当前文件 ID、摘要和大小。券人工修订后不能用旧证明确认新输出。Functions 逐次核对当前租约、信任及原 Core 关闭回执，释放以 Core 的 RECEIVED 为准。

本体按已验证工具范围读取私有data/collector-stop-signers/<tool>/signer.json，精确字段为brand_id/application_id/store_id/key_id/key_file；只可引用同tool私有子目录中的合法既有32字节密钥，不生成或借用其他品牌密钥，无配置拒绝执行。仅这两品牌在现Windows DPAPI保护下按task+scope+portal保存原短期授权，恢复仍检查原有效期并逐次经Core鉴权，不重新领任务或采集。已持久停止证明可按原日志补提交，Core确认关闭后只清本任务临时授权；旧进程未知、残留通道或尚无持久证明则保持待协调，不自报已关闭。所有授权、密钥及真实信任配置另按批准范围执行，合成签名联验不代表真实店铺或安装后exe通过。

## BAPE 本机停止回执

受控侧车的 `/api/v1/brands/BAPE/prices/status` 增加 `capabilities.p4_stop_proof` 和 `p4_stop_proof_brand_id`。员工端在下载和上传原表前核对该能力、品牌和店铺。`POST /verifications` 使用原有本机 Bearer、任务 ID 作为 `Idempotency-Key`，并携带与 ANF/HCO 相同的 `p4_execution`。侧车按已登记文件摘要、专用店铺和发起范围保存绑定，再调用固定 V24 核价。完全相同的启动请求读回原批次。绑定不一致返回 409。

同一路由前缀下的 `POST /p4-stop-receipts` 接受 `p4_execution` 的全部字段和 V24 `local_run_id`。只有导出和报告完成、该运行从队列退出且专用 Chrome 会话关闭后，才返回 `P4_STOP_V1` 签名回执。未知运行返回 404，未能确认关闭返回 `409 P4_STOP_NOT_CONFIRMED`。同一运行可重新读回已签发的原回执。未配置签名时，侧车继续支持既有 `/verifications` 请求。

三品牌创建接口仅保存已确认原表，不自动派发或计算。员工在原弹窗确认后调用原 `POST /api/p4/v1/tasks/{task_id}/dispatch`（无正文）或 `/schedule`（仅 `due_at`），`GET` 同任务读取 Core 的真实执行号和排期。离线 Columbia 五模式由同进程按 Core 租约领取，继续调用原算法和原归档，完成回执引用原报告 FileRecord；未知领取沿原键恢复，已开始计算不得重算。

仅当同任务原表已核实、服务端从未提交或已收到确定拒绝、且当前 Core 已授权读回证明没有执行时，任务 GET 才返回 `execution_rejection={outcome:"NOT_APPLIED",code,...}`；定时若已有服务端时间，`due_at` 与 `scheduled_for` 同原确认时刻。首次在提交前因会话防伪等原因被拒时，两者均缺失，可继续原弹窗时间。未知、超时或不可信的未找到响应不构成重新提交依据。


## AF/HCO一次上传准备与冻结（本地候选）

原有检查、列值和预览继续支持无状态multipart；精确AF/HCO范围原表上限20MiB、ZIP展开上限128MiB，其他范围和结果文件保留原10MiB限额。新增准备输入读取必须同时通过原任务范围、有效租约及`AF_HCO_REVIEW_V1`协议校验。

`POST /api/p4/v1/anf/workbook-preparations`沿用原scope及multipart（file/selection={}），要求唯一`Idempotency-Key`。创建同一DRAFT准备稿、按原员工与任务绑定归档原件；响应原检查元数据/sheets及`preparation:{task_id,key,employee_id,original_state}`。准备稿不计正式任务/管理统计，不准派发排期。未知结果用同路径GET及scope/idempotency_key读回FOUND/NOT_FOUND、preparation、inspection；仅FROZEN返回公开task，否则task=null，原件PENDING不准继续。

原values/preview接口保留multipart；新增JSON `{preparation_id,selection}`使用同任务已核验原件，无浏览器重复上传。检查及所有已签发预览保留在原工作区直到冻结，列值只保留最新结果；新增结果超过载荷上限时拒绝本次新增且保留先前预览，预览响应`preview_sha256`绑定原件、员工/范围、完整筛选、解析结果和规则。`POST /anf/workbook-preparations/{task_id}/freeze`携带原准备键及`{parameters,preview_sha256}`，核验同一预览后冻结同任务，无再次下载/解析。同键同冻结返回原任务，不同输入409；工作区载荷超过12MiB拒绝且不截断。

新任务公开只含`prepared_input_sha256`，内部完整执行数据不出现在任务/列表。`GET /tasks/{task_id}/input/prepared`要求有效设备租约、FROZEN和原件VERIFIED，返回绑定原件SHA/员工/品牌/应用/店铺/完整参数及规则版本的执行数据，摘要错误拒绝；旧任务继续原件输入协议。文件权限、原件追溯、完整复查和结果归档不变。以上为本地候选，不表示公司已部署。

### AF/HCO 正式浏览器执行
冻结时可选 execution_device=browser，执行类型 review_browser。员工机与插件不得互领。沿用 Core 的立即派发、排期和通知设置，立即派发和排期可提交 browser_setup，登记沿用同一 execution_id。未派发前 scheduled_for 保留，服务端复核计划。仅旧版草稿继续沿用原 20 分钟排队和恢复语义。正式任务受执行有效期约束，过期不重发。回传完成只代表已收到结果，未确认的优惠规则不可视作通过。

## P4 BAPE 浏览器核价候选
店铺 22 的新浏览器核价单需在原建单接口确认 `export_confirmed=true`。原任务 `input` 核实浏览器、店铺、任务、原件和权限。导出前向 `progress` 提交 `bape_export_started`、`bape_intent`、`bape_inventory_sha256`，绑定提交意图与全部商品、规格、销售价和启用状态。延续 `PUT bape-capture`，原始 ZIP 上限 64 MiB。核价包上限 128 MiB，仅本人授权回读。目标表上限不变。

店铺 22 的旧员工机提交缺少任务号时，通过 `GET /api/p4/v1/bape/price-verifications/submission` 提交 `brand_id`、`application_id`、`shop_id` 和原 `idempotency_key`，按当前登录人的查看权限精确查单。回执含员工、上述四项、状态和任务号。`FOUND` 仅恢复原任务，不能补授浏览器权限。`NOT_FOUND` 且任务号为空时，只能沿同一建单键提交，避免在途请求重复建单。回执缺失、身份不符或查询失败均保留原记录，禁止重新建单。

同一有效租约通过 `GET bape-result` 核实原回执，处理中不重传。仅明确缺失或确认需补交时可续传同一原件。上传被明确拒绝时停止。凭原任务停止证明与归档回执结束，未登记导出意图时沿用原未导出证明。历史未确认单不升级为浏览器核价单。

已登记但明确未调用导出时，浏览器在原任务 `stop-credential` 同时传 `X-P4-No-Export: true` 和 `X-P4-Not-Sent-Intent`（原意图摘要），并在 `stop-proof` 带同一摘要。服务端要求意图提交与登记均超过 120 秒，验证原设备、租约、冻结清单和签名，且上传、处理及结果归档均未开始。未导出按 `BAPE_NO_EXPORT` 结束，完整终态回执前保留原单。实际已发送或商家响应不明时禁止申请未导出证明。

店铺 22 的插件可在登记导出意图时同时提交 `bape_snapshot_sha256`，覆盖在售编号、各状态总数及全量清单摘要。已确认导出后，仅有两类失败允许原单签收。申请 `stop-credential` 及提交 `stop-proof` 均须携带相同的 `X-P4-Bape-Failure`、`X-P4-Bape-Intent`、`X-P4-Bape-Export-Id` 和 `X-P4-Bape-Capture`，分别绑定原因、原意图摘要、商城导出记录号和 ZIP 摘要。

- `INVENTORY_CHANGED` 仅限尚未上传的原单。两步都须携带与登记快照不同的 `X-P4-Bape-Snapshot`，以及 UTC 毫秒格式（末尾 Z）的 `X-P4-Bape-Created-At` 和 `X-P4-Bape-Downloaded-At`。商城导出编号必须不在首次登记时私存的基线清单内。导出创建时间限提交前 5 秒至提交后 120 秒，下载完成时间不得早于提交或创建时间，停止时间不得早于下载完成。快照、编号、文件摘要及时间须与签发凭据时一致。旧单缺登记证据不可补签。
- `CAPTURE_REJECTED` 必须有 Functions 持久化的同一导出记录和文件拒收证据。仅凭上传错误、连接中断或处理超时不能签收。

`POST /api/p4/v1/tasks/{task_id}/bape-archive/retry` 仅允许对已确认导出的 BAPE 店 22 插件原单重新核对归档回执。原通用接口保持原有访问范围。

两者均使用原设备、租约和单独绑定失败原因的 `P4_STOP_V1`，不得带未导出声明或已有结果。仅在 Core 对原任务签收 `BAPE_EXPORT_REJECTED` 后，详情和列表返回 `FAILED`、`failure_reason` 及 `bape_rejection_reason`。无结果时不生成通过结论。

上海 SIT 店铺 22 仅本次原单允许按商城导出时点核价。Core 的 `lease-checks` 须在原归档范围内返回 `archive_only=true`、新授权的 `archive_ref` 和 `bape_export_snapshot=true`。继续使用原任务的 `input`、`bape-capture`、`bape-result` 和停止回执接口。采集元数据保持原格式，客户端不能指定核价口径或提交后续变化。P4 核对原任务、执行、原表与列映射、导出编号与时间、ZIP 和分卷，并以全部商品和规格重算清单及销售状态快照。在售编号按字符串顺序计算摘要。缺证或不符时不生成结论。

仅上述核价会在签收后的 `result.export_snapshot` 与包内 `summary.json` 的 `export_snapshot` 返回导出编号 `export_id`、北京时间 `exported_at` 和 `observed_at`、原件总数 `catalog_products` 和 `catalog_skus`、复核汇总相对原件的净变化 `on_sale_delta` 和 `sku_delta`、`changed_items_verified=false`。包内《核价说明.txt》同步列明两个时点和结论范围。事后汇总仅说明变化，无法确认具体变动或当前全店价格。价差和未核实项保留原有判定。
