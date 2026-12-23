---
document_id: OPS-PORTAL-DOCS-API-CONTRACT-MD
title: "Core消费者契约"
version: V0.1
status: REVIEW
created_at: 2026-11-09
updated_at: 2026-12-21
maintainer: "项目负责人实名待核实"
applications: ops-portal
related_adrs: "ADR-019 APPROVED；总体架构以文档中心为准"
---

# Portal消费的Core契约

## 计划维护期间的 Core 请求

Portal 仅在同源 Core 请求同时返回 503、`X-Ops-Maintenance: 1` 及 JSON 中 `status=maintenance`、`business_available=false` 时显示维护提示。普通 503、探针成功或网络错误不作为维护信号。此响应不会触发退出，也不会自动重交业务请求。未获明确响应的写请求仍需查询回执。

页面保留能安全保留的输入，允许手动检查。自动检查间隔依次为 5、10、20、30 秒，此后每 30 秒一次。恢复先读取 `/api/core/v1/me`，原账号、角色和当前工作范围通过核对后才能继续。会话过期或账号变化时清空旧工作区，角色或员工版本变化时重新加载。不得凭健康检查恢复业务。

## 公共工作台的调用范围

具体品牌的确认页、促销、采集、报表和核价流程见[原版专项约定](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/frontend/docs/API_CONTRACT.md)。这些入口没有编入公共工作站。旧的本机授权链接返回工作总览，旧复查结果链接进入执行记录，两者均不恢复原链接的任务参数，也不发起业务授权。管理中心保留通用统计与派发明细。

## 员工机连接候选

`/downloads` 仅在严格唯一的公开 `device_challenge`、`device_name` 参数下显示本人确认。未登录时，在点击公司统一登录前把这两项公开参数保存在当前标签会话；UAC按既有固定根地址返回后恢复同源 `/downloads`，不接受任意返回地址，不保存证明或认证凭据，仍须本人明确点击批准。

批准沿用 `POST /me/device-bindings/approvals` 的原操作号、幂等键和回执。发起前本机保存原请求；断线、刷新或结果未知仅回读原回执，不重新POST。核对 `employee-device-binding` 引用、本人、设备和版本后读回 `/me/device-bindings/{id}`，以 `OBJECT_VERIFIED` 确认。页面确认不等于客户端已经在线，在线由客户端真实心跳核验。

公共下载页只分发同源 Chrome 扩展。下载版本、路径和文件摘要由 chromeRelease.json 提供，扩展更新清单与归档中的 build.json 必须一致。0.2.8 只提供设备登记、心跳、暂停、恢复、解除与版本核对，不接收业务任务。设备注册必须本人确认，登录与设备授权分别核实。历史专用插件和桌面包保留在旧版本中，当前页面不引导下载。

## 新版工作站应用与任务

- `/workspace/workbench-p1` 至 `/workspace/workbench-p4` 使用当前员工品牌目录、品牌开通应用和 `view` 权限。切换品牌移除旧应用选择。旧业务深链继续走原拒绝或重定向路径。
- 全部品牌工作台使用 `GET /brands` 的已授权品牌、每品牌 `GET /applications?brand_id=…` 和 `GET /me/permissions?brand_id=…`。超管沿用单品牌有效成员核对。可见应用按品牌与当前工作台分组，权限失效的范围不展示，查询失败独立提示。此视图只提供进入单品牌工作台的链接。
- 创建弹窗向 `GET /me/workbench-task-entry` 核实登录员工的品牌、工作台与应用。仅允许下面列明的公共验收应用。已停用应用、专属促销参数、错误范围和过期授权均不能触发执行。
- `/workspace/execution-plans` 读 `GET /me/platform-tasks?status=scheduled`，沿用品牌、应用和游标筛选。`scheduled_for` 是已保存且匹配的计划时间，以北京时间显示。字段省略时明确提示暂无已核实的计划时间。页面读取本身不安排执行。

## 当前页面与接口边界

员工页面统一使用员工数字工作站，超级管理员页面统一使用管理中心。原品牌工作台和工具集的独立页面已退出导航。员工访问管理路径仍须通过超级管理员检查，服务端继续独立核对身份与权限。原审计和员工概览书签分别进入现有操作审计与员工管理。

本次只调整 Portal 对页面的组织。Core 与 Functions 的资源、任务、回执、文件及业务 API 继续遵循已登记的契约，无数据库变更。旧品牌书签收敛到员工工作站。独立业务页面与设备授权页面已从 Portal 移除。

审计页消费已冻结的 [Core 管理中台审计汇总与明细筛选 V1](https://github.com/srinnnn/ops-platform-docs/blob/4e3ff4a6055aeeced27e88e043082ee0ba30c2ee/docs/contracts/OPS_CORE_AUDIT_DASHBOARD_READ_CONTRACT_V1.md)，Core 合并基线为 `138792565819ffdd4f7844e5dde9a0496892efa4`。

- `GET /statistics/audit-summary` 返回北京时间日期、数据库查询时间、覆盖状态、三个总量及 24 小时桶。员工数为 null 时显示「暂不可统计」，未来小时留空。汇总错误时可独立重试。新版审计概览请求带 `X-Ops-Audit-Metrics: management`，读取 `totals` 中可选的 `management_event_count`（管理操作事件）与 `permission_change_event_count`（成功的权限变更事件）。旧 Core 不返回时显示「暂不可统计」。现有汇总趋势继续使用原字段。
- `GET /audit-events` 使用 `sort=occurred_at_desc`、左闭右开 RFC 3339 时间窗及各自的 Cursor。最新失败固定为所选自然日、`status=failed`、`limit=10`。普通明细支持时间与结果筛选。两个列表分页均不重新读取汇总。
- 三个读取任一返回 401 或 403 时清空页面结果和 Cursor，并取消在途请求。标签页恢复时依赖 Core 对每次读取重新鉴权。使用统计仍消费 `GET /statistics/usage`。
- 运行中项目、今日新建任务及工具发行等待相应服务契约。

V1 收尾联调固定 Core `5b97e4b8833ab0283e5fc8e116851d48849206ac`，API 前缀 `/api/core/v1`。工具从固定提交归档。三个管理读取依据文末 V1.1 专项批准，其余能力按各自契约和准入范围处理。

身份：GET /auth/login浏览器跳转，callback由Core处理；GET /me返回employee_id/name/status/is_superadmin/revision。401匿名，其他依赖失败不能假装未登录。POST logout 确认 logged_out 后清除本地身份。仅当 upstream_logout 为 BROWSER_REDIRECT_REQUIRED 且地址符合公司 SIT UAC 退出端点、参数与当前 HTTPS 根回调时，浏览器继续前往 UAC。令牌撤销不代表浏览器已退出。过期需要重新登录，不自动重放写入。

Cookie由Core持有，JS只读__Host-ops-core-csrf并发X-CSRF-Token；请求same-origin且拒绝重定向。Token/设备身份不进入浏览器存储。HTTPS/Origin由Core正常校验，无假员工头。

列表items + next_cursor，目录遍历到null；检测重复游标与100页上限，超限报错不静默截断。GET brands与applications?brand_id、me/permissions?brand_id形成品牌空间；校验权限响应员工和品牌绑定。

品牌目录和当前品牌应用/权限使用独立loading/error/success状态。目录失败不等于空品牌；当前品牌入口要求目录读取成功、品牌存在、应用有效，且当前授权含该应用在同一板块登记的 view 动作。应用授权清单和旧应用书签共享此判定。员工/品牌变化时立即隐藏旧上下文，取消旧请求，并拒绝迟到成功或失败覆盖；重新读取只发GET，不重放管理写入。

既有管理 POST/PATCH/PUT 使用 Idempotency-Key，修改带读取的 expected_revision。写请求收到 HTTP 202 时以 UNKNOWN 结束本次请求，保留门禁与原幂等键，等待可信的最终状态。Portal 不自动重试。自撤超管成功时按本人标识与安全整数版本通过 GET /me 核验，并刷新客户端身份。目录读回的 revision 必须是安全整数。HTTP 409 保留输入，UNKNOWN、断网和写请求中断不重放。开通及成员关系的修改须对应 PUT 契约正式批准后接入。

ApiError保留HTTP status、code、requestId、outcome和服务端严格boolean型retryable。code仅接受1–100字符大写字母/数字/下划线，否则使用HTTP状态码；request_id及解析失败时的X-Request-ID仅接受1–128字符字母/数字/点/下划线/横线，否则为空。未知outcome在写请求默认UNKNOWN、读请求默认NOT_APPLIED；缺失或非法retryable默认false。展示仅使用本地中文映射/脱敏code，不读取任意服务端message。retryable只是错误元数据，true也不触发自动重试；UNKNOWN写入继续锁定，先核对原结果。当前固定Core序列化retryable=false，true语义由单元响应测试覆盖，不声称来自该版本真实网络。

## 本轮固定版本核对

| 请求 | Portal消费与核对结果 |
|---|---|
| GET /me | employee_id/name/status/is_superadmin/revision；AuthProvider校验身份 |
| GET /brands | 普通员工工作台的有效授权品牌目录，支持 q/limit/cursor |
| GET /applications | 无brand_id仅管理员；品牌空间必须带brand_id，返回获授权应用分页 |
| GET /me/permissions | brand_id必需；employee_id/brand_id/permissions/authorization_revision绑定当前上下文 |
| GET /employees | 管理员分页；修改使用已读取revision |
| GET /employees/{employee_id}/uac-registration | 超级管理员按员工读取状态。核对返回的 employee_id；UNREGISTERED / PENDING / BOUND 分别显示未登记 / 待首次登录 / 已绑定。 |
| GET /admin/brands | 超管工作台及品牌管理使用，支持 q/limit/cursor。管理接口含停用记录，工作台只显示 ACTIVE |
| GET /roles | 角色分页，permissions使用module_id/application_id/action |
| GET /employees/{employee_id}/grants | 带brand_id；授权分页，撤销使用该授权revision；新增使用已读员工revision |
| GET /audit-events | 分页，筛选仅brand_id/actor_id/application_id；不虚构日期筛选 |
| GET /statistics/usage | items数组，无next_cursor；category/actor_id/brand_id/application_id/status/count；不将次数等同业务成功 |
| POST /files | Multipart 顺序为 brand_id、module_id、application_id、可选 task_id、可选 previous_file_id、file。使用幂等键，由浏览器生成 boundary |
| 文件元数据与下载 | GET /files/{id}/metadata?brand_id；POST /files/{id}/access-authorizations；GET /files/{id}/content?brand_id&authorization_id |

员工登记使用 Core `6ec9a47` 的契约。新增从 `POST /employees` 一次提交姓名和可选的 `uac_login`。补登记使用 `PATCH /employees/{employee_id}`，请求仅包含 `uac_login`、当前 `expected_revision` 和 `reason`。登记写入沿用 CSRF、幂等键和受控写入门禁；配置启用时沿用 Operation-Id。单独登记不递增员工版本，Portal 除核对员工记录外还读取登记状态；无法读回时保持现有核验流程。仅超管登记状态接口返回可选 work_id（登记的工号或拼音，登录后取已验证的 preferred_username）和 uac_id（已验证的 sub）。缺值时不回退到 employee_id。登记与超级管理员授权分别处理。

上一整改批次在 Core `0254aeca3edcf2ea475f8f76afb2def7ee9f6ec7` 完成静态核对与 47 次合成 HTTPS 请求。本批验证记录见实施状态。

SIT 浏览器继续使用同源 `/api/core/`。Portal Nginx 保留原始路径、查询及 Core 的认证响应。

文件上传遵循固定 Core 的 A 批契约。Core 在读取文件体前校验元数据与权限。Portal 处理 403、408 UPLOAD_TIMEOUT、409、413、422 和 503 UPLOAD_CAPACITY_UNAVAILABLE 等错误；成功后按文件 ID 和品牌读取元数据。下载申请 body={brand_id,operation:DOWNLOAD,reason}。使用 Core 返回的 authorization_id 和 expires_at 生成短时同源下载入口，过期时提示重新申请。Core 在下载时重新核验当前权限、授权归属与到期时间。

自动化只支持既有id详情，不提供浏览器注册/领取/报告/租约控制；执行完成≠业务成功。数仓只支持已知operation_id状态回读；缺字段目录时不开任意查询。

待跨仓契约包括资源与执行列表、数仓数据集与字段目录、可信 identity ref 来源、看板后端和工具包发行。

## 工作站品牌授权

工作站通过 Core 的 `GET /brands` 读取有效品牌。选定品牌后，查询该品牌的应用和当前员工权限。超管还须核对员工与该品牌的有效成员关系。展示范围按已开通应用、板块与应用上的查看权限决定。切换员工或品牌时重新核对授权。

## 管理读取专项 V1.1

专项批准绑定[中央契约](https://github.com/srinnnn/ops-platform-docs/blob/36c12d5067af2f6288642bb99a25ab9dc4f5daf9/docs/contracts/OPS_CORE_MANAGEMENT_READ_API_V1_CONTRACT.md)与 [Core 固定实现](https://github.com/srinnnn/ops-core/blob/f1c51175a0c5a75b1701a0b9f6ca7d43f0ec6b99/docs/API_CONTRACT.md)。Portal 仅对有效超级管理员展示这些管理入口，由 Core 逐次核验。

| GET 路径（省略 API 前缀） | Portal 消费 |
|---|---|
| `/brands/{brand_id}/application-openings` | `items/next_cursor`。展示 `configured/enabled/revision` 与 `application_active`。未配置的关系版本为 null。名称从独立应用目录按 ID 关联，目录失败或缺项单独显示。 |
| `/employees/{employee_id}/brand-memberships?brand_id={brand_id}` | 单对象。展示历史 `active`、关系 `brand_epoch`、当前 `current_brand_access_epoch`、`effective` 与真实 `revision`。无关系时 `active/brand_epoch/revision=null`。 |
| `/employees/{employee_id}/brands/{brand_id}/module-memberships` | `items/next_cursor`。按 Core 返回的 P1–P4 关系逐项展示独立版本与代次，提示上级成员失效。 |

绑定员工及品牌标识，响应越出当前读取范围时拒绝展示。目录与关系读取各自保留加载、失败和成功状态。401/403 使相关关系结果失去展示资格。

A/B2 的 Cursor 有效期为五分钟，每个值只提交一次。下一页加载保留已成功读取的记录。`422 CURSOR_INVALID` 或 `409 CURSOR_CONFLICT` 触发重新读取第一页。继续分页的网络或依赖故障弃用该 Cursor，保留已有记录及错误信息。`UNKNOWN` 维持未知状态，可从第一页发起独立读取。下一页 GET 的 Core 内部唯一运营写入为防重放台账 `cursor_consumptions`。

## 超管维护员工成员关系

「员工管理」与「员工授权」复用 Core 的成员维护接口。先选择员工、品牌与适用的板块，再读取当前关系及品牌授权代次。确认相关读取成功、目标在正确作用域内且允许写入后，超管可以提交「添加」或「恢复」。

| Core 写入接口（相对 /api/core/v1） | Portal 使用方式 |
| --- | --- |
| `PUT /employees/{employee_id}/brands/{brand_id}` | 添加或恢复该员工的品牌成员关系。 |
| `PUT /employees/{employee_id}/brands/{brand_id}/modules/{module_id}` | 添加或恢复同一品牌下的指定板块成员关系。Core 要求上级品牌成员关系有效。 |

请求提交 `active: true`、`expected_revision`（新关系取 0）、`expected_brand_epoch`、`reason`，沿用超管会话、CSRF 和每次写入独立的幂等键。回执必须匹配员工、品牌、板块、代次及预期新版本，随后只读核对关系有效性。兼容操作门禁保留待核验或写入结果未知的记录。新增应用个人授权在选定品牌和应用板块的两层关系都有效后开放，Core 继续校验应用开通与写入权限。

## PR #7 标签页记录与兼容恢复

PR #7 及尚未接入持久回执的写入沿用标签页兼容路径。发送 POST、PATCH 或 PUT 前，OperationGuard 在当前标签页的 sessionStorage 登记原 Idempotency-Key、操作类型和待核验状态。Core 回执明确成功时，记录可使用现有 GET 核验的对象标识、作用域标识和版本。会话记录只保存核验所需的非凭据标识、状态和版本。兼容恢复沿用原有只读接口。

普通目录按原记录编号和版本核验。授权读取还核对员工和品牌。文件使用同品牌文件元数据 GET 校验原文件版本。确认成功但读回失败时，可从管理中心重试读取。有效的下载授权签发回执直接驱动链接；缺失回执时保持原锁。Core 明确返回 NOT_APPLIED 或核验通过后释放锁。UNKNOWN、刷新时仍在途、存储损坏或存储不可访问均保守锁定。不存在按原幂等键通用查询结果的接口。

## 服务端操作回执

固定 Core `e465139fe06d7ded6a645701f33bcd39446072e9` 启用回执时，受保护的管理写入附带独立随机 `Operation-Id` 与 `Idempotency-Key`。上传另按专项配置启用。本人入口消费 `GET /operations`、`GET /operations/{operation_id}` 和 `PUT /operations/{operation_id}/acknowledgement`，由当前有效员工使用。其他消费者和操作继续走原接口。Core 决定员工门禁、可见结果和允许的确认方式。开启回执时，Portal 仍按当前管理员和标签页读取旧记录，并在提交前再次检查。旧 `applied` 记录只在原对象、作用域和版本读回匹配后清除。旧 `unverified` 维持锁定，通过原业务列表或管理审计人工核对。服务端空列表无法证明旧请求未生效。Portal 保留原记录，等待负责人处理，无界面解锁或重放入口。

Portal 按对象类型及作用域读取当前业务对象，并核对提交版本。自撤超管通过本人 `/me` 核对身份与版本，同版本超管标志由 Core 在确认事务内对照原提交证据。只有 Core 返回允许的结果知悉方式时展示知悉确认。查询失败或结果未知时保留限制，读回不会自动重发写入或确认。上传使用浏览器 FormData，元数据在前，唯一文件在最后，普通文件名中的字面百分号按 `%25` 发送。

## 员工工作站与管理中心

员工侧历史品牌字典继续使用 Core 品牌字段字典 API，需要品牌、P1 应用及 dictionary.read 授权。管理中心 `/admin/cockpit/dictionary` 独立读取 `GET /api/core/v1/admin/platform-dictionary?platform=tencent-youshu`，支持可选 `version`、`dataset` 查询，仅超级管理员可读，不加载品牌或P1应用权限。schema_version=2将候选分析入口datasets、页面名称ui_fields、模型配置model_fields、空名配置、来源sources、参考definitions和独立口径conventions分别返回。管理中心的收录总览只汇总平台最新资料。收录数据字段按各报表有名称字段的出现次数统计，去重后字段数按平台内非空的 model_field_id 统计。页面文字、导出列名和无名项分开显示。平台字段库可按栏目和报表查找，支持名称、字段编号、定义和报表原文搜索。模型编号和原始类型码不是物理列或查询键，未知属性显示待核实。仅matched引用可用于字段已证属性；reference_only保留相关参考提示，公告不自动映射同名字段。数据源未配置和当前未取得字段保留各自缺口。版本与完整目录SHA256固定在Core制品，可读取历史版本。维护通过审核版本化元数据文件并重新交付，无HTTP写接口。品牌字段设置仅在内存中演示命名和复制，刷新后恢复，不调用品牌接口、持久化或执行公式。

执行详情读取 timing.executionMs 与 timing.deliveryMs，单位为毫秒。缺少可靠时间证据时显示“暂无耗时数据”。效率分析按当前管理范围、北京时间完成日期和可用样本分别展示平均值和样本数。实际执行耗时不采用包含人工等待的交付时长代算。
员工通过 /api/core/v1/me/feedback 提交使用问题或改进建议，并分页读取本人的记录和处理回复。管理中心通过 /api/core/v1/admin/feedback 查看和处理，列表隐藏提交人身份。反馈列表显示历史提交。员工可提交工作站通用反馈，或选择品牌及具有查看权限的应用；后一种提交一并发送 brand_id 和 application_id。列表按 Core 回传的提交时名称显示品牌及应用。

员工从工作总览或执行记录进入“我的平台派发记录”。Portal 使用 GET /api/core/v1/me/platform-tasks，按品牌和应用筛选，游标每页 50 条。重新核对授权时隐藏旧数据，拒绝访问和成功读取空列表分别显示。管理员驾驶舱使用 GET /api/core/v1/admin/platform-task-summary，按北京时间创建日期统计；每个执行编号计一次，按品牌、应用、Core 派发来源对应的业务域及当前状态分组。旧服务没有返回可信业务域时可保留总数，分域统计须标明覆盖不足。两端使用 core_executions 来源。原生业务结果和按完成时间计算的耗时各有独立口径。

工作总览在输入关键词并搜索后传递可选 `q`，由 Core 在本人许可范围内按任务编号、执行编号或品牌展示名匹配。翻页保留 `q` 与当前品牌、应用和状态筛选，重新搜索或清除回第一页。新版搜索需与支持 `q` 的 Core 一起交付。

执行记录和执行计划在最新授权目录不再包含当前应用时，清除应用筛选及翻页游标，保留当前品牌和任务状态，重新读取 Core 裁决后的第一页。


任务列表、首页预览和“继续上次工作”只读取当前可见品牌范围的派发。单一品牌下同时核对应用查看权。每次目录复核也要重新读取已经结束的任务，不能沿用已撤权的详情与计数。执行完成与业务结果分别显示。

### 管理中心只读统计

系统监控向 Core 发起 `GET /api/core/v1/admin/runtime-status?from=YYYY-MM-DD&to=YYYY-MM-DD`。时间区间用于历史指标，Core 配置和数据库连接池来自本次请求所在实例。最近成功探测使用 Core 的 `database_pool.last_successful_probe_at`，旧版缺该字段时显示空值。Portal 另读同源 `/customize_health` 核对当前入口。响应缺字段、请求失败或权限变更都清除已显示的 Core 状态。未接监控源返回 `NOT_CONNECTED`，数值留空。

效率分析读取 `/api/core/v1/admin/execution-timing`，按北京时间日期与可选 `brand_id`、`module_id` 过滤。选择全部时间时保留 `to` 并省略 `from`。`timing_state` 和 `human_effort.state` 区分来源未接入、无有效样本和已有样本。精确机器运行耗时取 `execution_total_ms`。旧服务缺该字段或无有效样本时保留空值。人工工时只计入已确认基准、范围可比且有完成证据的样本。人工数据源不可用（UNAVAILABLE）时单独说明，仍可显示机器耗时。零基准时降低比例为空，投入增加时保留负节省。品牌运营复用 Core 派发统计，按品牌清单筛选，派发状态以 Core 记录为准。

### 工作流模板与创建任务入口

从「我的工作流」使用模板时，Portal 带入模板登记的品牌、工作台、应用及模板编号。创建任务页重新读取当前品牌权限、应用入口状态，以 `GET /api/core/v1/me/workflow-templates?brand_id=…&application_id=…` 查询当前员工可用模板。页面只选中范围相同且未归档的记录。切换品牌、工作台或应用会移除模板选择。当前基础版只支持选择模板和准备任务范围，历史执行仍沿用 Core 的发布门禁。

公共工作站只复用普通模板，预设内容无法识别时禁止使用或写回。未选择模板时，模板服务暂时不可用不影响正常创建。

业务运行页读取 `GET /api/core/v1/admin/business-outcomes`。必填参数 `from`、`to` 使用上海自然日，可按 `brand_id` 筛选。Portal 校验响应中的范围与请求一致。四个业务域分别提供覆盖状态与计数，整个平台的汇总取 Core 独立去重的 totals。只有 AVAILABLE 可展示数值，明确终态数为零时完成率留空。派发明细继续读取原派发接口。

效率趋势和业务域贡献读取 human_effort.weekly 与 human_effort.by_module；分组样本数和节省工时之和必须与同一响应的总览一致。无样本周不连线。

### A17 通用任务提醒接线

普通员工只使用当前本人已核实的飞书绑定。超级管理员须从当前范围的搜索结果中选择接收员工。开启提醒后，账号或授权变化会清除旧选择。公共创建请求沿用原任务的通知字段。

### A17 员工任务名称

`GET/PUT /me/executions/{execution_id}/display-name` 仅访问当前员工本人的授权执行。PUT仅发送 `{display_name}`，名称去首尾空白后为1–90个Unicode字符，不接受控制字符；执行编号和冻结信封保持不变。返回 `{execution_id,display_name,revision,updated_at}`；名称版本独立于执行状态版本。

### 基础平台合成验收应用（A23候选）

仅当原工作台入口返回 `entry=PLATFORM_VALIDATION`、`reason=AVAILABLE`，且当前应用为 `platform-validation` 时，原创建弹窗向 `/me/platform-validation/tasks` 提交 `{task_id,display_name,run_at?,require_confirmation,notification?:{recipient_id,remind_at?}}`。固定来源 `ops-platform-validation`，不接收员工、品牌或外部业务参数。通知和任务属于同一操作回执及事务，不再单独提交通知。本人目录 UUID、立即/定时语义不变。

任务和确认均先保存原 Operation-Id/Idempotency-Key，首次查原回执明确404时才允许一次提交；已尝试提交或结果未知后只读核对。COMMITTED 先用服务端 `result_ref` 读同一任务，核对本人、品牌、应用、任务及通知偏好，再确认 OBJECT_VERIFIED。`POST .../{execution_id}/confirmation` 仅发送已读 `expected_revision`，同一等待事件的续租不应使合法确认失效。明确 NOT_APPLIED 时只核对原操作号及类型，以 OUTCOME_ACKNOWLEDGED 确认后保存本地历史再解除待核对状态，不自动创建新任务或再次确认；任何读取、确认或存储失败均保留原凭证。

详情以 `synthetic_acceptance=true` 明示合成验收，展示确定性摘要凭据，不将其表示为真实品牌业务结果。通用历史仍按既有分页读取。最终部署、本人飞书送达及真实公司 UAC 验收不能由这些本机接口测试代替。


创建与确认分别按当前员工和品牌或执行编号互斥。核对过程中若原操作已被其他窗口移除或更换，停止提交。只有明确发生在首次回执查询、尚未发出写入的中止，才能以原编号继续首次提交。写入结果不明时，只核对原回执。
