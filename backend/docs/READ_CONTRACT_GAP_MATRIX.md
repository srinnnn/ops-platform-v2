---
document_id: OPS-CORE-READ-CONTRACT-GAP-MATRIX
title: "Core 管理读取契约缺口与提案"
version: V0.1
status: REVIEW
created_at: 2026-11-09
updated_at: 2026-11-09
maintainer: "待核实的 Core API Owner；Codex 准备提案"
applications: "ops-core；ops-portal 为待确认消费者"
related_adrs: "ADR-019 APPROVED；ADR-006、007、009、010、012、013、014 DRAFT"
---

# READ_CONTRACT_GAP_MATRIX

以下原矩阵与提案是9f9d基线前历史盘点，当前A/B1/B2状态以文末专项实现增量为准。

任务 OPS_CORE_CONTRACT_GAP_REMEDIATION_V1，审核基线 `0254aeca3edcf2ea475f8f76afb2def7ee9f6ec7`。以下 IMPLEMENTED 只表示该基线存在路由和实现，不表示真实集成、消费者签署或冻结。NOT_IMPLEMENTED 表示缺少所需读取路由；CONTRACT_DRAFT 表示下文提案；BLOCKED_EXTERNAL_CONFIRMATION 表示新增公开 API 的审批前提未满足。本轮新增公开读取接口 **0**，不改变冻结 Envelope 或既有 GET 行为。

## 来源与准入

实读文档中心当前 main `f8f9f9270d47e39f37822a31e59cf52a28a68cba` 的 DOCUMENT_INDEX、OWNER_REGISTER、CONSUMER_CONFIRMATION_MATRIX、ADR-019 及公共服务文档。DEVELOPMENT/GRANTED 允许 Core 本地整改，RELEASE 未授权；API Owner 实名/本人签署及 Portal Consumer 确认仍未取得。用户本次明确要求在这些确认缺失时只输出提案，所以没有把开发授权解释为新增公共 API 授权。

只读检查 Portal 本地提交 `8a2d9f67b931ea86d195184b2909f670e468d8fa`，未改 Portal 仓库；该提交是读取时的本地证据，不宣称为远端最新版本。其 docs/API_CONTRACT.md 明确因缺当前状态及 revision/epoch 而不开放成员/开通写入；docs/IMPLEMENTATION_STATUS.md 登记同一 BLOCKED_CONTRACT，委托管理员 UI 及可见范围仍未实现/确认。这是阻塞证据，不是 Consumer 对本提案签署。

## 通用现状与规则

现有 management.go 的 mgPage 返回 `items + next_cursor`；limit 默认20、范围1–100，非法值422 VALIDATION_ERROR。当前实现先取完整结果再内存分页，不是数据库游标分页。游标带 HMAC，绑定主体、类型、scope 和结果摘要；同请求可继续，数据/权限变化或服务重启导致游标失效（422 CURSOR_INVALID），重新从第一页读取，不能忽略错误后拼接旧结果。分页不提供稳定跨请求快照承诺。

revision 是对象写入 CAS 版本，不能由名称、列表顺序或权限结果反推。Brand.access_epoch 是品牌授权代次；成员 brand_epoch 是关系登记时的代次，两者不同则不能把旧 active 当作有效授权。BrandApplication 当前只有 enabled/revision，**没有 epoch 字段**；下文若返回品牌 epoch 是读取 Brand 的上下文，不是给 BrandApplication 新增持久化语义。

## 逐项矩阵

| 项 | 当前 GET/状态与模型 | 当前权限验证及品牌隔离 | 当前返回字段 | 分页 | revision / epoch | Portal 消费者与阻塞 |
|---|---|---|---|---|---|---|
| 1 品牌应用开通 | GET /applications 存在；缺品牌开通配置读取。Application、BrandApplication、Brand；所需视图 NOT_IMPLEMENTED，提案 A CONTRACT_DRAFT/BLOCKED_EXTERNAL_CONFIRMATION | 无 brand_id 时 requireAdmin；带品牌时 mgBrandAccess，再按 authorize 至少一个动作可见。只返回有效可用目录，不能列出关闭/未开通配置。PUT 开通用 mgManage，超级管理员或指定品牌/板块/应用的 brand.application.manage，不因此赋予新 GET 权限 | 当前仅 Application 的 application_id/module_id/name/actions/active/revision，**revision 是应用版本，不是 BrandApplication 版本**；没有品牌开通 enabled/revision | mgPage | 开通模型有独立 revision；Brand 有 access_epoch，目录不提供关系版本 | 品牌应用管理，Portal 明确阻塞；不能让其猜 expected_revision=0 或以目录缺失判断未登记 |
| 2 员工品牌成员 | 缺 GET；只有 PUT /employees/{employee_id}/brands/{brand_id}。BrandMembership、Employee、Brand；NOT_IMPLEMENTED，提案 B1 CONTRACT_DRAFT/BLOCKED_EXTERNAL_CONFIRMATION | PUT 仅 requireAdmin；GET /brands 仅当前调用员工可见品牌，不能查询目标员工成员关系或撤销历史。没有可复用的已批准委托管理员成员读取规则 | 未有读取字段；PUT 返回关系 employee_id/brand_id/brand_epoch/active/revision | 无成员读取分页 | 关系 revision + brand_epoch；Brand.access_epoch；员工 revision 不能替代关系 CAS | 员工品牌成员编辑，Portal 明确阻塞 |
| 3 员工板块成员 | 缺 GET；只有 PUT /employees/{employee_id}/brands/{brand_id}/modules/{module_id}。ModuleMembership、BrandMembership、Brand；NOT_IMPLEMENTED，提案 B2 CONTRACT_DRAFT/BLOCKED_EXTERNAL_CONFIRMATION | PUT 仅 requireAdmin；/me/permissions 是当前有效应用操作，并不返回目标员工板块关系；不允许通过全品牌扫描推断成员状态 | 未有读取字段；PUT 返回 employee_id/brand_id/module_id/brand_epoch/active/revision | 无成员读取分页 | 模块关系 revision/brand_epoch 与品牌关系独立；品牌当前 access_epoch 必须另读 | 员工板块成员编辑，Portal 明确阻塞 |
| 4 角色及授权 | GET /roles、/employees/{employee_id}/grants、/me/permissions IMPLEMENTED。Role、Grant、Employee、Brand | 角色与目标员工 grants 仅 requireAdmin；grants 必须 brand_id 且员工/品牌存在，按二者过滤。roles 的 brand_id 只验证品牌存在，不把全局角色变成品牌角色。me/permissions 仅当前主体，mgBrandAccess + authorize | Role: role_id/name/permissions/revision；Grant: grant_id/employee_id/brand_id/module_id/application_id/role_id/actions/expires_at/status/reason/granted_by/revision；Epoch 隐藏。me: employee_id/brand_id/permissions/authorization_revision | roles/grants mgPage；me 是单对象，无分页 | Role/Grant revision；Grant epoch 不输出；authorization_revision 为 Employee.Revision + Brand.Revision，不能作为成员/开通关系 CAS | 角色与个人授权已有基本读能力；委托管理员读取、历史/过期授权有效性呈现、Grant epoch 展示仍待契约确认，不能直接扩大现有超管接口 |
| 5 身份映射 | 无映射列表/详情 GET；POST /identity-mappings IMPLEMENTED 写入。IdentityMapping、Employee | 写入 requireAdmin，可信 VerifiedIdentityProvider.Resolve(ref)，正式模式拒绝合成提供方；不接收浏览器自报 issuer/sub。映射归员工身份域而非品牌业务域，不能以某品牌管理员权限访问全局映射 | 现 POST 返回 mapping_id/employee_id/revision；subject_key 由 json:"-" 隐藏。不返回 Token、secret_ref 或原始凭据 | 无读取分页 | 映射 revision；新绑定时校验 Employee.revision，不存在可猜测的统一 revision | Portal 可信 identity ref 来源已有明确阻塞；即使补映射 GET 也不能替代 IT/Core 可信引用发行来源，需求/权限待确认 |
| 6 文件列表 | 无 GET /files；已有 GET /files/{file_id}/metadata、content IMPLEMENTED。FileRecord、FileAuthorization | visibleFile 核对精确 brand_id，authorize(file.metadata.read/file.download)；content 另核当前员工绑定的短期授权及 hash。单详情不构成安全列表读取规则 | metadata: file_id/brand_id/module_id/application_id/task_id/original_name/mime_type/size/sha256/version/created_at；不输出 storage_key/lineage_id/物理路径。content 为实际文件数据 | 单对象/内容无分页；列表 NOT_IMPLEMENTED | 文件 version 是内容版本，不是授权 CAS revision；无 epoch 输出 | Portal 已知文件 ID 上传/读回/下载可用；文件检索列表为待确认需求，不能从缺列表推定当前上传功能全阻塞 |
| 7 自动化资源及执行列表 | 无 GET /automation/resources、/automation/executions 列表；已有资源详情、执行详情与 coordination-evidence IMPLEMENTED。Resource、Execution、ResourceEvent | 资源详情限绑定 resource_id/generation 主体或 requireAdmin；资源无品牌字段，不能天然按 brand_id 切片。执行详情要求精确品牌，原 service+automation.execute+同员工委托或超管，再 armReauthorize；coordination-evidence 用更窄 recovery owner，允许停用品牌必要管理元数据 | Resource: resource_id/resource_kind/resource_generation/runtime_version/capabilities/state/revision/last_heartbeat_at；隐藏 OwnerSubject/EmployeeID。执行: execution{execution_id/task_id/source_application/dispatch_state/revision}、result_ref/error_code/lease_id/lease_expires_at/closure_state；无 payload/账号/物理路径。coordination-evidence 另返回受限 reports/recovery_ref | 单详情不分页；coordination-evidence 最多100事件，**没有 next_cursor**，不能描述为完整事件遍历 | resource revision+generation、execution revision；fence 非通用列表凭据；当前详情不返回品牌 epoch | Portal 仅已知 ID 详情；资源/执行列表明确待 Core。资源品牌归属、委托管理员可见性、筛选和脱敏须单独确认；列表 NOT_IMPLEMENTED/BLOCKED_EXTERNAL_CONFIRMATION |
| 8 数仓数据集与字段目录 | 无 GET /warehouse/datasets 或字段目录；有数据集注册/授权、结构化 POST queries 及 GET write-requests/{id}。Dataset、FieldSpec、DatasetGrant、WarehouseOperation | 注册/授权 requireAdmin；查询和写入回读要求四级 authorize + 独立 warehouseGrant，强制当前品牌隔离。不开放 SQL、库表名、任意字段探测。缺正式目录读取权限规则 | 注册返回 dataset_id/schema_version/fields{type,nullable}/brand_field；查询返回 dataset_id/schema_version/rows/next_cursor；写回读仅 operation_id/batch_id/state/readback_ref/error_code，不是字段目录 | 查询使用专用签名 cursor，不是 items 格式；目录无分页。不能把现有 rows 分页改名为已实现管理列表 | Dataset 有 schema_version，没有 revision/epoch；不能凭本提案虚增 CAS 字段 | Portal 缺字段目录不开放任意查询，明确阻塞；目录 NOT_IMPLEMENTED/BLOCKED_EXTERNAL_CONFIRMATION。GET write-requests 在 UNKNOWN/ACCEPTED 时可触发适配器 Readback、写 COMMITTED 和 audit，**不是无副作用目录接口** |

## 提案共同约束（CONTRACT_DRAFT，未注册路由）

以下路径、字段、缺省策略、权限 action、禁用品牌管理可见性与分页快照政策都须 Core API Owner 和 Portal Consumer 逐项确认；不是新增冻结或实现承诺。所有提案前缀为 `/api/core/v1`。只读请求不创建 audit/幂等/成员/开通行，不调用外部适配器，也不借查询执行修复或状态协调。可观测访问日志不能包含凭据。

Permission：沿用现有可信员工认证、ACTIVE 检查和超级管理员边界；**不把普通品牌成员当品牌管理员**。委托管理员只在明确批准的单品牌/板块/应用管理范围内读取；其管理动作命名、权限来源和可见员工范围尚未确认，未确认时默认拒绝，不通过放宽 requireAdmin 或 authorize 开放。任何跨品牌 path/query/cursor 不匹配均拒绝/不可见，不接受通配品牌或由客户端指定员工身份代替认证。

Pagination：统一 `{items:[],next_cursor:null}`，建议 limit 默认20、1–100，cursor 不透明且绑定调用主体、目标员工、唯一品牌、筛选与权限上下文，排序字段须稳定唯一。过期、篡改、跨主体/品牌及结果变化游标失败策略需确认；可复用 mgPage 行为，但不将其内存全量扫描和进程临时密钥扩展为正式规模/快照承诺。查询中途撤权应立即拒绝，不因旧 cursor 放行。

Error Codes：沿用 `{error:{code,message,request_id,retryable,outcome}}`，401 UNAUTHENTICATED，403 PERMISSION_DENIED（停用员工按既有 Auth 返回401 UNAUTHENTICATED），404 RESOURCE_NOT_FOUND（含不可见目标），422 VALIDATION_ERROR/CURSOR_INVALID，503 DEPENDENCY_UNAVAILABLE。精确不存在/不可见策略、停用品牌管理读取策略及对应错误须签署；数据库故障不得变成401/403/空列表。读取错误 outcome=NOT_APPLIED；无外部副作用，不新增 UNKNOWN 恢复。

Idempotency：GET 无 Idempotency-Key，不预留幂等记录，不自动重放写请求。读出的版本仅用作后续既有写接口 expected_revision / expected_brand_epoch；读取和提交间并发变化仍由写 CAS 返回409，前端须重新读取并保留用户输入。

Backward Compatibility：提案是候选 additive GET，不能变更既有 applications/brands/me/permissions 的含义、字段或授权；不把候选加入 docs/openapi.json，不改变 Envelope。消费者正式适配前须审核契约样例、空状态、分页/撤权/CAS 竞争和不可见性测试；不能宣布原 Portal 阻塞已解除。

## A：品牌应用开通状态及版本

- HTTP Method/Path（候选）：`GET /brands/{brand_id}/application-openings`。避免与现有 `/applications?brand_id=` 的有效使用目录混淆；最终路径待确认。
- Request：path 唯一 brand_id；可选 module_id、application_id、limit、cursor，ID 与模块值按现有验证规则。不得接受任意数据库字段或排序表达式。
- Response（候选投影）：`{items:[{brand_id,application_id,module_id,enabled,revision}],next_cursor}`，可增加品牌 `access_epoch` 上下文，但它来自 Brand，不是开通模型字段。Application 的 active/revision 如需一起展示应以独立命名返回，不能覆盖关系 revision。
- 现有记录关闭仍有 enabled=false/revision>0，应可在获准管理范围回读；**未登记行**到底返回空列表，还是以明确 exists=false、enabled=null、revision=0 表示候选应用，是未定业务语义，不在实现中静默补 false/0。Portal 不得把目录中不存在等同未开通。
- Permission/品牌隔离：超级管理员及已明确委托的当前品牌应用管理员；委托范围不得跨模块/应用。停用品牌配置是否只允许超管读取、可读取哪些字段待签署，不因历史可写而开放业务目录。
- Pagination/Error/Idempotency：共同规则；每项带实际 BrandApplication.revision，品牌 epoch 如批准则同一事务读回；不写 expected_revision，不改变应用开通逻辑。
- Portal Consumer：品牌应用开通表单和 current revision 回读；解除条件为 API Owner 签署、Portal 明确接受当前/缺行/关闭/应用全局停用的区别及测试通过。当前 BLOCKED_EXTERNAL_CONFIRMATION。

## B1：员工品牌成员状态及版本

- HTTP Method/Path（候选）：`GET /employees/{employee_id}/brand-memberships?brand_id={brand_id}`。要求一个明确 brand_id，**不提供跨品牌员工成员总览**；路径命名待确认。
- Request：目标员工 path、唯一品牌 query、limit、cursor；不接受自报 issuer/sub/Token。目标员工存在性不可对无权调用者泄露。
- Response（候选）：`{items:[{employee_id,brand_id,active,brand_epoch,revision}],next_cursor}`，并提供经批准的当前品牌 access_epoch 上下文（位置待确认）。brand_epoch 是存储代次；有效状态须结合当前品牌/员工 ACTIVE 与代次，不覆盖历史 active 值。
- Revision/Epoch：读取现有关系 revision、存储 brand_epoch、当前 Brand.access_epoch；不使用员工 revision 替代关系 revision。无关系是否空 items 或显式 exists=false/null/revision0 投影待确认，不创建初始关系。
- Permission/品牌隔离：现写入仅超管，不凭此提案开放委托管理员写入。委托管理员只在经批准的当前品牌、目标员工可见范围内读取；规则未确认默认拒绝。超级管理员也必须选择一个品牌，不能以 cursor 切换品牌。
- Pagination/Error/Idempotency/Backward Compatibility：共同规则；无副作用，不新增表。Portal Consumer 为员工品牌成员开关；当前 CONTRACT_DRAFT/BLOCKED_EXTERNAL_CONFIRMATION。

## B2：员工板块成员状态及版本

- HTTP Method/Path（候选）：`GET /employees/{employee_id}/brands/{brand_id}/module-memberships`。
- Request：明确员工和唯一品牌 path；可选 module_id、limit、cursor，仅现有 P1–P4 模块，拒绝通配数据库过滤。
- Response（候选）：`{items:[{employee_id,brand_id,module_id,active,brand_epoch,revision}],next_cursor}`，另含经批准的当前品牌 access_epoch 上下文。父品牌成员缺失/失效、模块关系旧 epoch、未登记模块的表示方式须签署，不把无效 active 改写成已撤销事实。
- Permission：超管及正式获批的当前品牌/板块委托读取权限；不得读取其他品牌或委托范围之外模块，不因员工 ID 相同绕过隔离。不扩展现有仅超管成员写权限。
- Revision/Epoch：每模块独立 revision 与 brand_epoch，加当前 Brand.access_epoch；父品牌关系 revision 若需要须独立字段/命名评审，不混用。
- Pagination/Error/Idempotency/Backward Compatibility：共同规则。Portal Consumer 为员工板块成员开关；与 B1 配套评审当前状态及写 CAS 流程。当前 CONTRACT_DRAFT/BLOCKED_EXTERNAL_CONFIRMATION。

## 待确认清单与实施出口

| 门禁 | 责任岗位（实名未核实） | 所需可审查输入 | 当前状态 |
|---|---|---|---|
| API 变更授权 | Core API Owner / 项目负责人 | 候选路径、字段、读取范围、缺行表示、停用品牌策略、版本与错误正式批准 | BLOCKED_EXTERNAL_CONFIRMATION |
| Portal Consumer | Portal Consumer Owner 待指定 | A/B 投影接受、表单回读/CAS、分页/撤权行为及消费者测试确认 | BLOCKED_EXTERNAL_CONFIRMATION |
| 委托管理员 | Core 权限 Owner + Portal | 读动作、品牌/板块/应用边界与目标员工可见性，不扩大超级管理员范围 | BLOCKED_EXTERNAL_CONFIRMATION |
| 其他五类读取 | 对应 Core API/数据/Runtime Owner | 文件检索、全局身份映射、资源品牌归属、执行列表、数据集目录的最小字段/权限/分页契约 | NOT_IMPLEMENTED / 待后续独立确认 |

本轮仅交付矩阵和候选提案；未执行这些候选接口的功能/分页/消费者测试（NOT_RUN），无实现可测，不能把静态盘点称读取接口 PASS。待确认后再以独立授权任务实现，通过正常/异常/越权/跨品牌/分页边界/撤权/数据库故障/CAS并发及既有回归，生成并审查新增 OpenAPI。真实 MySQL/PostgreSQL/UAC/NAS/数仓/Worker 仍未连接。

## OPS_CORE_MANAGEMENT_READ_API_V1 当前增量

中央main640d85b713ef62084128727223c4100b2f263ed5已正式登记APPROVED V1.0契约与SINGLE_OWNER_THREE_ROLES三项批准，不再以其他Envelope/Runtime Owner PENDING阻塞本次三个读取。

| 项 | 状态与实际变化 |
|---|---|
| A 品牌应用开通 | IMPLEMENTED：GET /brands/{brand_id}/application-openings；应用目录+指定品牌开通记录；未配置null，真实relation revision与Brand epoch；应用active独立 |
| B1 品牌成员 | IMPLEMENTED：GET /employees/{employee_id}/brand-memberships?brand_id；按批准的单对象投影；缺行null，真实成员revision/epoch与有效性 |
| B2 板块成员 | IMPLEMENTED：GET /employees/{employee_id}/brands/{brand_id}/module-memberships；四模块投影、真实子版本、父有效性与epoch |

三个读取当前均超管管理资格，先于对象存在性检查；现有授权模型不能安全表达该管理视图的品牌级/目标员工集合，因此委托范围按批准条款NOT_SUPPORTED_FAIL_CLOSED，不暗中扩权。此限制与具体字段/查询/分页/错误/消费者兼容规则见[API](API_CONTRACT.md)及[本轮记录](MANAGEMENT_READ_API_V1.md)。其他五类读取缺口维持原状态。原未登记行提案已由正式configured=false/null字段取代，不保留revision0虚拟投影。没有修改文档中心或Portal，也没有把其他公共契约标记冻结。
