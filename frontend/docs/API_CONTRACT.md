---
document_id: OPS-PORTAL-DOCS-API-CONTRACT-MD
title: "Core消费者契约"
version: V0.1
status: REVIEW
created_at: 2026-11-09
updated_at: 2026-11-12
maintainer: "项目负责人实名待核实"
applications: ops-portal
related_adrs: "ADR-019 APPROVED；总体架构以文档中心为准"
---

# Portal消费的Core契约

审计页消费已冻结的 [Core 管理中台审计汇总与明细筛选 V1](https://github.com/srinnnn/ops-platform-docs/blob/4e3ff4a6055aeeced27e88e043082ee0ba30c2ee/docs/contracts/OPS_CORE_AUDIT_DASHBOARD_READ_CONTRACT_V1.md)，Core 合并基线为 `138792565819ffdd4f7844e5dde9a0496892efa4`。

- `GET /statistics/audit-summary` 返回北京时间日期、数据库查询时间、覆盖状态、三个总量及 24 小时桶。员工数为 null 时显示「暂不可统计」，未来小时留空。汇总错误时可独立重试。
- `GET /audit-events` 使用 `sort=occurred_at_desc`、左闭右开 RFC 3339 时间窗及各自的 Cursor。最新失败固定为所选自然日、`status=failed`、`limit=10`。普通明细支持时间与结果筛选。两个列表分页均不重新读取汇总。
- 三个读取任一返回 401 或 403 时清空页面结果和 Cursor，并取消在途请求。标签页恢复时依赖 Core 对每次读取重新鉴权。使用统计仍消费 `GET /statistics/usage`。
- 运行中项目、今日新建任务及工具发行等待相应服务契约。

V1 收尾联调固定 Core `5b97e4b8833ab0283e5fc8e116851d48849206ac`，API 前缀 `/api/core/v1`。工具从固定提交归档。三个管理读取依据文末 V1.1 专项批准，其余能力按各自契约和准入范围处理。

身份：GET /auth/login浏览器跳转，callback由Core处理；GET /me返回employee_id/name/status/is_superadmin/revision。401匿名，其他依赖失败不能假装未登录。POST logout遵守返回logged_out/upstream_revoked；不盲跳上游URL。过期需要重新登录，不自动重放写入。

Cookie由Core持有，JS只读__Host-ops-core-csrf并发X-CSRF-Token；请求same-origin且拒绝重定向。Token/设备身份不进入浏览器存储。HTTPS/Origin由Core正常校验，无假员工头。

列表items + next_cursor，目录遍历到null；检测重复游标与100页上限，超限报错不静默截断。GET brands与applications?brand_id、me/permissions?brand_id形成品牌空间；校验权限响应员工和品牌绑定。

品牌目录和当前品牌应用/权限使用独立loading/error/success状态。目录失败不等于空品牌；当前品牌入口要求目录读取成功、品牌存在、应用有效，且当前授权含该应用在同一板块登记的至少一个动作。卡片与应用深链接共享此判定。员工/品牌变化时立即隐藏旧上下文，取消旧请求，并拒绝迟到成功或失败覆盖；重新读取只发GET，不重放管理写入。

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

员工登记使用 Core `6ec9a47` 的契约。新增从 `POST /employees` 一次提交姓名和可选的 `uac_login`。补登记使用 `PATCH /employees/{employee_id}`，请求仅包含 `uac_login`、当前 `expected_revision` 和 `reason`。登记写入沿用 CSRF、幂等键和受控写入门禁；配置启用时沿用 Operation-Id。单独登记不递增员工版本，Portal 除核对员工记录外还读取登记状态；无法读回时保持现有核验流程。Core 不返回登录名原文。登记与超级管理员授权分别处理。

上一整改批次在 Core `0254aeca3edcf2ea475f8f76afb2def7ee9f6ec7` 完成静态核对与 47 次合成 HTTPS 请求。本批验证记录见实施状态。

SIT 浏览器继续使用同源 `/api/core/`。Portal Nginx 保留原始路径、查询及 Core 的认证响应。

文件上传遵循固定 Core 的 A 批契约。Core 在读取文件体前校验元数据与权限。Portal 处理 403、408 UPLOAD_TIMEOUT、409、413、422 和 503 UPLOAD_CAPACITY_UNAVAILABLE 等错误；成功后按文件 ID 和品牌读取元数据。下载申请 body={brand_id,operation:DOWNLOAD,reason}。使用 Core 返回的 authorization_id 和 expires_at 生成短时同源下载入口，过期时提示重新申请。Core 在下载时重新核验当前权限、授权归属与到期时间。

自动化只支持既有id详情，不提供浏览器注册/领取/报告/租约控制；执行完成≠业务成功。数仓只支持已知operation_id状态回读；缺字段目录时不开任意查询。

待跨仓契约包括资源与执行列表、数仓数据集与字段目录、可信 identity ref 来源、看板后端和工具包发行。

## 工作台品牌目录

登录页和已登录欢迎页均从随包素材渲染 26 个星场 Logo。品牌工作台和管理目录仍通过 Core 核验访问权限。审计筛选输入聚焦时读取现有品牌、员工或应用目录，显示名称建议，提交值仍为原编号。

本次验证的 Core main 为 `e59a1ae83b096dadcf0b72a722ffd4ba7db78cdd`。两个目录返回 `items/next_cursor`，工作台读到游标结束后才展示结果。品牌投影包含 `brand_id/name/display_name/official_name/aliases/status/brand_status/verification_status/access_epoch/revision`。展示名称优先取 `display_name`，兼容旧 `name`。搜索使用 Core 的 `q`，历史组合别名按 Core 返回的独立品牌 ID 展示。

工作台按已认证的 `is_superadmin` 选择目录接口。超管当前品牌的应用入口额外读取现有 `GET /employees/{employee_id}/brand-memberships?brand_id=…` 并要求 `effective=true`。两种身份均继续通过 `GET /applications?brand_id=…` 与 `GET /me/permissions?brand_id=…` 的匹配结果显示入口。Core 仍为 API 鉴权最终判定方。新增的是 Portal 消费逻辑，Core API 和数据结构沿用现有版本。

员工或超管身份变化时丢弃上一工作台状态。工作台请求收到 401/403 时清空目录、搜索和授权结果并取消在途读取。401 继续经过现有全局登录失效处理。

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

## 碧柔 P4 消费端与任务统计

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


### BIORE_WEB_REVIEW_V1 员工网页接口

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

### BIORE_CORE_PERSISTENCE_V1 品牌工具集接口

Portal 在员工有权访问的碧柔品牌详情使用同源 Core 接口。Core 使用当前会话核验对应品牌与应用权限。

| 请求 | 网页使用的数据和行为 |
|---|---|
| GET /api/core/v1/brand-toolkits/{brand_id} | 核对 brand_id 和 items。只读取 biore-worker、biore-chrome，available=true 时校验 version、size、sha256 与下载路径。未发布时保留组件和安装说明。 |
| GET /api/core/v1/brand-toolkits/{brand_id}/{component}/content | 通过与目录匹配的同源路径下载 ZIP。Core 在返回文件前复核权限、大小与 SHA-256。 |

上海 SIT 先部署 Core 工具集接口及安装包，再更新 Portal。新版 Portal 使用 Core 目录及下载链接。旧链路保留期间，旧 Portal 继续依赖原 P4 接口。切换 P4 网页运行配置后，生产下载统一走 Core。

## 首批上海 SIT 试点

品牌工作区经 Core 应用目录和当前权限决定入口。P4 应用 `p4-anf-hco-review` 分别按 ANF 与 HCO 的品牌授权使用 `/api/p4/v1/tasks`，由员工执行端处理活动复查。应用 `p4-bape-price-verification` 使用 `/api/p4/v1/bape/price-verifications` 的表头预览、文件提交及任务读回。两项均按品牌和应用从 `/api/p4/v1/pilot-shops` 读取店铺。查看与交付时核对任务范围，文件由 P4 申请 Core 授权后下载。

碧柔 P1 应用 `p1-biore-daily-report` 从工作站应用目录和数据工作台直接打开同源 `/p1/{brand_id}/{application_id}/`。旧品牌详情链接在核对当前授权后也进入日报。Portal 上海 SIT 配置将此路径转至现有共享业务 upstream。P4 v2 碧柔路由继续由同一 upstream 处理。

P4 已暂存文件的回执未确认时，工作台可调用 `POST /api/p4/v1/tasks/{task_id}/archive/retry` 补交，保持原 task_id 和 operation_id。

ANF、HCO 和 BAPE 的复查工作区链接到各自品牌的工具集。Portal 从 `/api/core/v1/application-toolkits/{brand_id}/{application_id}` 读取 Core 授权目录。ANF/HCO 对应 `p4-anf-hco-review`，目录包含 `anf-hco-review-tool` 和 `p4-pilot-worker`。BAPE 对应 `p4-bape-price-verification`，兼容仅包含 `bape-v24` 的旧目录，并接收已发布的 `p4-pilot-worker`。

Portal 核对品牌、应用、组件、文件版本、大小、SHA-256 和同源下载路径后展示下载。目录出现意外组件、重复组件或跨品牌路径时整体拒绝。Core 下载时复核当前员工权限和文件字节。

## ANF/HCO 与 BAPE 跨电脑复查

Portal 从原 P4 接口读回当前员工和品牌应用的任务。对有 `execute` 权限且状态为 `QUEUED` 的任务，Portal 以当前品牌和应用调用 `GET /api/core/v1/automation/my-review-resources?brand_id=…&application_id=…`。只有返回布尔值 `portable_review_available: true` 才显示本机入口。旧 Core 未返回该字段、响应失败或品牌未开启短期授权时，任务查看和本品牌工具集继续可用。

`ops-p4-review://start?brand_id=…&application_id=…&task_id=…` 只交给本机执行程序三个业务标识。已安装的程序在浏览器打开同源 `/p4/connect#brand_id=…&application_id=…&task_id=…&code_challenge=…`。通过 SHA-256 得出的公开挑战使用无填充 base64url。

员工确认后，Portal 用公司登录的同源会话及 CSRF 头调用 `POST /api/core/v1/automation/my-review-session-grants`，发送四个字段 `brand_id`、`application_id`、`task_id`、`code_challenge`。成功响应含 RFC 3339 格式的 `expires_at`。Core 核验员工当前授权及任务状态。执行程序凭自身持有的验证值单独领证。Portal 无设备凭据或领证响应。

遇到 `409 REVIEW_TASK_NOT_QUEUED` 或 `503 REVIEW_CLOSURE_TRUST_UNAVAILABLE`，页面提供原任务的进度入口。保留原任务 ID，授权请求超时或回执无效时先回原任务核对，前端不自动重复提交。授权页的「返回任务」打开 `/brands/{brand_id}/applications/{application_id}?task_id={task_id}`，工作台通过 P4 再查同一任务及同一范围。碧柔复查沿用现有 P4 v2 入口。

## 员工工作台

Portal 以当前员工在对应品牌、应用上的操作权限显示入口。碧柔日报由其品牌应用路径下的 api/runs 提供近期记录，以 job_id 打开原记录。ANF/HCO 使用同品牌应用下 api/daily-reports 查询和提交；写入需要 execute 和 file.upload，创建携带 Idempotency-Key，恢复通过 POST 到原 task_id 的 resume。配置冲突须核对原任务。仅 TASK_WORKSPACE_IDEMPOTENCY_CONFLICT 允许人工确认后换提交编号。

安踏精确货号查询使用 POST /workbench/p2/api/vector/search?brand=ANTA。构建时 VITE_P2_ANTA_BRAND_ID、VITE_P2_ANTA_APPLICATION_ID、VITE_P2_ANTA_SEARCH_ACTION 必须与目标环境的实际登记匹配。配置工作台通过 /api/p3/v1/brands/{brand_id} 调用 bape-price-previews 或 anf-hco-sort-previews。两类调用均依赖同源网关及服务端授权。合成样表入口仅在 VITE_WORKSTATION_SAMPLES=true 的本机验收构建启用。
本机节点 4 服务通过 GET /api/workstation/automation 返回当前员工的 plans、templates、reminders。POST 接受 schedule、approve、cancel、saveTemplate、deleteTemplate 和管理员 publishTemplate。请求携带同源 CSRF，schedule 以 requestId 避免重复创建，批次内每个货号保有独立编号、状态和回执。执行时复核品牌、应用和操作范围。该路由当前只由本机验收服务提供。
员工数据工作台及管理中心的数据字典复用 Core 品牌字段字典 API，需要品牌、P1 应用及 dictionary.read 授权。按品牌展示独立版本和映射，可搜索字段名、源字段、数仓表列及所属报表；未登记的物理表、物理列、空值含义和品牌差异显示待确认。

执行详情读取 timing.executionMs 与 timing.deliveryMs，单位为毫秒。缺少可靠时间证据时显示“暂无耗时数据”。效率分析按当前管理范围、北京时间完成日期和可用样本分别展示平均值和样本数。实际执行耗时不采用包含人工等待的交付时长代算。
员工通过 /api/core/v1/me/feedback 提交使用问题或改进建议，并分页读取本人的记录和处理回复。管理中心通过 /api/core/v1/admin/feedback 查看和处理，列表隐藏提交人身份。反馈列表显示历史提交。员工可提交工作站通用反馈，或选择品牌及具有查看权限的应用；后一种提交一并发送 brand_id 和 application_id。列表按 Core 回传的提交时名称显示品牌及应用。

员工从“我的任务”或“执行记录”进入“我的平台派发记录”。Portal 使用 GET /api/core/v1/me/platform-tasks，按品牌和应用筛选，游标每页 50 条。重新核对授权时隐藏旧数据，拒绝访问和成功读取空列表分别显示。管理员驾驶舱使用 GET /api/core/v1/admin/platform-task-summary，按北京时间创建日期统计；每个执行编号计一次，按品牌、应用及当前状态分组。两端使用 core_executions 来源。原生业务结果和按完成时间计算的耗时各有独立口径。
