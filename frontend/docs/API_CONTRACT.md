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

## P4 三品牌候选接线

三品牌创建弹窗保留任务名称、立即/定时和提醒，先完成原资料准备，再经原同任务 `dispatch` 或 `schedule {due_at}` 接口取得真实执行编号，沿已有名称和提醒接口分别核回执；结果未知不另建任务。仅同员工、品牌、应用、任务、标准和排期的服务端 `NOT_APPLIED` 事实允许恢复原提交；若服务明确 `NOT_SUBMITTED` 且尚未记录任何排期时间，则继续原本地记录的时间，不伪造服务端排期。已有任一服务端排期时间时仍需两处时间与原选择一致；HTTP 403、缺少防伪信息或本地错误本身均不证明未执行。

员工机仅采集、下载及上传。三品牌解析、映射、核价、汇总和结论均由 Functions 执行。Columbia 历史五类保留原表预览与人工确认，web 保留明确年份，coupon 保留款号范围预览。Rapido 上架后依据表沿原流程任选四类中的至少一份，保留人工跟随 0/1 映射。未确认 0 不补默认含义。[RAPIDO 浏览器优惠券候选](#rapido-platform)按本人原单回传，无需手工提交采集 JSON。实店派发和复核仍待验收。

任务结果显示服务端results/records及原判断依据、规则和映射记录，券timeReview只展示服务端快照。上架前后人工“已处理／特殊要求”绑定标准/结果摘要及expected_revision，保存成功读回后才更新，不改变原结论。上架前有冻结original三列表的未算任务可选调用generate-products，须同时具备execute与file.download，服务端同样校验；预览/下载只使用服务端生成字节，使用表沿同任务captures提交，原人工加工表路径保留。Columbia停止采集沿原检查点保留部分记录，同任务继续，不把停止当完整上传或关闭证明。

管理中心业务运行的P4详情使用`GET /api/core/v1/admin/review-collections`、`/summary`、`/{task_id}`；品牌和应用为必填范围，日期沿上海自然日。统计独立读取全量，翻页不改变总量。未接通、无数据与读取失败分别显示，不用0冒充未知；耗时仅使用`timing.executionMs/deliveryMs`已测整数值。可信结果、采集完整与归档状态分别核验；员工尚未确认的绑定只显示UNKNOWN。接口完整字段见Core API契约，本地通过不代表真实SIT已通过。

## 员工机连接候选

`/downloads` 仅在严格唯一的公开 `device_challenge`、`device_name` 参数下显示本人确认。未登录时，在点击公司统一登录前把这两项公开参数保存在当前标签会话；UAC按既有固定根地址返回后恢复同源 `/downloads`，不接受任意返回地址，不保存证明或认证凭据，仍须本人明确点击批准。

批准沿用 `POST /me/device-bindings/approvals` 的原操作号、幂等键和回执。发起前本机保存原请求；断线、刷新或结果未知仅回读原回执，不重新POST。核对 `employee-device-binding` 引用、本人、设备和版本后读回 `/me/device-bindings/{id}`，以 `OBJECT_VERIFIED` 确认。页面确认不等于客户端已经在线，在线由客户端真实心跳核验。

下载页只读取固定同源 `/assets/employee-client/0.3.0/manifest.json`；404显示未发布，网络或格式错误显示读取失败，不伪装未发布。仅接受明确的Windows x64、现有0.3.0原生客户端候选、实际未签名标识、40位固定源码、64位SHA256、严格小于60,000,000字节的正整数安装包大小和同源包含版本及摘要的精确EXE路径，拒绝旧0.2.0、模拟包、任意外链或额外字段。公司构建须逐字核对实际安装包和manifest后才归档进Portal镜像。页面显示实际版本、未签名及校验值；设备连接不授予业务执行权限，三品牌核价结论由中台生成。

## 新版工作站应用与任务

- `/workspace/workbench-p1` 至 `/workspace/workbench-p4` 使用当前员工品牌目录、品牌开通应用和 `view` 权限。切换品牌移除旧应用选择。旧业务深链继续走原拒绝或重定向路径。
- 全部品牌工作台使用 `GET /brands` 的已授权品牌、每品牌 `GET /applications?brand_id=…` 和 `GET /me/permissions?brand_id=…`。超管沿用单品牌有效成员核对。可见应用按品牌与当前工作台分组，权限失效的范围不展示，查询失败独立提示。此视图只提供进入单品牌工作台的链接。
- `/workspace/create` 选定工作台和应用后，读取 Core 的 `GET /me/workbench-task-entry?brand_id=…&application_id=…`。基础交付仅显示当前品牌、模块及应用的授权核对结果，不加载专项业务表单。范围不一致或出现非空执行入口时显示核对异常。
- 本机隔离构建模式 `local-biore` 对应 Core 隔离标签 `local_biore_entry`。只有当前员工的碧柔 P4 品牌、应用、查看、执行和上传权限均匹配，并且接口返回 `reason=AVAILABLE` 与 `entry=BIORE_REVIEW` 时，创建任务按钮才打开既有复查准备表单。该按钮不直接创建、派发或发送通知，此后的保存和执行由应用现有接口确认。进入复查准备时沿用立即或定时选择。可选模板的 `preset.sheet` 只来自当前员工可用的同品牌、同应用记录。只有输入文件存在该表且识别范围唯一时才预选，实际预览和提交继续使用这次上传的原表。授权重核期间保留输入并暂停发起下一次写入。已发出请求仍按原凭证回读。默认基础平台构建保持专项入口关闭。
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

碧柔复查应用的授权员工可从执行计划查看本人的 Core 排程。列表使用 `GET /api/core/v1/automation/my-review-schedules`，取消待执行计划使用 `POST /api/core/v1/automation/my-review-schedules/{schedule_id}/cancellations`。取消后重新读取列表。

员工侧历史品牌字典继续使用 Core 品牌字段字典 API，需要品牌、P1 应用及 dictionary.read 授权。管理中心 `/admin/cockpit/dictionary` 独立读取 `GET /api/core/v1/admin/platform-dictionary?platform=tencent-youshu`，支持可选 `version`、`dataset` 查询，仅超级管理员可读，不加载品牌或P1应用权限。schema_version=2将候选分析入口datasets、页面名称ui_fields、模型配置model_fields、空名配置、来源sources、参考definitions和独立口径conventions分别返回。管理中心的收录总览只汇总平台最新资料。收录数据字段按各报表有名称字段的出现次数统计，去重后字段数按平台内非空的 model_field_id 统计。页面文字、导出列名和无名项分开显示。平台字段库可按栏目和报表查找，支持名称、字段编号、定义和报表原文搜索。模型编号和原始类型码不是物理列或查询键，未知属性显示待核实。仅matched引用可用于字段已证属性；reference_only保留相关参考提示，公告不自动映射同名字段。数据源未配置和当前未取得字段保留各自缺口。版本与完整目录SHA256固定在Core制品，可读取历史版本。维护通过审核版本化元数据文件并重新交付，无HTTP写接口。品牌字段设置仅在内存中演示命名和复制，刷新后恢复，不调用品牌接口、持久化或执行公式。

执行详情读取 timing.executionMs 与 timing.deliveryMs，单位为毫秒。缺少可靠时间证据时显示“暂无耗时数据”。效率分析按当前管理范围、北京时间完成日期和可用样本分别展示平均值和样本数。实际执行耗时不采用包含人工等待的交付时长代算。
员工通过 /api/core/v1/me/feedback 提交使用问题或改进建议，并分页读取本人的记录和处理回复。管理中心通过 /api/core/v1/admin/feedback 查看和处理，列表隐藏提交人身份。反馈列表显示历史提交。员工可提交工作站通用反馈，或选择品牌及具有查看权限的应用；后一种提交一并发送 brand_id 和 application_id。列表按 Core 回传的提交时名称显示品牌及应用。

员工从工作总览或执行记录进入“我的平台派发记录”。Portal 使用 GET /api/core/v1/me/platform-tasks，按品牌和应用筛选，游标每页 50 条。重新核对授权时隐藏旧数据，拒绝访问和成功读取空列表分别显示。管理员驾驶舱使用 GET /api/core/v1/admin/platform-task-summary，按北京时间创建日期统计；每个执行编号计一次，按品牌、应用、Core 派发来源对应的业务域及当前状态分组。旧服务没有返回可信业务域时可保留总数，分域统计须标明覆盖不足。两端使用 core_executions 来源。原生业务结果和按完成时间计算的耗时各有独立口径。

工作总览在输入关键词并搜索后传递可选 `q`，由 Core 在本人许可范围内按任务编号、执行编号或品牌展示名匹配。翻页保留 `q` 与当前品牌、应用和状态筛选，重新搜索或清除回第一页。新版搜索需与支持 `q` 的 Core 一起交付。

执行记录和执行计划在最新授权目录不再包含当前应用时，清除应用筛选及翻页游标，保留当前品牌和任务状态，重新读取 Core 裁决后的第一页。

## 历史业务页面及接口约定

下面保留既有业务接口、参数和交接协议，供维护服务端和其他消费者时查阅。这里的工作台、工具集、任务页和本机授权页描述的是已下线版本的行为。

### 碧柔 P4 消费端与任务统计

Portal 根据本轮授权实现候选接口。P4 的标准、分页、回查及归档字段须在 SIT 启用前与提供方逐项核对。下表记录 Portal 实际读写格式。评审依据为 [P4 任务草案 #19](https://github.com/srinnnn/ops-platform-docs/pull/19)、[归档约定 #23](https://github.com/srinnnn/ops-platform-docs/pull/23)、[P1 指标 #20](https://github.com/srinnnn/ops-platform-docs/pull/20) 和 [P4 指标 #21](https://github.com/srinnnn/ops-platform-docs/pull/21)。

试点范围为碧柔 `f394db42f21dc0b14546113c6bad3224`、应用 `p4-biore-review`、工具 `biore`。Core 返回的品牌开通和员工有效权限控制入口，创建按钮使用 `execute`。P4 服务须独立验证会话和当前操作授权。接口使用同源会话。写入沿用 CSRF，任务创建携带稳定的 `Idempotency-Key`。

| P4 路径（相对 /api/p4/v2） | Portal 消费约定 |
|---|---|
| GET /standards | 按 brand_id、application_id、tool 查询。items 每项含 standard_id、version、sha256、name、available。兼容已存在的标准查询。网页复查以本次预览冻结的摘要为准。 |
| POST /tasks | 发送上述范围、shop_id、operation=review、standard 对象（standard_id、version、sha256）、input_manifest_ref。以返回的 task_id 读取详情。 |
| GET /tasks | 同一范围按当前员工查 items、next_cursor，可传 cursor。未知提交以原 idempotency_key 查询，须唯一命中、键相同且分页结束，再查详情。无法唯一核对时保留创建锁。 |
| GET /tasks/{task_id} | 核对 task_id 和当前员工、品牌、应用归属。execution_state、review_outcome、archive_state 分别显示。候选归档字段 original_file_id 和 result_file_id 对应原表、结果包。PENDING 双空，PARTIAL 一份已收到且另一份显式 null，ARCHIVED 需要两个不同的有效 ID。缺字段或矛盾状态显示待确认。 |

员工下载沿用 Core `POST /api/core/v1/files/{file_id}/access-authorizations`，提交 brand_id、operation=DOWNLOAD、reason 和原授权申请幂等键。Portal 核对 file_id、authorization_id、expires_at 后，通过同源 `GET /api/core/v1/files/{file_id}/content?brand_id=…&authorization_id=…` 获取二进制。Core 在读取时复核员工、文件归属、下载权限和期限。

超管会话读取 `GET /api/core/v1/statistics/task-summary`。响应消费 date、timezone、sources、coverage、totals。每源使用 module_id、source、brand_id、application_id、as_of、status 和 coverage.metrics。三个计数为 created_task_count、queued_task_count、running_application_count。来源范围匹配、统计时点属于上海当天且在五分钟内、该指标标为 AVAILABLE 时才显示非负整数。试点总计取 Core totals，各源未完整确认的指标保留待确认。当前映射按 Core 的 `codex/core-p1-p4-sit-v1` 开发工作树核对，SIT 版本待固定。


#### BIORE_WEB_REVIEW_V1 员工网页接口

以下是三仓功能分支联调使用的 P4 v2 接口，位于同源 `/api/p4/v2`。写请求携带 `X-CSRF-Token`，员工身份来自已验证的会话。P4 本机 v1 维持兼容。

| 请求 | 网页使用的数据和行为 |
|---|---|
| GET /device | READY 才可确认开始。OFFLINE、UNAVAILABLE 提供品牌工具集及配对指引。 |
| POST /tasks/drafts | 在上传时传 filename、size、sha256 及稳定幂等键。P4 登记任务意图并返回 task_id。未知结果时用原幂等键查本人的任务列表。 |
| PUT /api/core/v1/service-task-bindings/{id} | 网页用当前员工会话绑定上传所得任务。请求体为 module_id、brand_id、application_id。确认派发或恢复预览时可按原任务续授权。 |
| PUT /tasks/{id}/original | 绑定后发送 ≤10 MiB 的 XLSX 原始字节。响应 source 包含 Core file_id、sha256、name、size 以及 sheets、options 和 recommended_id。选项中的 item_rows 是商品行数量，可选 row_numbers 是具体行号。 |
| POST /tasks/{id}/preview | 使用工作表、列映射、行范围、北京时间活动期、店铺、价格容差和余券阈值，可指定加赠来源表。响应提供可确认的预览引用和标准摘要。 |
| PUT /tasks/{id}/confirmation；POST /tasks/{id}/dispatch | 点击开始时以 input_manifest_ref 冻结预览，收到确认后才以同一 task_id 请求派发。超时后查任务状态并接续原确认或派发。 |
| GET /tasks/{id}；GET /tasks?idempotency_key=… | 详情和列表支持上传、确认和执行状态。列表的 source 为简明原表元数据，详情包含工作表和映射候选，供刷新恢复。归档单独使用 archive_state、original_file_id、result_file_id。 |

权限及文件内容由服务端核验。旧任务保持详情兼容。旧标签页若已提交旧版创建请求，仍可按原键查询、用原输入重试并沿既有链路恢复。

#### BIORE_CORE_PERSISTENCE_V1 品牌工具集接口

Portal 在员工有权访问的碧柔品牌详情使用同源 Core 接口。Core 使用当前会话核验对应品牌与应用权限。

| 请求 | 网页使用的数据和行为 |
|---|---|
| GET /api/core/v1/brand-toolkits/{brand_id} | 核对 brand_id 和 items。只读取 biore-worker、biore-chrome，available=true 时校验 version、size、sha256 与下载路径。未发布时保留组件和安装说明。 |
| GET /api/core/v1/brand-toolkits/{brand_id}/{component}/content | 通过与目录匹配的同源路径下载 ZIP。Core 在返回文件前复核权限、大小与 SHA-256。 |

上海 SIT 先部署 Core 工具集接口及安装包，再更新 Portal。新版 Portal 使用 Core 目录及下载链接。旧链路保留期间，旧 Portal 继续依赖原 P4 接口。切换 P4 网页运行配置后，生产下载统一走 Core。

### 首批上海 SIT 试点

品牌工作区经 Core 应用目录和当前权限决定入口。P4 应用 `p4-anf-hco-review` 分别按 ANF 与 HCO 的品牌授权使用 `/api/p4/v1/tasks`，由员工执行端处理活动复查。应用 `p4-bape-price-verification` 使用 `/api/p4/v1/bape/price-verifications` 的表头预览、文件提交及任务读回。两项均按品牌和应用从 `/api/p4/v1/pilot-shops` 读取店铺。查看与交付时核对任务范围，文件由 P4 申请 Core 授权后下载。

碧柔 P1 应用 `p1-biore-daily-report` 从工作站应用目录和数据工作台直接打开同源 `/p1/{brand_id}/{application_id}/`。旧品牌详情链接在核对当前授权后也进入日报。Portal 上海 SIT 配置将此路径转至现有共享业务 upstream。P4 v2 碧柔路由继续由同一 upstream 处理。

P4 已暂存文件的回执未确认时，工作台可调用 `POST /api/p4/v1/tasks/{task_id}/archive/retry` 补交，保持原 task_id 和 operation_id。

ANF、HCO 和 BAPE 的复查工作区链接到各自品牌的工具集。Portal 从 `/api/core/v1/application-toolkits/{brand_id}/{application_id}` 读取 Core 授权目录。ANF/HCO 对应 `p4-anf-hco-review`，目录包含 `anf-hco-review-tool` 和 `p4-pilot-worker`。BAPE 对应 `p4-bape-price-verification`，兼容仅包含 `bape-v24` 的旧目录，并接收已发布的 `p4-pilot-worker`。

Portal 核对品牌、应用、组件、文件版本、大小、SHA-256 和同源下载路径后展示下载。目录出现意外组件、重复组件或跨品牌路径时整体拒绝。Core 下载时复核当前员工权限和文件字节。

### ANF/HCO 与 BAPE 跨电脑复查

AF/HCO 使用原表创建员工机复查任务时，先由 `GET /api/core/v1/me/device-bindings` 核对本人开启后台接收的在线电脑。确认创建后，仅在本页仍持有本次选择、任务和执行编号均回读一致时，向 `POST /api/core/v1/automation/my-review-starts` 提交 `binding_id, resource_generation, brand_id, application_id, task_id, execution_id`。同一执行编号、同一选择可核对原回执。登记成功后无需再次打开员工机。模板、外链和恢复记录不能自动授权。

员工打开 AF/HCO 原任务和本机授权确认页时先读 `GET /api/core/v1/me/review-collections/{task_id}`。仅 `QUEUED`、执行编号已核实、`start_status=MANUAL` 且未等待商家登录时显示手动入口。已登记、同店占用、过期或无法核实时不再授权。确认时状态变化则回看原任务。同一笔任务 `AUTH_EXPIRED` 且采集为 `WAITING_LOGIN` 时继续轮询，直到商家登录完成、任务终止或出现查询错误。

Portal 从原 P4 接口读回当前员工和品牌应用的任务。对有 `execute` 权限且状态为 `QUEUED` 的任务，Portal 以当前品牌和应用调用 `GET /api/core/v1/automation/my-review-resources?brand_id=…&application_id=…`。只有返回布尔值 `portable_review_available: true` 才显示本机入口。旧 Core 未返回该字段、响应失败或品牌未开启短期授权时，任务查看和本品牌工具集继续可用。

`ops-p4-review://start?brand_id=…&application_id=…&task_id=…` 只交给本机执行程序三个业务标识。已安装的程序在浏览器打开同源 `/p4/connect#brand_id=…&application_id=…&task_id=…&code_challenge=…`。通过 SHA-256 得出的公开挑战使用无填充 base64url。

员工确认后，Portal 用公司登录的同源会话及 CSRF 头调用 `POST /api/core/v1/automation/my-review-session-grants`，发送四个字段 `brand_id`、`application_id`、`task_id`、`code_challenge`。成功响应含 RFC 3339 格式的 `expires_at`。Core 核验员工当前授权及任务状态。执行程序凭自身持有的验证值单独领证。Portal 无设备凭据或领证响应。

遇到 `409 REVIEW_TASK_NOT_QUEUED` 或 `503 REVIEW_CLOSURE_TRUST_UNAVAILABLE`，页面提供原任务的进度入口。保留原任务 ID，授权请求超时或回执无效时先回原任务核对，前端不自动重复提交。授权页的「返回任务」打开 `/brands/{brand_id}/applications/{application_id}?task_id={task_id}`，工作台通过 P4 再查同一任务及同一范围。碧柔复查沿用现有 P4 v2 入口。

上海 SIT 的 ANF/HCO 复查下载目录只接受一个 `p4-pilot-worker`，两个品牌的下载各自鉴权。旧版双包目录不会被当作独立安装包显示。

ANF 新品排序只从中台归档任务确认方案摘要，POST 到任务的 execution 接口。按当前品牌和任务打开统一员工工具，领取和保存分别受 P3 权限及员工会话约束。已领取的任务只能继续回传或核对，HCO 保留原预览。

### 业务接口

Portal 以当前员工在对应品牌、应用上的操作权限显示入口。碧柔日报由其品牌应用路径下的 api/runs 提供近期记录，以 job_id 打开原记录。ANF/HCO 使用同品牌应用下 api/daily-reports 查询和提交；写入需要 execute 和 file.upload，创建携带 Idempotency-Key，恢复通过 POST 到原 task_id 的 resume。配置冲突须核对原任务。仅 TASK_WORKSPACE_IDEMPOTENCY_CONFLICT 允许人工确认后换提交编号。

安踏精确货号查询使用 POST /workbench/p2/api/vector/search?brand=ANTA。构建时 VITE_P2_ANTA_BRAND_ID、VITE_P2_ANTA_APPLICATION_ID、VITE_P2_ANTA_SEARCH_ACTION 必须与目标环境的实际登记匹配。配置工作台通过 /api/p3/v1/brands/{brand_id} 调用 bape-price-previews 或 anf-hco-sort-previews。两类调用均依赖同源网关及服务端授权。合成样表入口仅在 VITE_WORKSTATION_SAMPLES=true 的本机验收构建启用。
本机节点 4 服务通过 GET /api/workstation/automation 返回当前员工的 plans、templates、reminders。POST 接受 schedule、approve、cancel、saveTemplate、deleteTemplate 和管理员 publishTemplate。请求携带同源 CSRF，schedule 以 requestId 避免重复创建，批次内每个货号保有独立编号、状态和回执。执行时复核品牌、应用和操作范围。该路由当前只由本机验收服务提供。

RAPIDO 原只读预览模式在应用 `p3-rapido-promotion` 已启用且有 `view` 权限时，通过同源 POST `/api/p3/v1/brands/{brand_id}/rapido-promotion-previews` 请求常规促销草稿。提交的档期使用北京时间并精确到秒。仅在品牌、应用、规则、商品、草稿状态与本次请求相符且无写入时展示。详见 [P3 契约](../../functions/p3/docs/API_CONTRACT.md)。刷新授权后只允许恢复同一工作范围的输入，不沿用旧预览。

本地工作台通过 `WORKSTATION_RAPIDO_CORE_FIXTURE` 接入测试程序后，仅在 `127.0.0.1` 且对应应用已启用、标记 `promotion_simulation=true` 并具有 `view` 和 `execute` 时显示模拟操作。P3 预览后确认版本，分别显示版本确认和模拟配置读回结果。P4 的 `p4-rapido-review` 按 `promotion={activity_id}/{version}` 定位本人的确认记录，从列表取回摘要。打开详情只读取标准和已有记录，点击“重新取数并复查”才发起新比对。请求与响应见[本地模拟接口](../../functions/p3/docs/API_CONTRACT.md#rapido-simulation)。

<a id="rapido-platform"></a>
### RAPIDO 中台工作台（源码候选，未部署）

沿用员工工作站的配置工作台与复查工作台。按品牌查询的应用目录须返回 `promotion_platform:true`，应用启用且本人有 `view`，与下方本机标记互斥。更新活动列表、创建预览、确认版本、重新取数复查分别核对相应应用的 `execute`。切换员工、场次或授权后不复用旧预览或迟到的响应。

按[中台接口](../../functions/docs/API_CONTRACT.md#rapido-platform)提交当前员工编号。打开时先读本人已保存的场次，P3 回读当前版本，P4 回读历史报告。更新活动列表和发起复查时，收到 202 后仅将读取任务编号和员工编号通知插件，依据原任务的服务端状态更新页面。员工插件仅在指定上海 SIT 来源的 RAPIDO 工作台接收请求。中断后先查询原记录，换版冲突需重新取数。

P3 使用[本场模板或手工输入](../../functions/p3/docs/API_CONTRACT.md#rapido-platform)预览，确认前核对范围和档位。P4 只读历史时不触发新比对。完成取数仍须查看报告中的差异及待核原因。

优惠券立即任务另在原创建入口选择本人就绪的 Chrome。逐单授权后按执行编号、设备绑定及代次查回原授权。结果不明时只核对原单。归档未确认时在原任务调用 `POST /api/p4/v1/tasks/{task_id}/coupon-archive/retry`。优惠券逐项人工复核及最新归档确认后才可结束。原员工机、定时任务与其他品牌路径保留。

<a id="rapido-standard"></a>
### RAPIDO 本机标准文件与自动比对

仅在 [本机专用工作台](../../docs/RAPIDO_PROMOTION_REVIEW_PLAN.md#standard-workbench)的员工入口使用。应用标记 `promotion_standard=LOCAL` 表示实店只读，`SAMPLE` 表示文件演练。两者与 `promotion_simulation=true` 互斥。实店模式由已授权的 Ego 列表页启动，仅启动时完成授权的浏览器会话可读取业务数据。注销后授权失效。

在 RAPIDO 原配置入口，启用的 `p3-rapido-promotion` 需有 `view` 和 `execute`。进入时读取当前版本，选择文件只预览，操作人员显式确认后核对返回版本和摘要。确认结果不明时先读回当前版本。手工预览不生成确认记录。详见 [P3 文件接口](../../functions/p3/docs/API_CONTRACT.md#rapido-standard)。

P4 沿用已启用且具有 `view` 和 `promotion_observation=true` 的 `p4-rapido-review`。每次打开同源 POST `/api/p4/v1/rapido/promotion-observation`，使用本机会话、匹配的 `Origin` 和 `X-CSRF-Token`，无查询参数，`application/json` 正文固定为 `{}`。单场模式与启动时的双品牌快照比对。

同一入口标记 `promotion_live=true` 时，分别同源 POST `/api/p3/v1/rapido/standard/activities` 和 `/api/p4/v1/rapido/activities`，以空对象获取获准场次。单场操作在 `X-Rapido-Activity` 传所选编号。打开 P4、切换或重新复查时独立取数，页面不传商家数据或确认版本。当前确认版本发生变化或取数失败时不展示旧结果。

多场响应的 `coverage` 表示应参加范围，可为 `RAPIDO`、`RAPIDO_BEANPOLE` 或 `UNCONFIRMED`。商品品牌筛选汇总 `brand_evidence` 不能代替独立定稿。存在比对时另列 `exclusion_check` 和 `brand_check`。部分品牌待核时，已按商品编号和货号逐件核实的越界项仍列入参加品牌差异。选择器沿用该场最近一次有效实况档期，独立版本保留原标准档期。

取数中确认版本改变返回 409 `STANDARD_CHANGED`，按新版重新取数。其他校验冲突返回 409 `STANDARD_CONFLICT`。商家列表连接断开返回 503 `READER_DISCONNECTED`，原连接页重新配对后，仍在等待的复查页发起一次新的同场只读请求。重连通知不携带活动、权限或复查结果。

两种文件模式均在下方报告字段基础上增加 `mode` 和 `comparison`。实店来源为 `MERCHANT_READ_ONLY`，演练来源为 `SAMPLE_READ_ONLY`。没有确认版本时 `comparison=null`。有版本时返回 `record`、设置差异 `differences`、少选 `missing_codes`、多选 `extra_codes`、标准排除但已选 `excluded_selected` 和待核实原因 `issues`。选品明细有缺行或歧义时，`selection_issue` 说明原因，相关数量为 `null`，不据空数组判定货号一致。排除清单尚未独立核验，整场保持 `outcome=UNKNOWN`。

<a id="rapido-observation"></a>
### RAPIDO 常规促销独立只读报告（本地）

[专用本地工作台](../../docs/RAPIDO_PROMOTION_REVIEW_PLAN.md#observation)与模拟环境分开启动。员工在 `127.0.0.1` 查看 RAPIDO 时，已启用的 P4 应用 `p4-rapido-review` 需有 `view`、标记 `promotion_observation=true` 且未启用模拟。管理员入口不提供报告。

同源 `POST /api/p4/v1/rapido/promotion-observation` 只读本机文件。请求无查询参数，携带员工会话、匹配的 Origin 和 `X-CSRF-Token`，`Content-Type` 为 `application/json`，正文固定为 `{}`。不接收活动、标准、文件路径或商家凭据。服务端核验文件 SHA-256、活动登记、两次详情摘要和查询记录，返回前再次核对会话与查看权限。

成功时仅返回报告，`source=MERCHANT_READ_ONLY`，`outcome=UNKNOWN`。包含采集时间、活动、档期、阶梯、商品范围及数量、品牌名称线索和十项 SOP 对照，不含商品明细。采集时间以 UTC 返回，界面按北京时间显示。仅 `coverage=RAPIDO_BEANPOLE` 表示双品牌共用，`UNCONFIRMED` 表示归属待核实。此模式不读取 P3 文件版本，不返回 `mode` 或 `comparison`，整场待核对。

请求格式错误返回 400，未登录或拒绝访问返回 401 或 403，报告不可用返回 503。报告不完整、请求失败或权限失效时不得展示成功结论。

### 管理中心只读统计

系统监控向 Core 发起 `GET /api/core/v1/admin/runtime-status?from=YYYY-MM-DD&to=YYYY-MM-DD`。时间区间用于历史指标，Core 配置和数据库连接池来自本次请求所在实例。最近成功探测使用 Core 的 `database_pool.last_successful_probe_at`，旧版缺该字段时显示空值。Portal 另读同源 `/customize_health` 核对当前入口。响应缺字段、请求失败或权限变更都清除已显示的 Core 状态。未接监控源返回 `NOT_CONNECTED`，数值留空。

效率分析读取 `/api/core/v1/admin/execution-timing`，按北京时间日期与可选 `brand_id`、`module_id` 过滤。选择全部时间时保留 `to` 并省略 `from`。`timing_state` 和 `human_effort.state` 区分来源未接入、无有效样本和已有样本。精确机器运行耗时取 `execution_total_ms`。旧服务缺该字段或无有效样本时保留空值。人工工时只计入已确认基准、范围可比且有完成证据的样本。人工数据源不可用（UNAVAILABLE）时单独说明，仍可显示机器耗时。零基准时降低比例为空，投入增加时保留负节省。品牌运营复用 Core 派发统计，按品牌清单筛选，派发状态以 Core 记录为准。

### AF/HCO 原表准备与恢复

当前创建弹窗仅在原 AF/HCO 品牌、`p4-anf-hco-review`、查看、执行及上传权限匹配，并且 Core 返回 `AVAILABLE` 与 `ANF_HCO_REVIEW` 后进入原表准备。进入时固定任务名称、立即或定时选择和已核实的提醒对象；重新核权会暂停写入并保留准备，明确失权后卸载。其他三品牌继续原 `P4_COLLECTOR_REVIEW` 入口，五品牌共用下述通知规则。

原表经 `POST /api/p4/v1/anf/workbook-preparations` 一次上传；恢复通过同路径 GET 的原 `idempotency_key` 查询。仅当用户再次点击读取且确认原草稿为 `NOT_STAGED`、未冻结、身份及文件一致，才允许原键补传。可先选择已核对的工作表、标记与列，读取列值、预览与提交须等原件核验通过。其余状态不补传。筛选与预览沿现有接口传 `{preparation_id,selection}`，选择员工机执行时向 `POST /anf/workbook-preparations/{id}/freeze` 提交 `{parameters,preview_sha256}`，沿用原准备键和同一任务。丢响应时先读原准备或任务，不能新建键重复上传、冻结或派发。员工机的 `GET /tasks/{id}/input/prepared` 仍须有效设备租约、已冻结及已核验原件，不由页面直接读取。

准备页的 AF 模板保存包含 `kind=af-hco-review`、`schema_version=1`、原参数与筛选列表头；模板不保存文件、账号或授权。草稿按员工和品牌带到原模板页，保存、归档或断线恢复均核对原提交记录。使用时重新选择原表并核对表头及本次预览。AF 详情独立展示原任务的采集、结论和归档状态，管理中心原三品牌监控保持现有契约。

### 工作流模板与创建任务入口

从「我的工作流」使用模板时，Portal 带入模板登记的品牌、工作台、应用及模板编号。创建任务页重新读取当前品牌权限、应用入口状态，以 `GET /api/core/v1/me/workflow-templates?brand_id=…&application_id=…` 查询当前员工可用模板。页面只选中范围相同且未归档的记录。切换品牌、工作台或应用会移除模板选择。当前基础版只支持选择模板和准备任务范围，历史执行仍沿用 Core 的发布门禁。

业务运行页读取 `GET /api/core/v1/admin/business-outcomes`。必填参数 `from`、`to` 使用上海自然日，可按 `brand_id` 筛选。Portal 校验响应中的范围与请求一致。四个业务域分别提供覆盖状态与计数，整个平台的汇总取 Core 独立去重的 totals。只有 AVAILABLE 可展示数值，明确终态数为零时完成率留空。派发明细继续读取原派发接口。

效率趋势和业务域贡献读取 human_effort.weekly 与 human_effort.by_module；分组样本数和节省工时之和必须与同一响应的总览一致。无样本周不连线。

### A17 通用任务提醒接线

员工勾选“通过飞书提醒我”后，通过 `GET /me/task-notification-self?brand_id=...&application_id=...` 自动取得登录员工已核实的本人绑定，AF、HCO、BAPE、Rapido、Columbia 复查默认选中本人。可按姓名或工号搜索并多选同品牌应用内有查看权限的在职员工。未关联显示原因。使用上次接收人时 GET /me/task-notification-last，由 Core 重查范围及绑定。其他应用普通员工仍仅可选本人。超级管理员通过 `/me/task-notification-employees?brand_id=...&application_id=...&q=...` 搜索并选择员工，不能手填收件标识。仅唯一有效的本人绑定可以提交；未绑定、重复绑定或读取失败时阻止带提醒提交。创建入口保存品牌、应用、员工及授权快照；范围或授权快照改变立即撤销旧选择。五品牌复查定时由服务端向本人提前五分钟提醒，其他定时执行传明确 RFC3339 提醒时间；立即执行省略 `remind_at`，由配对 Core 0023 记录立即语义，前端不生成伪定时。

既有本机复查入口确认并取得真实 `execution_id` 后，调用 `POST /me/executions/{execution_id}/notifications`，五品牌复查勾选提醒后提交 `{recipient_id,include_result:true,additional_recipient_ids?,remind_at?}`，首位以外至多再选 19 人。回读时一并核对完整名单与结果提醒选项。仅本人通知附登录后可见的结果入口，其他同事仅收到授权摘要。详情从同路径 /history 读取投递状态，仅对明确拒绝且无消息编号的记录确认后 POST /retry，待确认只读原回执。员工管理通过 /employees/{employee_id}/feishu-identity 查看状态，/recheck 重新匹配，/revoke 按当前关联编号和版本撤销。其他应用继续提交 `{recipient_id,remind_at?}`，携带持久保存的 `Operation-Id` 与 `Idempotency-Key`。首次响应和同键重放响应不视为送达证明：读取原 `/operations/{operation_id}` 的 COMMITTED 回执，再 GET 同执行通知核对原接收人、时间和模式，按服务端 `result_ref.execution_id` 核对对象及版本并完成 OBJECT_VERIFIED，释放写入门禁。通知 ACCEPTED、UNKNOWN、SUPPRESSED 等保持 Core 原语义，页面保存成功不等于飞书送达。

断线恢复仅查询原操作回执；PENDING/UNKNOWN/NOT_APPLIED 不自动换键重送。原回执不存在时才使用原键提交。草稿POST响应丢失后按原草稿键与文件身份恢复并绑定准备设置，历史任务不能继承新任务的接收人。默认基础版仍拒绝未发布历史业务入口；本机 local-biore 接线不代表专项发布获准。


### A17 员工任务名称

`GET/PUT /me/executions/{execution_id}/display-name` 仅访问当前员工本人的授权执行。PUT仅发送 `{display_name}`，名称去首尾空白后为1–90个Unicode字符，不接受控制字符；执行编号和冻结信封保持不变。返回 `{execution_id,display_name,revision,updated_at}`；名称版本独立于执行状态版本。

创建弹窗的名称随原准备记录和confirmation journal保存。取得原执行号后先保存名称、读回COMMITTED回执和同执行名称，并确认OBJECT_VERIFIED释放门禁，再保存该任务的提醒。名称请求和提醒请求分别持有原Operation-Id/Idempotency-Key；UNKNOWN只能查原操作，不重新派发业务。名称回执operation_type为execution.display-name.update，result_ref.type为execution-display-name、id为执行号。`/me/platform-tasks`、详情及搜索使用Core返回的display_name；旧执行无名称时保留原任务编号显示。通知正文采用Core保存的名称。配对Core须显式完成0024迁移，前端不操作数据库。

原名称或提醒操作回执明确为NOT_APPLIED时，页面保留原任务并提供对应重新登记动作。点击后再次读取原回执，仅仍为NOT_APPLIED才先持久保存该未应用步骤的新Operation-Id和Idempotency-Key，再向同一执行登记同一内容；原失败回执由Core继续保留。PENDING或UNKNOWN不能换键、重送或再次派发。

### 基础平台合成验收应用（A23候选）

仅当原工作台入口返回 `entry=PLATFORM_VALIDATION`、`reason=AVAILABLE`，且当前应用为 `platform-validation` 时，原创建弹窗向 `/me/platform-validation/tasks` 提交 `{task_id,display_name,run_at?,require_confirmation,notification?:{recipient_id,remind_at?}}`。固定来源 `ops-platform-validation`，不接收员工、品牌或外部业务参数。通知和任务属于同一操作回执及事务，不再单独提交通知。本人目录 UUID、立即/定时语义不变。

任务和确认均先保存原 Operation-Id/Idempotency-Key，首次查原回执明确404时才允许一次提交；已尝试提交或结果未知后只读核对。COMMITTED 先用服务端 `result_ref` 读同一任务，核对本人、品牌、应用、任务及通知偏好，再确认 OBJECT_VERIFIED。`POST .../{execution_id}/confirmation` 仅发送已读 `expected_revision`，同一等待事件的续租不应使合法确认失效。明确 NOT_APPLIED 时只核对原操作号及类型，以 OUTCOME_ACKNOWLEDGED 确认后保存本地历史再解除待核对状态，不自动创建新任务或再次确认；任何读取、确认或存储失败均保留原凭证。

详情以 `synthetic_acceptance=true` 明示合成验收，展示确定性摘要凭据，不将其表示为真实品牌业务结果。通用历史仍按既有分页读取。最终部署、本人飞书送达及真实公司 UAC 验收不能由这些本机接口测试代替。

### 原任务启动和占用核实（开发候选）

BAPE 本人绑定电脑须在最近 30 秒内报告 `pilot_auto=true` 与 `bape_ready=true`，才能选择自动执行。领取前再次核对设备、店铺、原表及授权。GET `/api/core/v1/automation/my-review-starts/{execution_id}` 返回本人 BAPE 任务与启动状态，只有确认 `MANUAL` 才提供手动启动。兑换后未领取且没有占用、租约、事件、近期心跳的任务，可在原批准窗口结束后由同一绑定重新取得接单证明。原凭据随之失效，原登录与任务有效期不延长。

GET `/api/core/v1/automation/review-recovery/{execution_id}?brand_id=…` 分别核对执行结果、原店占用、清理回执、电脑接单状态与处理权限。POST 同路径，提交 `brand_id, task_id, expected_revision, idempotency_key, action` 和本人防伪请求头。CANCEL 只取消未领取任务。UNLOCK 仅管理员可用，需要已核实的原电脑、原租约与占用版本、已到期租约以及服务端登记的 BAPE 未导出停止凭据。操作后读回原任务。超时、失联、商家结果不明或缺少凭据时不释放。

管理列表的可选 `recovery` 区分自动收尾、人工操作和无记录。耗时仅统计有凭据的停止登记至实际释放区间，缺失值不计零。电脑尾号来自原绑定，临时会话无法确认原机时留空。

## AF / HCO 插件活动复查

`GET` 和 `POST /api/p4/v1/anf/browser-comparisons` 沿用原表预览的 `brand_id`、`application_id`、`shop_id` 与本人授权范围。AF 在接口中使用 `ANF`。写请求遵守现有 CSRF 规则，整个请求体上限为 4 MiB。插件任务和员工机冻结互斥。

### 任务操作

`X-Anf-Job` 指定操作。每次写入均绑定 `preparation_id`、`preview_sha256` 和 `activity_id`。

| 方法与操作 | 参数与回执 |
| --- | --- |
| GET `list`、`get` | 返回本人当前范围内的任务摘要或详情。`get` 用 `X-Anf-Preparation` 指定原任务。仅此操作可附加 `X-Anf-Claim`，此时须为同一领取者的运行中任务 |
| POST `create` | 另传 `task_name`，原任务与名称绑定一致时读回已有状态。初始状态 `QUEUED`，尚未接单 |
| POST `claim` | 附加本次 `claim_id`，以服务端确认 `RUNNING` 和领取标识为准。丢失回执时只用同一领取标识查询 |
| POST `progress`、`finish`、`fail` | 仅有效领取者操作，附加 `claim_id`。进度传 `stage` 和可选的 `read`、`total`。完成提交 `capture`，确认 `COMPLETED` 并核对总数。中断上报 `FAILED` |
| POST `cancel`、`resume` | 中台仅发送原任务绑定。取消等待或执行中的任务后为 `CANCELLED`，原领取失效。恢复仅适用于失败任务，沿用原准备记录，计数清零并返回 `QUEUED`，重新领取后完整采集。已取消任务不可恢复 |

0.2.0 通过已打开的新版 Portal 工作台与先锋页面完成执行，不新增执行页。关闭建单所在标签页前必须保留另一个已登录的新版中台工作台及先锋。插件经工作台只调用 `get`、`claim`、`progress`、`finish`、`fail`，建单、取消和恢复由中台处理。插件送达回执不能代替服务端接单。等待领取超过 20 分钟或运行中超过 90 秒无有效上报，服务端按失败展示。执行阶段每 10 秒尝试同步进度，写入结果未知时读回原任务，不自动重放写入。

### 采集与结果

商品快照按店铺、活动、页序、总量及首尾编码校验。任务提交还要求商品编码唯一。新版插件按每批 100 条查询，将活动、同期活动、列表总数和采集核验耗时放入 `capture.evidence`。P4 按预览逐表核对商品差异，独立计算时间重叠（含端点）、共同商品数与相同的非空展示标签。具体限制见[先锋查询约定](../anf-extension/PIONEER_API.md)。

- `result.review` 含 `activity`、`list_total`、`elapsed_ms`、`overlaps` 与 `label_validity`。同期活动保留活动编号、起止时间、展示标签及类型等信息，另有 `shared_count`、`same_label`、`rule_status`。不向报告回传同期商品明细。
- `label_validity=UNCONFIRMED` 和 `rule_status=REVIEW_REQUIRED` 分别表示展示标签独立有效期和叠加规则待确认。保留 `official=false` 与 `label_status=NOT_CHECKED`，完成不代表优惠结算通过。
- P4 复查工作台与执行记录按品牌展示同一组任务。历史结果缺少 `review` 时仅展示原商品差异。0.1.1 的独立进度页不参与新版执行。更早的即时预览不带 `X-Anf-Job`，使用 `X-Anf-Preparation` 与 `X-Anf-Preview` 核实预览，原结果不补录为任务。

## BAPE 浏览器核价候选
已登记店铺 22 使用现有建单与派发入口。插件原单仅通过 `POST /api/p4/v1/tasks/{task_id}/bape-archive/retry` 重新核对归档回执，不开放其他品牌的通用补交入口。浏览器登记按品牌、应用和本人筛选，逐单确认全部商品导出。表单传 `export_confirmed=true`，设备从 `resources/{resource_id}/review-starts` 原单收到 `chrome_bape_price=true`。插件通过原有智慧商城页面调用业务方法。导出提交结果未知时先查原记录，拒绝用文件名或最新一条记录认领。已接收的上传仅查询原回执。AF、HCO 活动核对兼容 0.2.4、0.2.5、0.2.6、0.2.7、0.2.8 和 0.2.9。

0.2.9 在插件内部用明确的 sku 标记切换到规格查询，仅向商城发送分页参数。缺失或无法识别的类型停止读取。0.2.8 起在中台同源顶层页面响应只读连接检查。仅当后台商家页通过执行端相同的店铺和登录核验时，本机返回 merchantVerified。首次授权沿用扩展选项的本人确认和原中台确认页。缺少编号的历史提交按本人和原键读取 GET /api/p4/v1/bape/price-verifications/submission，未查明时不重放。用一次性请求号关联 OPS_BAPE_SETUP_V1 和 OPS_BAPE_SETUP_RESULT_V1。插件在内部核对登录人、本机登记、智慧商城权限以及本人浏览器接单列表。页面只收到状态、是否已授权和必要时仅本次有效的不可用设备匹配摘要。摘要绑定请求号、登记、资源及代次，只能排除对应设备。页面消息不能增加可用设备、执行登记或发起导出，建单和逐单确认仍需核实本人的服务端名单。

登录中断前已登记意图时，仅本地还未调用导出或商家页明确在调用前中止，才允许在 120 秒窗口过后凭原意图核实未导出并结束原单。已发出或结果不明确时不得走这条路径。临时授权过期后，原设备凭原任务、执行和挑战向 `resources/{resource_id}/review-starts` 以 `chrome_bape_status=true` 查询终态，不会派发新任务。仅当原单已经结束、回执已收且租约释放，才清除原单占用。

店铺 22 已导出且无法核验时，插件按原单提交停止证明，保留原导出事实。中台确认失败并签收后显示原因。只有受理、处理中或网关拒收时不能解除占用。原件上传返回 413 或 422 后须查原任务，即使查不到文件也不能重传。已签收的失败使用 `BAPE_EXPORT_REJECTED`，不生成结果引用。原件明确拒收和清单变化在详情中分别显示处理建议。

## 上海 SIT 原单按导出时点核价

仅当原详情读取到服务端已核准的 `SNAPSHOT_REQUIRED`，原机检查到上一轮读取已停且从未进入上传，才沿用原按钮。本人确认后使用独立的 `bape-snapshot-` 加执行号作为幂等键，原归档操作和后续阶段不变。插件 0.2.13 保留前次记录，每次核实新授权包含 `bape_export_snapshot=true`。只下载并核实原件，后续清单的观察由中台写入报告。原机关闭和中台签收均核实后，在原详情显示 `result.export_snapshot` 对应的导出时点、后续核实时点及净变化，未知项不得作为当前价格已确认。
