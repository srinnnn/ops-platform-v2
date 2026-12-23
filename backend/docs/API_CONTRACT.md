---
document_id: OPS-CORE-DOCS-API-CONTRACT-MD
title: "Core Go本地API契约"
version: V0.3-GO
status: REVIEW
created_at: 2026-11-09
updated_at: 2026-11-20
maintainer: "项目负责人实名待核实"
applications: ops-core
related_adrs: "ADR-019、ADR-020 APPROVED；其他 ADR 及真实环境门禁见文档中心"
---

# Go API契约

OpenAPI 文档版本为 0.1.0，路径前缀为 `/api/core/v1`。当前源码包含管理读取、品牌主数据、本人操作回执、UAC 域账号首次绑定及审计汇总；可选能力仍按配置与专项门禁启用。`docs/openapi.json` 是从源码生成的路径/JSON 结构清单，必填组合、权限及状态语义以本文、中央专项契约和行为测试为准；执行 Envelope 仍引用 `execution-envelope.schema.json`。

本文保留历次设计和整改来源。带历史任务编号的“本轮”、NOT_RUN、Draft 和初始 NOT_IMPLEMENTED 仅描述对应记录时点，不覆盖后续已合并实现。当前构建适配不增加路由、不改变请求/响应、权限或冻结 Envelope；实际版本验收与目标环境状态见 [README](../README.md)、[DEVELOPMENT](DEVELOPMENT.md) 和 [CHANGELOG](CHANGELOG.md)，不由契约文档推定运行通过。

## 通用规则

员工使用服务端OIDC会话；服务/设备使用可信IdentityProvider边界，不信任客户端自报员工、来源或资源ID。生产默认会话提供方，不启用测试请求头。写接口Cookie身份校验Origin和CSRF。

启用 `uac_domain_account_mapping` 后，员工首次登录可使用已验证 ID Token 中的 `preferred_username`，精确匹配有效超级管理员通过员工管理 API 或运维通过受控 CLI 预登记的域账号。UserInfo 若也返回该字段，其值须一致。只有对应员工有效且尚未绑定其他身份时才建立绑定。匹配失败沿用 `403 EMPLOYEE_NOT_PROVISIONED`。运维撤销预登记后，正在处理旧登记版本的首次登录也会被拒绝。撤销入口是受控 CLI。已有身份始终按 `iss + sub` 识别，已有权限继续由 Core 决定。

### 员工 UAC 登录名预登记

Portal 可在员工管理流程调用以下 Core 接口。操作者使用已登录的有效超级管理员会话。写请求沿用员工管理的 Origin、CSRF、`Idempotency-Key` 及部署启用操作回执时的 `Operation-Id` 要求。以下路径相对于 `/api/core/v1`。

| 操作 | 请求 | 结果 |
|---|---|---|
| 新增并登记 | `POST /employees`，例如 `{"name":"示例员工","uac_login":"jm000001"}` | 201，返回员工记录。创建和登记在同一事务内，工号已被占用时整笔回滚。省略登录名仍可只建员工档案。 |
| 给已有员工补登记 | `PATCH /employees/{employee_id}`，例如 `{"uac_login":"jm000001","expected_revision":1,"reason":"员工首次开通"}` | 200，返回原员工记录。传入列表中原有的员工 ID 及当前版本。 |
| 读取状态 | `GET /employees/{employee_id}/uac-registration` | 200，返回 `employee_id` 和 `status`。未登记为 `UNREGISTERED`，已预登记且等待首次绑定为 `PENDING`，已有身份映射为 `BOUND`。 |

登录名取员工真实的小写 UAC 登录名，按原值精确匹配；工号和拼音账号使用同一字段。显式传入大写、空串或 `null` 返回 422。单独补登记会校验员工版本，成功后员工行的版本保持原值，登记结果由状态接口读回。同一员工重复登记同一账号可安全重试。新增和修改的响应仍返回员工记录。仅超管登记状态接口可额外读取 work_id（手填登录名或登录后已核实的 preferred_username）和 uac_id（已绑定且核实的 sub）。历史摘要不可逆，字段缺失时不推测，待下次登录补齐。员工权限仍由独立的权限接口管理。账号占用、与已有登记冲突或尝试替换绑定时返回 409。重新读取员工版本与登记状态后再决定后续动作。

OIDC 刷新成功后使用原会话到期时间签发新的会话 Cookie，原 Cookie 随数据库激活事务失效。刷新返回 `503` 且结果为 `UNKNOWN` 时须重新登录，客户端不得自动重放刷新请求。

错误error:{code,message,request_id,retryable,outcome}。401无身份，403拒绝，404不可见/不存在，409版本/幂等/租约冲突，422输入错误，503依赖或UNKNOWN。不得根据HTTP202认定业务成功。

管理变更Idempotency-Key，租约消息使用body.idempotency_key。唯一范围绑定可信主体/操作/资源或品牌；同键同请求返回原结果，异内容409，原子预留保护并发。重放也重新核验当前授权。修改使用expected_revision；成员新建版本0并要求expected_brand_epoch。

角色+个人权限并集；上级品牌/板块成员需显式授予；品牌恢复需当前epoch重新授权。全局员工/角色/目录管理仅超级管理员；普通委托不能超出自身动作。

## 接口组

| 路径组 | 能力 |
|---|---|
| /auth/login、callback、refresh、logout | UAC授权码+PKCE、校验、会话轮换及退出，不向客户端返回原始Token |
| /identity-mappings | 可信verified_identity_ref绑定预建员工，禁止客户端自报issuer/sub |
| /me、/employees、/employees/{id}/superadmin | 当前员工、预建/停用及受控超级管理员变更 |
| /brands、/admin/brands、/applications、/roles | 授权目录与管理员管理 |
| /brands/{id}/applications/{id}、/employees/{id}/brands/...、/employees/{id}/grants | 开通、上级成员、应用授权与撤销 |
| /me/permissions | 当前有效权限，不替代服务端逐次授权 |
| /audit-events、/statistics/usage、/statistics/audit-summary | 可信来源事件、幂等摄取、管理查询及分类统计；显式启用的审计汇总与新版时间分页见文末专项契约 |
| /operations、/operations/{operation_id}、/operations/{operation_id}/acknowledgement | 显式启用后的本人回执列表、详情与确认；保持当前员工归属及独立核验门禁 |
| /files、/files/metadata、/files/{id}/metadata | 有界上传、可信已保存引用核验及元数据 |
| /files/{id}/access-authorizations、content | 60 秒下载授权。每次请求重新鉴权、核对整文件大小与 SHA-256，成功下载逐次审计。仅 AF/HCO 的 P4 应用 <code>p4-anf-hco-review</code> 任务原表（.xlsx，存储类型 application/octet-stream）支持单段 <code>Range: bytes=start-end</code>，两端均包含，末字节超过文件时截到文件末尾。成功返回 206、Accept-Ranges: bytes、Content-Range 和本段 Content-Length。格式错误、多段、倒序或起点越界返回 416 和 <code>Content-Range: bytes */总长度</code>。未指定范围或其他文件仍返回 200 整文件 |
| /warehouse/datasets、queries、write-requests | 独立数据集授权、结构化查询、持久批次协调及回读 |
| /automation/resources、executions、reconciliations | 资源注册/心跳/投递/领取/续租/报告/撤销/过期协调 |
| /automation/executions/{id}/reconciliations、coordination-evidence、closure-evidence | 可信UNKNOWN协调、受控元数据读回及独立停止/清理验证 |

文件metadata的verified_storage_ref仅来自受认证上传的file_id；不接收任意路径。previous_file_id创建新版本，不覆盖旧证据。下载必须绑定当前员工/文件/期限，旧授权不豁免撤权。

审计来源服务须对应应用板块且actor匹配可信委托；error_summary只允许null，使用脱敏error_code。并发相同事件读回同一收据；异内容409。管理与业务事件分类，页面访问不算业务成功。

数仓字段仅string/integer/decimal/boolean白名单。integer限制JSON安全整数，Decimal字符串精确比较，NULL不变零；无SQL/任意URL/库表名入口。写入先持久ACCEPTED，再调用合成adapter并记录结果。原批次重放不重写，UNKNOWN/ACCEPTED按原operation_id回读。真实adapter当前拒绝未批准接入。

数仓的数据集校验、授权及写请求读回沿用原有 404 或 422 缺失和不匹配语义。数据库查询失败返回脱敏 503 DEPENDENCY_UNAVAILABLE。数据集登记、批次受理及幂等记录的重复键冲突保留 409，其他插入失败回滚并返回脱敏 503。提交结果未知时保留 UNKNOWN 及原业务键回读规则。

同一数仓操作一旦确认并持久化为 `COMMITTED`，迟到的写入收尾和并发回读均保留已登记的回读引用与状态。确认状态与对应审计在同一事务提交。

ARM使用原1.1-draft.1 Envelope，时间精度最多微秒。B2拒绝；Agent只能领取绑定员工任务。资源到期/撤销保留账号锁并隔离；迟到报告元数据保留但不提升成功。协调接口仅原业务服务automation.reconcile+原员工或超级管理员，验证引用须由可信RecoveryVerifier回读；默认缺失503。即使执行事实已协调，仍需独立关闭验证才释放锁。停用品牌仅允许必要管理元数据，不开放业务数据。

自动化领取重放的执行与账户锁校验、续约和报告的执行读取，以及员工 Agent 绑定查询，区分数据库故障与实际缺失。数据库故障返回脱敏 503。到期租约协调中的资源读取故障使协调事务回滚，恢复后可再次执行协调。

关闭证据处理时，账户锁查询发生数据库故障，返回现有脱敏 503 DEPENDENCY_UNAVAILABLE（NOT_APPLIED）。执行、资源、账户锁、关闭审计和幂等预留随事务回滚。账户锁确实缺失或归属、fence 不匹配时，沿用关闭待复核及资源隔离规则。提交结果未知仍遵守原 UNKNOWN 回读语义。

消费者兼容性按各专项契约及其实际接入版本验收，不能从历史“没有已发布旧客户端”推定当前没有消费者。身份/租约/恢复、NAS、数仓和 B2 的正式运行契约不因代码存在而自动冻结。

## OPS_CORE_GO_BACKEND_REFINEMENT_V1 历史边界说明

本轮无HTTP路由、请求/响应字段、错误码或冻结Envelope变更，保留现有docs/openapi.json及execution-envelope.schema.json原字节，不运行生成器。消费者仍是Portal、P1-P4及未来Agent/Worker；Portal没有独立后端。Go语言来自ADR-019，P1-P4通过标准API消费，不耦合Go源码或直连Core库。

示例不提供实际UAC Issuer/Client注册/回调，缺Issuer或回调时认证适配返回OIDC_CONFIGURATION_REQUIRED；不能将其当已开通SIT。真实Claim、身份一致性、密钥/Token和退出语义仍需IT确认。Token不下发浏览器，client secret仅凭据引用。

通用错误表描述显式APIError；未经业务显式转换的GORM错误当前统一为503 DEPENDENCY_UNAVAILABLE（outcome=NOT_APPLIED），不能推导所有数据库唯一冲突均返回409。唯一约束与提交结果不明等数据库错误的精细映射待真实引擎验证和契约评审，不在本轮改语义。

TEST_EXECUTION=NOT_RUN，MYSQL_INTEGRATION=NOT_RUN，POSTGRESQL_INTEGRATION=NOT_RUN，UAC_INTEGRATION=NOT_RUN，RELEASE=NOT_AUTHORIZED。静态审查不证明接口/双引擎或真实UAC兼容，旧测试不绑定本轮源码为通过。

## OPS_CORE_LOCAL_VALIDATION_V1 历史验证增量

当前用户已授权本地验证，历史静态任务的NOT_RUN仅保留为当时记录。本轮未改HTTP路由、字段、权限或错误语义；临时生成器产物与仓库OpenAPI/冻结schema逐字节比较。该历史任务的原源码清单有50个路径、56个方法/路径组合（仅原验证SHA，不代表当前清单），仍是接口清单，不是已完成消费者签署的完整运行契约。

新增合成TCP验证身份/品牌、文件上传hash与下载撤权、数仓批次去重/UNKNOWN回读、Worker租约/fence/代次和账号阻断；新增OIDC已消费state在原浏览器绑定恢复后的重放、兑换失败后不复活、OAuthAttempt过期、错误audience/同kid错签名/非RS256拒绝。测试身份、密钥、数据与资源全部合成，未调用公司UAC或真实执行端。

数仓写请求由writeWarehouse显式调用Identity.Authenticate，再在接受事务内校验对象权限和数据集授权，以便ACCEPTED先持久化；它没有套通用Auth事务不代表公开无鉴权。新增loopback负例验证匿名401、无权限403且适配器没有写入。最终执行证据和未覆盖项见[本地验证报告](LOCAL_VALIDATION_V1_REPORT.md)。

## OPS_CORE_CONTRACT_GAP_REMEDIATION_V1 历史整改

IMPLEMENTED：`Auth()` 与 `requireAdmin()` 的员工读取明确区分 `gorm.ErrRecordNotFound` 与数据库运行异常。Auth 中不存在或停用仍为 401 UNAUTHENTICATED；requireAdmin 独立调用中非员工、不存在、停用及非超级管理员仍为 403 PERMISSION_DENIED。其他员工查询异常向现有统一错误处理传播，返回 503 DEPENDENCY_UNAVAILABLE；error 中 code/message/request_id/retryable/outcome 保持不变，retryable=false、outcome=NOT_APPLIED，不暴露驱动错误。正常权限、管理员范围及四级授权算法未调整。消费者应将该故障视为依赖不可用，不据此清除登录态或要求重新授权；写请求仍遵守原幂等/UNKNOWN恢复规则，不自动重试。

管理读取盘点及 A/B 提案见 [READ_CONTRACT_GAP_MATRIX](READ_CONTRACT_GAP_MATRIX.md)。新增读取能力为 CONTRACT_DRAFT / NOT_IMPLEMENTED；API Owner 与 Portal 消费者正式确认缺失，实施状态 BLOCKED_EXTERNAL_CONFIRMATION。文档中的候选路径、分页、委托管理员边界均非冻结契约，不可当作可调用接口。NEW_READ_ENDPOINTS=NONE。本轮未改路径、请求或正常响应结构；OpenAPI 已包含通用503描述，无需增添未实现路径；临时生成结果与原产物比较，Envelope 原字节保持。

同根因调用方mgManage/mgGrant只将明确PERMISSION_DENIED/403视作委托授权分支入口；其他管理员检查故障直接传播503，不借瞬时查询恢复继续写入。

## 管理读取 API 当前契约：V1.1 / APPROVED

正式依据为中央 main 已合并 `36c12d5067af2f6288642bb99a25ab9dc4f5daf9` 的 [V1.1 / APPROVED 契约](https://github.com/srinnnn/ops-platform-docs/blob/36c12d5067af2f6288642bb99a25ab9dc4f5daf9/docs/contracts/OPS_CORE_MANAGEMENT_READ_API_V1_CONTRACT.md)，文件 blob `0fcca2ccb08626c64c82650f4c383549d3deb843`。DOCUMENT_INDEX、OWNER_REGISTER、CONSUMER_CONFIRMATION_MATRIX均登记SINGLE_OWNER_THREE_ROLES及CURSOR_LEDGER_EXCEPTION=APPROVED。V1.0字段/权限定义保留，第十三节修正当前只读语义；不再将其解释为GET完全无任何数据库写入。本仓只消费中央记录，不修改中心、Portal或ADR-020；上述早先缺批准说明为历史任务，契约批准不等于实现验收、真实数据库或IT集成通过。

GET 不修改业务数据；消费下一页 Cursor 时，允许写入专用防重放运营台账 `cursor_consumptions`。

```text
BUSINESS_READ_ONLY=true
OPERATIONAL_CURSOR_LEDGER_WRITE=ALLOWED
BUSINESS_DATA_WRITE=FORBIDDEN
BUSINESS_AUDIT_WRITE=FORBIDDEN
BUSINESS_IDEMPOTENCY_WRITE=FORBIDDEN
AUTO_CLEANUP=FORBIDDEN
```

例外只限A/B2已签发下一页Cursor的消费记录；第一页、无Cursor、B1单关系读取均不写入该台账。不得借例外修改品牌、员工、应用开通、成员、角色、Grant或其他业务表，不得创建业务审计/业务幂等记录、调用业务写接口、修复授权或在GET清理任何台账。

| Method / Path（前缀/api/core/v1） | Request | Response / revision |
|---|---|---|
| GET /brands/{brand_id}/application-openings | 可选module_id(P1-P4)、application_id、limit、cursor | items+next_cursor；brand_id/application_id/module_id/application_active/configured/enabled/revision/brand_access_epoch；所有Application（含全局停用及未配置），关联精确品牌开通行。未配置enabled/revision为null，开通行revision不与应用版本混用 |
| GET /employees/{employee_id}/brand-memberships | 必需唯一brand_id；不接受其他query或cursor | 按批准契约第四节返回单对象：employee_id/brand_id/configured/active/brand_epoch/current_brand_access_epoch/effective/revision；无关系active/brand_epoch/revision为null，effective=false；revision只取BrandMembership |
| GET /employees/{employee_id}/brands/{brand_id}/module-memberships | 可选module_id(P1-P4)、limit、cursor | items+next_cursor；逐P1-P4投影，employee_id/brand_id/module_id/configured/active/brand_epoch/current_brand_access_epoch/effective/revision；缺行字段null，独立子关系revision |

B1具体单对象示例与契约第七节对单关系的说明作为集合分页通则的具体例外；不静默把B1改成数组。B1没有分页，任何cursor拒绝422。所有query键只能出现一次且非空，未知参数/非法ID/模块/limit返回422 VALIDATION_ERROR。ID语法沿validID。

Permission：保持现有requireAdmin、authorize及写接口不变。当前三个管理读取仅有效超级管理员可访问；非员工/普通员工/委托应用授权均403。现有模型只有应用动作级授权，没有覆盖未配置应用的品牌级管理读取范围、目标员工可管理集合，不能据employee.grant.manage或brand.application.manage推定完整品牌/员工读取范围。因此按批准契约第六节fail-closed，委托范围NOT_SUPPORTED_FAIL_CLOSED，不是已支持委托管理员全部读取；需独立权限模型变更后才开放，不新增权限动作。鉴权和管理资格先于目标存在性返回，跨品牌无管理权者看不到员工/品牌存在信息。超管可在既有全局管理边界读取停用品牌及停用目标员工历史；调用超管自身停用仍401。

effective：B1=目标员工ACTIVE且品牌ACTIVE且关系active且brand_epoch等于当前Brand.Epoch；B2还要求父品牌成员effective。原始active/epoch/revision保持数据库值，失效不回写、不自动授权。configured=false的null投影不是已撤销关系或伪造revision0。

Pagination：A/B2沿用现有HMAC-SHA256 cursor签名key、limit规则和items+next_cursor结构，新增路由的SQL范围限定/键集分页替代mgPage全量内存切片；原有列表mgPage行为不变。limit默认20、1–100。A按Application.id稳定排序、WHERE id>cursor.After、LIMIT limit+1，LEFT JOIN仅指定brand_id；B2数据域固定四模块，查询最多4行，在这固定域内分页，不遍历其他品牌或全部员工。

Cursor绑定可信主体Kind/Subject/EmployeeID、路由/查询范围、brand_id及当前品牌access_epoch/revision、筛选与limit；B2还绑定目标employee_id、员工状态/revision及父品牌成员投影。有效期5分钟，由签名覆盖。limit默认20、1–100；无效/过期/跨上下文422 CURSOR_INVALID，已消费409 CURSOR_CONFLICT。B1不接受Cursor。每次继续请求先验证身份、员工ACTIVE及当前管理权限，再验证签名、TTL和请求绑定，任一步不通过都不能写入运营台账，不因Cursor豁免撤权或扩大委托管理员范围。

A/B2消费使用共享数据库的独立事务：原子INSERT nonce主键/唯一约束，随后回读真实owner并与本次请求owner核对；只有owner确认且事务成功提交后，才执行后续业务SELECT。不先查不存在再插入，不仅依赖RowsAffected；即使MySQL clientFoundRows把重复no-op报告为1，owner不符仍拒绝。最多一个并发请求消费成功，不依赖进程内nonce/mutex、Redis或Nginx粘性会话。HA两个副本必须共用受控签名密钥和数据库台账；跨节点/重启接续不以本机内存为事实源。没有原10000项内存集合上限，生产台账容量/清理频率仍待实测审批。

| 消费结果 | 响应及客户端处理 |
|---|---|
| 依赖故障且消费事务确定未提交 | 脱敏503、outcome=NOT_APPLIED；不得执行后续业务SELECT。数据库恢复后允许重新提交原Cursor；不将既有409消费冲突当作可重试未提交 |
| 消费已提交，后续业务SELECT失败 | 脱敏503、outcome=NOT_APPLIED表示本次业务读取未完成，消费记录仍保留；不得回滚、删除或复活该Cursor，客户端从第一页获取新Cursor |
| 提交回执故障、结果未知 | 脱敏503、outcome=UNKNOWN；不猜测消费已提交或未提交，不自动删除台账或重放；先核实实际台账及owner，再按已确认分支处理 |

以上失败均retryable=false，保持既有错误Envelope，不由服务自动重试管理写入。分页不提供多查询或跨HTTP请求的静态快照；逐SELECT观察已提交状态，revision/epoch来自真实记录，后续写仍使用既有CAS409。真实引擎排序/并发/性能仍待单独验证。

Errors：沿用error:{code,message,request_id,retryable,outcome}。401 UNAUTHENTICATED；403 PERMISSION_DENIED；404 RESOURCE_NOT_FOUND（获准超管目标不存在）；422 VALIDATION_ERROR/CURSOR_INVALID；409 CURSOR_CONFLICT；503 DEPENDENCY_UNAVAILABLE。非not-found数据库异常脱敏503，不返回SQL或敏感错误，不伪装空列表或清除用户身份；明确提交未知时保持UNKNOWN。Idempotency：GET无需Idempotency-Key，不创建业务幂等或audit行，不调用外部适配器；CursorConsumption是独立防重放运营状态，不是业务审计或业务幂等。

Lifecycle：过期Cursor拒绝，GET不自动清理。只有已有明确授权的`cleanup-auth`运维命令可删除expires_at已到期的消费记录，不得删除仍有效记录；清理失败安全报错且不修改业务授权。本轮不执行该CLI命令，不新增运维清理授权；隔离合成SQLite测试调用清理方法验证边界，不能写成真实运维执行。

Portal Consumer：品牌应用配置、员工品牌/模块成员页面，字段及空状态已由同一项目负责人专项批准；Portal源码不属本轮。Backward Compatibility：只新增三GET，不改变原目录/写接口/冻结Envelope，正式公司UAC和Portal运行联调未执行。PR6历史源码与验证见MANAGEMENT_READ_API_V1.md；当前V1.1同步与静态OpenAPI核对见CURSOR_CONTRACT_ALIGNMENT_V1.md；不能将委托fail-closed或合成SQLite声明为完整生产功能验证。

## OPS_CORE_DATABASE_PORTABILITY_HA_V1 兼容增量

三GET路径/请求/返回字段/权限/真实revision与epoch保持批准契约不变；B1仍单对象。HA下使用共享受控签名key，A/B2一次性cursor消费台账持久化到共享DB独立事务，跨节点/重启可继续；非法/过期/跨范围422、已消费409、依赖故障503。原v1 cursor需重新第一页。无业务/审计/幂等写，唯一允许的GET内部写由中央V1.1第十三节限定为cursor_consumptions运营消费台账；ADR-020仅提供共享状态架构方向，不能单独替代API契约批准；GET发放cursor不写入，不自动清理。读取不是多查询事务快照；逐SELECT读取提交状态，版本仍真实，写入CAS409。TTL5分钟，旧10000内存容量上限不再适用，详见DATABASE。

HA 运行时契约读取失败（含请求取消）返回 503 DEPENDENCY_UNAVAILABLE。成功读取的契约与预期不一致时返回 503 HA_CONTRACT_MISMATCH。

原mgPage改实例受控key，其他分页/响应语义保持（不将旧列表伪称keyset）。委托管理员仍按原模型fail-closed，不新增动作或扩大管理员。Session/OIDC查询非not-found故障按统一503处理，缺失/停用/nonce/state/CSRF拒绝与刷新已消费安全终态保持。业务事务提交回执未知outcome=UNKNOWN/503/retryable=false；不得盲重放写入。OpenAPI与冻结Envelope字节保持，当前无公开API增删。真实Consumer运行与公司UAC仍未执行。

## M1 request_id 一致性修复

每次进入 App.ServeHTTP 时由服务端生成一次128位随机hex request ID，保存在私有请求上下文；不采纳客户端 X-Request-ID。响应 X-Request-ID、错误 error.request_id 与启用 request_id 的应用日志使用同一值；成功响应只要求 Header 与日志一致。覆盖健康、认证拒绝、权限拒绝、依赖故障及进入路由前的HA拒绝；默认路由响应也带 Header。消费者为 Portal、P1-P4 和未来 Agent/Worker：这是已有字段的兼容性修复，无路由、DTO、错误码、权限或冻结执行 Envelope 结构变更，无客户端迁移要求；回退代码将恢复旧的不一致缺陷，日志关联验收不可据旧版本宣称通过。真实消费者/ELK接入仍未验证。

## OPS_CORE_BRAND_MANAGEMENT_V1（本地实现，REVIEW）

只扩展原品牌接口，API Owner授权来源为本次品牌专项指令；不扩大委托权限，不修改中央三GET或冻结Envelope。直接消费者ops-portal；P1-P4继续按原brand_id/权限消费，无新增授权，真实Consumer联调NOT_RUN。

| Method / Path（前缀/api/core/v1） | 输入 / 输出 | 权限 |
|---|---|---|
| GET /brands | 可选q/limit/cursor，items+next_cursor，仅当前有效授权且启用品牌 | 既有mgBrandAccess |
| GET /admin/brands | 同上，含停用历史品牌 | 既有requireAdmin |
| GET /brands/{brand_id} | 单品牌完整投影，无query | 超管可看历史；其他员工须当前有效品牌成员 |
| POST /brands | display_name；official_name可省略或null；aliases默认[]；verification_status默认PENDING；201完整投影 | 仅requireAdmin |
| PATCH /brands/{brand_id} | 至少一项资料或状态+expected_revision>=1+reason（1–500 rune）；200完整投影 | 仅requireAdmin |

投影：brand_id、name、display_name、official_name、aliases、status、brand_status、verification_status、access_epoch、revision。ID由服务端随机生成、永久不改，不接受客户指定ID。display_name必填且非空白、最多200 rune、禁止控制字符；official_name为null或同限长非空文本；不擅自补官方名称。verification_status只取VERIFIED/PENDING，表示业务确认状态，不代表第三方官方核验。候选VERIFIED依据负责人确认。

兼容：name为display_name旧名，同一Name列；POST/PATCH允许旧name替代display_name，两者同时提交必须完全相同。status旧返回ACTIVE/INACTIVE保持；新增brand_status对应ENABLED/DISABLED。PATCH status接受新旧状态枚举，brand_status也映射同一内部状态，同时提交必须一致，否则422。新建默认DISABLED/INACTIVE；停用沿原epoch递增，恢复需重新授权。official_name PATCH省略不变，null清空；aliases提交数组整体替换（[]清空）。禁止物理删除，不级联删除关系/授权/文件/业务历史。

名称与别名按Unicode小写、去首尾空白及连续空白折叠后匹配；不做Unicode兼容折叠或猜测品牌合并。搜索q匹配display_name/非空official_name/aliases，返回按真实brand_id一条，不按命中的别名展开。q最多200 rune，query不接受重复/未知键，分页仍沿原mgPage及其规模边界；q绑定分页上下文，不改Cursor模块。

名称/官方名称/别名跨品牌冲突由归一化词SHA256主键原子保留+owner回读拒绝409 BRAND_NAME_CONFLICT；同品牌别名大小写等同展示名可保留（NIKE/Nike），别名数组内归一化重复拒绝422。最多50条别名，各最多200 rune。两个例外仅限精确历史组合AF&HCO→Abercrombie & Fitch/Hollister、爱茉莉&coach→爱茉莉/Coach。只能这两个对应品牌持有，不能以组合为新品牌名称；组合搜索要求归一化后完整相等，不能通过片段把关联品牌误归属。候选保留显式来源关系。

写接口沿原Idempotency-Key/事务及CAS，所有更新必须expected_revision；旧版本409 REVISION_CONFLICT；ID不能改。普通员工/委托应用管理员不能写品牌主数据，品牌可见不等于管理权，不能表达品牌主数据管理范围的委托继续403；无权读取隐藏404，依赖异常503原Envelope脱敏，不返回SQL/驱动信息。不得据503自动重试可能提交未知的写入。

审计：创建BRAND_CREATED；修改BRAND_UPDATED；ACTIVE→INACTIVE为BRAND_DISABLED；别名变更另记BRAND_ALIAS_UPDATED（同一revision）。均在对应事务中记录actor_id、brand_id、action、before/after资料摘要、revision、request_id及occurred_at/received_at；request_id仅取服务端HTTP入口生成的请求上下文，与响应X-Request-ID相同；忽略客户端提供的X-Request-ID，不用其伪造审计关联。GET不生成业务修改审计。审计失败时业务及名称保留一并回滚；commit回执未知沿原UNKNOWN。

回滚：新字段为加法兼容但旧源码写品牌不能维护名称保留表，因此不能与旧写节点混跑或仅回滚二进制继续写入。迁移/服务版本需一致；无自动down、不删旧ledger。其他写接口、三管理读取字段及执行Envelope不变。OpenAPI由现有生成器同步，语义必填组合由本契约与行为测试约束。

品牌复核增量：正式名称A→B解码到新指针，审计before保留A；aliases仅接受数组，显式null拒绝422，省略不变/默认[]。新增不同品牌并发争抢同一归一化名称/别名断言，仅一方成功，败者不遗留品牌/名称保留/创建审计。

## PR #9 审核整改 R1/R2/R3

所有通过App.ServeHTTP的HTTP请求在身份验证/HA检查/路由之前生成一次服务端request_id，经私有请求上下文及响应封装传递。响应X-Request-ID、错误Envelope的error.request_id、该请求实际产生的品牌业务审计details.request_id保持一致；忽略客户端同名Header，也不采用响应附带的覆盖值。错误Envelope的五个字段、业务错误码、outcome及状态码不变；无新增公开路径/请求或响应JSON结构。幂等重放不生成第二份业务审计，原审计保留原请求ID，本次响应使用本次请求ID。

候选华润零售增加已确认别名华润，Columbia增加已确认别名哥伦比亚；两者正式展示名、official_name=null、26品牌数与其他别名/组合关系不变。Schema要求两别名存在；搜索四种名称返回各自同一brand_id且不重复。不自动导入候选。品牌名称保留的Schema启动/HA验证强化为实际数据库key_hash单列主键，不以模型标签/列存在替代唯一性证明；不自动修复。

## PR8 适配 PR9 的日志关联

PR9已合并到main cb493863fee9ae121e2da798064ad2b90a688800，request_id.go/beginRequest/serverRequestID及原响应封装是唯一request_id标准。PR8删除重复Context与额外请求参数，ELK只读取Core响应X-Request-ID；品牌审计、Header、错误Envelope及日志使用同一服务端ID。日志包装不生成/覆盖ID，Result.Headers不能覆盖Core ID。品牌幂等重放仍按PR9保留原审计ID与本次响应ID的原有语义。没有新接口/字段/错误码或冻结Envelope变更；日志失败仍保留已提交响应并请求停止。

## 授权查询故障与品牌可见性

品牌可见性、成员关系与授权配置、数仓员工与数据集授权、自动化资源与绑定员工校验分别处理记录不存在与查询故障。明确缺失或拒绝沿用对应的 403 或 404。查询故障返回脱敏的 503 DEPENDENCY_UNAVAILABLE，error 结构沿用现有契约。品牌列表仅跳过按 404 隐藏的品牌，遇到查询故障时整次请求返回 503。

## 下载授权与正式审计的数据库故障

文件授权签发、原键重放及下载时，授权查询故障返回脱敏 503 DEPENDENCY_UNAVAILABLE。首次签发中的授权及幂等预留随事务回滚，下载失败不返回内容或记录成功审计。实际缺失或过期仍按对应 403 拒绝。

正式审计接收时，应用查询故障及请求取消返回同一依赖错误，实际应用缺失或模块不匹配沿用 422 VALIDATION_ERROR。失败不写入接收回执，恢复后按原事件标识去重。原提交结果 UNKNOWN 的回读规则仍适用。

## 文件上传生命周期与授权重放

上传入口在读取 multipart 之前完成身份验证。文件内容在事务外流式暂存并计算 SHA256，原有 multipart、文件名、字段和文件大小校验继续适用。最终提交重新校验员工、品牌、应用及上传权限。收到请求体后才开始写入文件元数据、幂等结果和上传审计。暂存容量满时返回 503 UPLOAD_CAPACITY_UNAVAILABLE，已开始的接收和其他数据库请求可继续处理。

配置 `shared_nas_root` 且同时开启 `operation_receipts`、`operation_receipt_uploads` 时，`POST /api/core/v1/files` 为有权员工使用共享文件存储。生产模式仍要求实际 NFS 挂载。Core 在预留新回执前打开共享根目录，无法打开时返回 503 `FILE_ADAPTER_UNAVAILABLE`。授权预检和最终提交均要求上传及元数据读取权限，已提交回执按原编号、权限和内容摘要重放。上传、下载和未知回执恢复使用同一存储根。

POST 文件访问授权首次签发为 60 秒。相同幂等键和请求内容继续返回原 201 响应及原到期时间，过期后也相同。下载仍验证当前权限、授权归属和有效期。新键可签发新授权，同键异参返回 409。文件元数据缺少任务时仍序列化为 `task_id: null`。

## R2 上传前置校验、超时与冲突

`brand_id`、`module_id`、`application_id` 三个 multipart 字段必须出现在 `file` 部分之前。字段齐全后立即校验格式并执行员工、品牌、应用与 `file.upload` 权限检查；未授权返回 403，品牌或应用不可用返回 403/404，上述拒绝都不再读取文件体。字段缺失或顺序不满足时返回 422 `VALIDATION_ERROR`，最终提交仍会重新校验，因为权限可能在接收期间变化。

- 请求体读取超过 20 秒返回 408 `UPLOAD_TIMEOUT`，不再落入 503 `DEPENDENCY_UNAVAILABLE`。客户端主动断开时连接已关闭，响应不可达。
- 暂存槽位耗尽返回 503 `UPLOAD_CAPACITY_UNAVAILABLE`；服务端先回收过期意图，只有确实回收出槽位才重试预留。槽位预留在元数据与权限预检通过之后才发生，因此字段顺序错误或未授权的请求优先返回 422/403，不占槽位。
- `previous_file_id` 指向的谱系已有更新版本时返回 409 `REVISION_CONFLICT`；并发提交触发唯一约束冲突时同样返回 409。
- 存储根不支持同卷 rename 或硬链接时，本地/测试模式的 serve 在开始监听前失败，不进入可接收上传的状态。

该路由的错误码枚举：403 `PERMISSION_DENIED`、404 `RESOURCE_NOT_FOUND`、408 `UPLOAD_TIMEOUT`、409 `REVISION_CONFLICT`、413 `FILE_TOO_LARGE`、422 `VALIDATION_ERROR` / `INVALID_FILE_NAME` / `IDEMPOTENCY_KEY_REQUIRED`、503 `UPLOAD_CAPACITY_UNAVAILABLE` / `DEPENDENCY_UNAVAILABLE` / `FILE_ADAPTER_UNAVAILABLE`。错误响应体结构与其他接口一致，retryable 仍为 false。

消费者影响：Portal 与其他上传消费者必须按上述字段顺序发送 multipart。本轮未取得 Portal 侧联调确认（NOT_RUN），兼容状态为待确认；P1-P4 不直接调用该上传入口。新增错误码只出现在既有 `POST /api/core/v1/files` 路由，不改动其他接口。

## 自动化执行状态迁移与清理

以下矩阵描述现有执行事实及 B 批收口后的本地处理。报告须匹配当前资源身份、租约、fence、冻结 Envelope 和事件 revision。过期、撤销或隔离时的报告只作协调证据，不推进原报告请求的状态。

| 当前执行状态 | 正常报告、领取或取消后的状态 | 可信核验和系统协调 |
|---|---|---|
| `QUEUED` | 领取到 `CLAIMED`；取消到 `CANCELLED` | 投递过期到 `EXPIRED` |
| `CLAIMED` | 报告到 `RUNNING`、`WAITING_FOR_USER`、`AUTH_EXPIRED`、`FAILED`、`OUTCOME_UNKNOWN` 或 `CANCELLED`；取消到 `CANCEL_REQUESTED` | 丢失当前租约或资源时到 `OUTCOME_UNKNOWN` |
| `RUNNING` | 报告到 `UPLOAD_PENDING`、`WAITING_FOR_USER`、`AUTH_EXPIRED`、`FAILED` 或 `OUTCOME_UNKNOWN`；取消到 `CANCEL_REQUESTED` | 同上 |
| `UPLOAD_PENDING` | 报告到 `VALIDATING`、`FAILED` 或 `OUTCOME_UNKNOWN`；取消到 `CANCEL_REQUESTED` | 同上 |
| `VALIDATING` | 报告到 `EXECUTION_COMPLETED`、`FAILED` 或 `OUTCOME_UNKNOWN`；取消到 `CANCEL_REQUESTED` | 同上 |
| `WAITING_FOR_USER` | 报告到 `RUNNING`、`AUTH_EXPIRED`、`CANCELLED`、`FAILED` 或 `OUTCOME_UNKNOWN`；取消到 `CANCEL_REQUESTED` | 同上 |
| `AUTH_EXPIRED` | 报告到 `WAITING_FOR_USER`、`CANCELLED` 或 `OUTCOME_UNKNOWN`；取消到 `CANCEL_REQUESTED` | 同上 |
| `CANCEL_REQUESTED` | 报告到 `CANCELLED`、`OUTCOME_UNKNOWN` 或 `CLEANUP_PENDING`；重复取消保留当前状态 | 丢失当前租约或资源时到 `OUTCOME_UNKNOWN` |
| `CLEANUP_PENDING` | 报告可转 `OUTCOME_UNKNOWN`；重复取消保留当前状态 | 当前租约仍有效、资源未撤销且账号锁的执行和 fence 匹配时，可信停止与清理证据可原子完成 `CANCELLED` 并释放账号锁。结果未知先走协调 |
| `OUTCOME_UNKNOWN` | 重复取消保留当前状态 | 可信结果核验可确认 `EXECUTION_COMPLETED`、`FAILED` 或 `CANCELLED`；仍需独立可信清理才可释放账号锁 |
| `EXECUTION_COMPLETED`、`FAILED`、`CANCELLED`、`EXPIRED` | 保留终态 | 只有独立可信清理且账号锁匹配时可释放锁；已完成清理的原键回放保留原回执，新关闭请求和旧续租拒绝 |

关闭回执 `closure_state` 独立于执行状态。客户端声明 `VERIFIED` 不等于可信验证。缺少证据或验证失败时保留账号锁和隔离状态。管理及执行读取用既有错误结构区分明确拒绝 403、对象缺失或须隐藏 404、查询故障 503。原跨品牌和跨资源隐藏边界继续适用。

## 角色权限校验与撤权

创建和更新角色时，应用不存在、板块或操作与目录不匹配返回 `422 VALIDATION_ERROR`。目录查询故障返回脱敏的 `503 DEPENDENCY_UNAVAILABLE`，角色、幂等记录和成功审计随事务回滚。

个人授权只有从 `ACTIVE` 到 `REVOKED` 才递增授权和员工 revision 并写入成功审计。同键同参在授权校验通过后回放首次结果。新幂等键撤销已非活跃的授权时，即使 revision 正确也返回 `409 REVISION_CONFLICT`，不写入变更或成功审计。同键异参继续返回 `409 IDEMPOTENCY_CONFLICT`。品牌和员工归属检查继续适用。

## OPS_CORE_OPERATION_RECEIPT_CONTRACT_V1 · 当前实现与设计来源

当前 Core 已包含操作回执实现及 `0006_operation_receipts` 迁移。中央 [固定版本阶段登记](https://github.com/srinnnn/ops-platform-docs/blob/4e3ff4a6055aeeced27e88e043082ee0ba30c2ee/00_MASTER/DOCUMENT_INDEX.md) 记录 `OPS_CORE_OPERATION_RECEIPT_IMPLEMENTATION=GRANTED_ONE_TIME`（2026-11-12，Core #34 与 Portal #8 的限定代码/迁移/测试/构建范围），Core #34 已合并；不是当前 NOT_IMPLEMENTED，也不是发布授权。

设计来源仍为 V1.0-draft.12；本次不更名或代签中央契约状态。`CONTRACT_REVIEW`、Core API Owner、Portal Consumer、权限与生命周期三项项目级审批已在该专项记录为 APPROVED（`SINGLE_OWNER_THREE_ROLES`，实名未登记）。原设计基线为 Core `807b8cef8b8d5cfb693df2ddcc723b928c6f3c2e` / 0005 与 Portal `44207e78d9e4caf8c8eec26928eae1a0b2789859`，只用于解释以下 R1–R7 条款的来源，不代表当前源码或迁移版本。

下文保留原设计中的“候选”和启用前验收用语，不据此重新开放或撤销已经记录的限定实施授权。现有 Core A/B/C 边界不扩大，目标数据库、Portal 具体版本、公司 SIT 和发布仍分别验收；`RELEASE_AUTHORIZATION=NOT_GRANTED`。HTTP 语义与固定摘要向量保持不变。

### 已实现接入说明

Core 在明确启用回执的配置中提供两个本人 GET 和显式确认 PUT。回执返回 `available_acknowledgement_mode` 指示当前可信条件允许的确认动作，未满足条件时为 null。该字段独立于已持久化的 `acknowledgement_mode`。确认仍由 Core 在事务内重校验。受保护写入首次提交返回原业务响应并携带 `Operation-Id`，同 ID、键和请求的重放返回当前权限下的本人回执投影。找不到旧的在线回执不允许再次执行。

### 范围与身份

首批候选覆盖员工创建/修改、品牌创建/修改、应用和角色管理、员工授权/撤销及文件上传。待审核白名单及启用条件见下文。文件上传须单独通过恢复验收后启用。下载授权凭证、数仓批次和自动化执行沿用现有专用流程。Core 回执描述 Core 写入和对应受控存储事实，P1–P4 业务结果由各模块判定。

查询与确认只接受 Core 认证的当前有效员工。操作归属为服务端推导的稳定员工标识，跨会话和设备保持一致。客户端不能指定其他员工身份。猜测他人回执与查无记录统一为 404。失去对象访问权时，本人仍可获得受控通用状态和回执 ID，隐藏品牌、对象、版本及错误细节。对象仍可读时确认必须通过当前权限及读回核验；仅在 R2 规定的权限撤销条件成立时，允许对 Core 提交事实进行 OUTCOME_ACKNOWLEDGED。回执 ID 不授予访问权。

### 标识、请求绑定与查询

| 项 | V1 候选 |
|---|---|
| 写入标识 | Portal 独立生成两个随机 UUID。用 `Operation-Id` 传 `operation_id`，沿用 `Idempotency-Key`。Core 绑定可信员工、白名单操作、作用域、原幂等键摘要及规范请求摘要（含路径、字段和已用的 revision/epoch）。同 ID 异参或原键绑定另一 ID 返回 409。同 ID、同键、同请求只能查询原状态或回放已确认的结果，并重新校验授权。 |
| 默认列表 | `GET /api/core/v1/operations` 返回本人的 `PENDING`、`UNKNOWN` 和未确认终态，包括未确认的 `NOT_APPLIED`。列表中的待核验状态和是否限制新写入按下表分别判断。 |
| 近期列表 | `GET /api/core/v1/operations?view=recent` 返回保留期内的终态回执，包括已确认记录。即使未确认终态超过近期窗口，仍可在默认列表和详情找回。 |
| 分页 | 两种视图返回 `items`、`next_cursor`；候选为按不可变 `created_at, operation_id` 排序的签名 keyset cursor，绑定员工与视图，默认 20 条、最多 100 条。GET、翻页和 Portal 自动刷新均无确认写入。 |
| 详情 | `GET /api/core/v1/operations/{operation_id}` 返回 `operation_id`、`operation_type`、`state`、`acknowledgement_state`、`acknowledgement_mode`、服务端生成的 `acknowledgement_reason`、`acknowledged_at`、`acknowledged_by`、`created_at`、`updated_at`。只有通过权限检查才返回最小作用域、`result_ref`（对象 ID、必要品牌及 revision/version）及脱敏 `error_code`；`OUTCOME_ACKNOWLEDGED` 时不得泄露当前已无权读取的对象细节。 |
| 可重新发现的 ID | 保存可返回的随机 UUID，以 `operation_id_hash` 做内部索引。原幂等键只保存摘要。查询不得返回请求摘要、原始幂等键、完整请求/响应、文件正文、密码、Token、Cookie、下载授权凭证或内部路径。 |
| 错误 | 使用现有错误 Envelope。401 需要重新登录，404 表示不存在或不可见，503 表示查询或依赖失败。查询缺失、空列表、超时、断网或过期不能证明原写入未生效。409 只拒绝该次请求，不能推断原操作结果。 |

Portal 是首批消费者。已启用路由对所有客户端一致执行服务端回执门禁，未纳入的接口维持现有契约。

### 结果状态与核验确认

操作结果 `state` 和员工核验 `acknowledgement_state` 独立持久化。后者只取 `UNACKNOWLEDGED`、`ACKNOWLEDGED`。核验状态无权改变业务结果。

| 操作结果 | 可信证据 | 允许确认 | 员工操作限制 |
|---|---|---|---|
| `PENDING` | 已独立登记，尚未取得终态证据 | 否 | 保持限制，超时触发协调 |
| `UNKNOWN` | 当前无充分证据判定结果 | 否 | 保持限制，只可按原回执协调 |
| `COMMITTED` | 同库业务事务及回执已共同提交，或有等价可信提交证据 | 当前仍有对象读取权限时，必须完成读回并选择 `OBJECT_VERIFIED`；Core 确认原员工的对象访问权限已撤销时，可选择 `OUTCOME_ACKNOWLEDGED` | 任一合法确认持久化后原子解除该操作的员工门禁；不恢复对象权限 |
| `NOT_APPLIED` | 已证明未执行或已回滚，且旧执行者无法继续写入；文件等路径还须完成安全处置 | 允许确认已知结果 | 证明成立即解除，确认不作为解锁前提 |

**候选接口**为 `PUT /api/core/v1/operations/{operation_id}/acknowledgement`，请求体仅允许 `mode=OBJECT_VERIFIED` 或 `mode=OUTCOME_ACKNOWLEDGED`。不得接收自报员工、确认时间、操作结果、资源版本或确认原因。使用可信会话、原操作员工归属、当前有效员工、既有 Origin/CSRF 校验。无会话 401，明确权限拒绝 403，缺失或他人回执 404。PENDING、UNKNOWN、确认模式不符合服务端事实或确认记录冲突返回明确 409；依赖异常返回脱敏 503。

Portal 正常核验路径必须先通过现有对象 GET 核对回执的对象 ID、适用品牌与 revision/version。可变对象不得低于已提交 revision，文件等不可变版本须精确匹配；成功后以 `mode=OBJECT_VERIFIED` 调用 PUT。读回超时、503、结果不匹配或其他暂时性故障均不得降级为结果知悉确认。

对 `COMMITTED`，`mode=OUTCOME_ACKNOWLEDGED` 仅在当前调用者仍是原操作所属的有效员工，且 Core 在服务端重新评估后确认该员工对原 `result_ref` 的对象读取权限已被撤销时允许。Core 必须从权限模型和原作用域自行得出该条件，不接受 Portal 自报“权限已撤销”或自报原因；若当前权限仍允许读取对象，必须走 `OBJECT_VERIFIED`；若检查遇到数据库/依赖故障，返回 503 并保持未确认。对 `NOT_APPLIED`，只有 Core 已取得可信未生效证据并解除原门禁后，员工才可选择 `OUTCOME_ACKNOWLEDGED` 记录已知结果；该确认不参与解锁，也不得解除该员工后续新操作的门禁。该模式只表示员工已知悉 Core 持久记录的操作结果，不表示员工看过或核验了业务对象、对象内容正确、后续业务流程完成，也不授予或恢复任何品牌/对象权限。响应及跨设备列表只展示受控的通用操作结果，不返回已无权读取的对象 ID、品牌、revision、文件元数据或其他受限细节。

Core 在 PUT 内按已保存的 `result_ref` 和当前权限重新验证所选模式。`OBJECT_VERIFIED` 要求当前对象授权及最小读回谓词通过；`OUTCOME_ACKNOWLEDGED` 要求服务端确认对象访问权限确已撤销。员工显式选择对应确认动作后才提交 PUT。对象读取因临时故障不可用时不得使用 OUTCOME 模式。

Core 生成 UTC `acknowledged_at`，从可信身份生成 `acknowledged_by`，并持久化 `acknowledgement_mode` 与服务端推导的 `acknowledgement_reason`（候选值：`OBJECT_READBACK_VERIFIED`、`RESOURCE_ACCESS_REVOKED`、`NOT_APPLIED_CONFIRMED`）；未确认时确认字段均为 null。持久核验采用单次条件写入。相同员工以相同 mode 重复确认回放原时间和记录，响应 200；已确认后以不同 mode 改写确认类型返回 409 `ACKNOWLEDGEMENT_CONFLICT`，不得覆盖首次确认。同一员工并发确认只保留一份结果。`COMMITTED` 的任一合法确认及释放仍归属该操作的员工门禁必须在同一事务完成；`NOT_APPLIED` 的门禁已由可信未生效证明解除，后续可选的 OUTCOME 知悉确认不得影响新操作门禁。确认只写核验记录及对应运营门禁，不写业务表、不推进 `state`，也不构成业务提交证据。

### R2 决策：结果知悉确认（OUTCOME_ACKNOWLEDGED）

项目负责人已选择方案 Outcome，`OUTCOME_ACKNOWLEDGEMENT=APPROVED`。该决定只补充员工因资源权限撤销而无法读回已提交对象时的确认路径，不扩大业务权限，也不把对象核验降格为形式点击。

- `acknowledgement_state` 仍为 `UNACKNOWLEDGED` / `ACKNOWLEDGED`；`acknowledgement_mode` 独立记录 `OBJECT_VERIFIED` / `OUTCOME_ACKNOWLEDGED`。
- `COMMITTED + OBJECT_VERIFIED`：对象仍可读时，Portal 必须完成对象读回和版本核对，再由员工显式确认。
- `COMMITTED + OUTCOME_ACKNOWLEDGED`：仅在 Core 证明原员工当前已失去该对象读取权限时允许。员工确认的是“Core 已提交该操作”这一事实，不是对象内容正确或后续业务成功。
- `NOT_APPLIED + OUTCOME_ACKNOWLEDGED`：仅为可选的结果知悉记录；可信未生效证据已经解除原门禁，确认不得影响新操作门禁。
- 临时 GET 故障、数据库故障、网络超时、读回版本不匹配不能作为权限撤销证据，也不能触发 OUTCOME 模式。
- 结果知悉确认由原操作员工本人完成；Core 服务端生成确认时间、主体、模式和原因。确认记录跨设备同步。确认成功后原员工级门禁可解除，但资源权限不恢复，后续每个写请求仍须重新执行正常授权。
- `NOT_APPLIED` 的门禁按可信未生效证据解除；员工可选用 OUTCOME 模式确认已知结果，但不得影响该员工之后的新操作门禁。
- 管理员代确认、委托确认、账号停用后的人工解锁及批量豁免不在本次批准范围，须另行评审。

Portal 文案必须区分“对象已核验”和“仅知悉 Core 提交结果”。OUTCOME_ACKNOWLEDGED 不得显示为“业务已核验”或“业务流程完成”。

### R3 内部撤权证据

对尚未确认的 `COMMITTED` 回执，Core 在确认事务内以原操作的可信员工身份、持久化 `result_ref`（对象类型、ID、适用作用域及提交版本）和当前主库事实重新判定原对象的读取资格。先确认员工仍有效且是回执所有者。内部核对对象存在、归属和读回版本，区分资源整体状态与针对该员工的权限变化。仅在存在可信的原读取资格或针对原对象读取资格的撤销证据、当前完整授权判定确实拒绝读取时，才能得出 `ACCESS_REVOKED`。原读取资格可由提交时按既有读取规则生成的最小服务端证据，或可信授权历史证明。成功执行原写入本身不能证明曾有读取资格。

| 内部判定 | 确认规则 |
|---|---|
| `ACCESS_ALLOWED` | 按原有读回条件使用 `OBJECT_VERIFIED`。 |
| `ACCESS_REVOKED` | 仅此判定可开启 `COMMITTED` 的 `OUTCOME_ACKNOWLEDGED`。例如可信品牌成员关系被移除、停用或因 epoch 变化失效，且原对象存在、范围一致、相关资源仍可用，并已确认当前没有其他有效授权路径。 |
| `OBJECT_NOT_FOUND` / `RESOURCE_MISMATCH` / `VERSION_MISMATCH` | 禁止 Outcome，保留未确认和门禁。 |
| `BRAND_DISABLED` / 应用停用、未开通等资源状态拒绝 | 禁止 Outcome，保留未确认和门禁。 |
| `DEPENDENCY_UNAVAILABLE` / 撤权证据不充分 | 禁止 Outcome，保留未确认和门禁。依赖失败返回既有脱敏 503，其他不满足 Outcome 条件沿用候选 409 `ACKNOWLEDGEMENT_MODE_NOT_ALLOWED`。 |

内部判定不得从公开 HTTP 403/404、`isAuthorizationDenial()`、Portal 上报或单次 GET 失败推导。即使真实撤权对外表现为隐藏 404，也按内部证据判定；真实对象缺失或资源状态拒绝不能被同时存在的权限拒绝掩盖。复用既有读取权限规则和版本谓词，内部核对不授予访问权，也不向客户端暴露判定分类、隐藏对象的存在性或受限字段。确认提交前须保证权限判定与门禁更新一致，使用事务锁定或等价的版本条件重校验；无法证明一致时保持未确认。相同模式的已确认回放仍沿用首次记录，对象细节仍按当前权限过滤。

### 独立预留、业务事务与故障恢复

当前 `Auth()` 在调用 Handler 前开启业务事务。实施候选为覆盖路由专用的预留层。复用认证、员工状态、CSRF、权限、错误和审计规则，并使原业务 Handler 运行于后续独立的业务事务。

1. 在任何业务副作用前验证身份、员工有效性、CSRF、输入和最小作用域。使用独立短事务原子占用每员工唯一门禁、分配执行代次并写入 `PENDING`，三者共同提交。门禁由共享数据库的唯一约束或等价原子操作保证，不依赖 Portal 内存锁或 Core 进程内 Mutex。登记提交回执丢失时，从主库确认原记录、门禁及代次后才允许执行。查无记录保留未确认语义。
2. 原业务事务先锁员工门禁、再锁回执，复核门禁归属、状态、执行代次及请求绑定，再按原路径复核授权和 revision/epoch，执行写入与审计。业务数据、原幂等结果、审计及 `COMMITTED` 原子提交。`COMMITTED` 保留员工门禁直到持久确认。多入口涉及同一门禁和回执时采用一致加锁顺序，避免跨事务反向取锁。
3. 若原事务已确定回滚，独立事务核对回执和原执行归属，失效旧执行代次，确认没有遗留副作用后登记 `NOT_APPLIED` 并释放该操作的门禁。若提交结果未知，只保留未决状态并从主库回读；不能根据驱动错误、HTTP 结果或时钟推断未生效。
4. 租约过期触发可信协调。协调器取得同一锁、确认原业务事务结束后更新执行代次，阻止旧执行者续写。同库路径只有在无提交事实、原事务确定结束且旧代次失效时才可确认未生效。证据缺失、冲突或有未处置的事务外效果时保留 `PENDING` 或 `UNKNOWN`。协调到 `COMMITTED` 时仍需要员工核验和持久确认。
5. 文件上传沿用 `FileUploadIntent`、封存证据和恢复协议。身份及作用域预检通过后，先登记回执，再创建暂存意图或文件，并持久绑定意图和执行代次。流式读取及 SHA256 完成后绑定最终摘要；摘要未知期间的重复请求只允许查询。发布前复核代次和权限。文件元数据、原业务幂等及 `COMMITTED` 同事务提交。结果未知时核对主库、意图、封存证据及正式文件；只有确认未提交并安全处置可归属副作用，才可登记 `NOT_APPLIED`。文件路径单独验证进程中断和双引擎后再启用。

未决或未确认回执与核验所需幂等证据均不得被普通 TTL 清理。已确认终态的保留期限、摘要留存及到期策略单独制定。Portal 登录恢复、切页或换设备后从 Core 读取同一份核验状态与时间，不以 sessionStorage、localStorage、浏览器缓存或原标签页维持核验事实。查询失败时保持已知的限制并重试读回；服务器对新写入仍执行原子门禁。


### 受保护写入白名单与启用条件

以下为 `V1.0-draft.12` 待审核白名单，已对照固定 Core 路由和 Portal 写入调用。路径均以 `/api/core/v1` 开头。

| 方法 | 路径 | 启用批次 |
|---|---|---|
| POST | `/employees` | 管理写入 |
| PATCH | `/employees/{employee_id}` | 管理写入 |
| PUT | `/employees/{employee_id}/superadmin` | 管理写入 |
| POST | `/brands` | 管理写入 |
| PATCH | `/brands/{brand_id}` | 管理写入 |
| POST | `/applications` | 管理写入 |
| PATCH | `/applications/{application_id}` | 管理写入 |
| POST | `/roles` | 管理写入 |
| PATCH | `/roles/{role_id}` | 管理写入 |
| POST | `/employees/{employee_id}/grants` | 管理写入 |
| POST | `/employees/{employee_id}/grants/{grant_id}/revoke` | 管理写入 |
| POST | `/files` | 文件专项通过事务外恢复验收后启用 |

新建授权须提交 `starts_at`（RFC 3339 时间）；生效区间为 `[starts_at, expires_at)`，未提供 `expires_at` 表示无结束时间。历史授权的 `starts_at` 未知时不得用于鉴权，须由负责人确认后重新授权；历史记录及回执保留。已有操作重放继续使用原始请求摘要。

品牌应用开通、员工品牌/板块成员写入及 `/files/metadata` 未出现在固定 Portal 的受保护写入调用中，本次不纳入。认证、身份绑定、下载授权、数仓、自动化及运维命令继续使用各自契约。确认 PUT 是核验路径，允许在原门禁仍被占用时处理对应回执，无需新建回执或获取新的幂等键。

按服务端实际匹配的 Method + Path 选择受保护路由，所有已启用路由上的消费者必须提供有效的 `Operation-Id` 和原 `Idempotency-Key`。缺少 `Operation-Id` 返回 422 `OPERATION_ID_REQUIRED`，非法或重复值返回 422 `INVALID_OPERATION_ID`，既有幂等键校验继续适用。在登记和副作用前拒绝。门禁服务或存储不可用时返回脱敏 503；不得按请求头缺失、客户端身份/版本、页面能力检测或依赖故障放行旧写入。能力检测只控制 Portal 展示。启用前验收所有副本统一执行拒绝，禁止混跑可绕过门禁的旧写入口。

所有已启用路由共享一个员工级门禁，范围不因设备、标签页、品牌、对象或操作类型变化。另一个回执占用时，新请求返回 409 `OPERATION_GATE_OCCUPIED`，不登记新操作，不产生业务副作用。Portal 以本人默认列表找回占用门禁的回执，再查询详情或按当前状态核验。409 响应沿用既有 Envelope，避免额外泄漏对象信息；仍有未决回执时不得换键自动重发原请求。同一回执同参继续走原绑定查询/回放；同 ID 异参为 409 `OPERATION_ID_CONFLICT`，同幂等键异参或关联另一回执为 409 `IDEMPOTENCY_CONFLICT`。

确认 PUT 的 PENDING/UNKNOWN 拒绝候选为 409 `OPERATION_NOT_CONFIRMABLE`。模式与可信状态不符为 409 `ACKNOWLEDGEMENT_MODE_NOT_ALLOWED`，对象读回谓词不符为 409 `OPERATION_READBACK_MISMATCH`，既有不同模式确认保持 409 `ACKNOWLEDGEMENT_CONFLICT`。COMMITTED 的 OUTCOME 路径必须有授权层的明确、可归因拒绝，绑定该员工及原作用域；对外的隐藏 404、对象缺失或版本不符不能单独作为证明。若依赖故障，返回 503，原门禁继续保持。

### 状态迁移与锁顺序

| 当前结果 | 允许迁移 | 触发证据 |
|---|---|---|
| 尚无回执 | `PENDING` | 独立短事务同时登记员工门禁、执行代次及原请求绑定 |
| `PENDING` | `COMMITTED` / `NOT_APPLIED` / `UNKNOWN` | 已证实业务提交；或确定未生效且旧代次已隔离；或有真实结果不确定且尚无终态证据 |
| `UNKNOWN` | `COMMITTED` / `NOT_APPLIED` | 可信协调确认已提交；或同时证明未生效、旧代次已隔离及必要的事务外处置已完成 |
| `COMMITTED` | 无 | PUT 只改变核验状态及对应门禁 |
| `NOT_APPLIED` | 无 | PUT 只登记可选知悉，不能释放其他操作的门禁 |

等待、轮询、拒绝或同键回放不要求写入状态。PENDING 可以继续等待，UNKNOWN 不回退 PENDING，也不自动重执行。可信协调采用与原业务提交相同的事务证明和权限边界。

### R3 数据库锁顺序

回执相关事务按 **`EmployeeGate → OperationReceipt → IdempotencyRecord → FileUploadIntent → Business Rows`** 取得数据库锁。若归档需要锁定归档记录，在涉及的上述锁之后取得。行更新、唯一键预留及条件删除等会取得锁的语句同样遵守顺序。仅使用当前路径需要的锁，可以跳过无关层级；不可在持有后序锁时再获取前序锁。业务行内部继续使用该路由原有顺序。

| 路径 | 适用顺序与约束 |
|---|---|
| 预留、受保护写入和幂等回放 | 先处理员工门禁与回执，再进入原幂等键的原子预留或锁定读。独立预留只获取其需要的锁；取得幂等锁后再处理意图及业务行。既有结果的幂等回放不得执行原业务写入。 |
| 确认和门禁释放 | 先锁员工门禁、再锁回执；需要当前权限或对象锁时遵循业务行顺序。释放时再次核对门禁所指回执及代次。确认旧回执不能解除后续操作的门禁。 |
| 协调和已知回滚登记 | 先锁门禁与回执，复核原执行代次与状态。涉及幂等证据、文件意图或业务结果时按全局顺序锁定；确认原事务结束及原代次失效后，才可按状态矩阵更新或释放。 |
| Grant 创建与撤销 | 固定基线中创建经 `mgFind()` 先锁品牌、目标员工、应用及适用角色，撤销先锁 Grant，两者均先于 `idem()`。启用前须重排为先锁员工门禁、回执及稳定幂等键，再按原有业务行顺序加锁。允许无锁定位品牌、Grant 和当前 epoch；epoch 只参与原请求绑定与持锁复核。锁后复核作用域、权限、epoch、父级成员、授权状态及适用 revision。关联变化时拒绝本次写入并按原回执协调，不能重绑原键。旧 epoch 摘要只用于 R5 的兼容查询。 |
| Grant 读回 GET | 固定基线的 `GET /employees/{employee_id}/grants?brand_id={brand_id}` 通过 `mgFind()` 锁定员工和品牌行。启用 Grant 回执前，这两处改用普通只读查询，不使用 `FOR UPDATE` 或其他显式业务行锁。保留当前有效超管校验、员工与品牌存在性检查、授权记录的员工和品牌过滤、分页及 404/503 分类。该 GET 不获取门禁、回执或幂等锁；确认 PUT 的权限与版本重校验仍按上表执行。 |
| 文件暂存、发布和恢复 | 同一事务需访问幂等记录及意图时，先锁 `IdempotencyRecord`。主干上传提交当前先更新意图，再调用 `idem()`；接入受保护上传前须调整该路径并通过并发恢复验收。单独的暂存或意图维护事务可以只使用所需后序锁，但不能持有意图锁再回头取得门禁、回执或幂等锁；关联回执的恢复按全局顺序重新进入事务。文件流式读取仍在数据库事务外。 |
| 归档和防重放记录 | 涉及在线记录、原幂等键和归档记录时，从员工门禁与回执开始，先锁原幂等键对应记录，再处理归档行。若最小防重放标记替代在线幂等记录，参与原键互斥时视作 `IdempotencyRecord` 层级，不能先锁归档行再检查或恢复原键。 |

可按操作 ID、原键摘要、存储键或归档索引无锁定位候选记录。定位不能用于决定确认、释放、回放或清理。加锁后须重新核对归属、回执绑定、当前状态、执行代次，以及路径涉及的请求摘要、意图阶段或归档资格。关联变化时释放当前事务，再按顺序重新定位；不能在事务中反向补锁。员工门禁通过数据库唯一键原子取得。普通 GET 不取写锁。

### 已确认终态保留与归档候选

`PENDING`、`UNKNOWN` 和任何未确认回执不进入普通 TTL 清理，包括已凭证据解除门禁的未确认 `NOT_APPLIED`。相关幂等和恢复证据保留到不再需要核验。

候选期限以 UTC `acknowledged_at` 起算。已确认终态在线保留 90 天，之后进入限权的最小摘要归档，至确认起满 365 天。归档不进入在线 `view=recent`，由既有受控审计流程访问。最小摘要保留受控回执标识、操作类型、结果状态、确认模式及必要时间戳，并包含由 Core 持久化的 `acknowledged_by` 对应的稳定、可审计员工引用。该引用应能由获准审计流程核对确认主体，无需存放姓名、邮箱、会话、凭据、请求或业务对象正文。

V1 候选采用**永久保留最小防重放记录**。请求的两个随机 UUID 没有可验证的有效期。90 天在线、365 天总保留只适用于回执和归档摘要，不能作为删除最后一份防重放记录的依据。这两个期限、归档及清理政策仍待审批。

- 每个已预留的 `operation_id_hash` 持久占用同一个全局唯一命名空间，覆盖在线、归档和摘要删除后。原幂等键摘要在可信员工、受保护操作类型及稳定业务作用域内唯一。品牌 epoch 等可变值保留在原绑定证据中，变化后也不能让原键重新可用。
- 仅保留实施唯一约束和冲突判定所需的摘要及绑定，包括员工引用、稳定作用域、原幂等键摘要、`operation_id_hash`、原作用域及规范请求摘要。保留最小防重放记录无需保留原始标识、请求体、业务对象、确认详情或响应内容；记录仅供 Core 内部使用。
- 预留、归档或清理必须通过数据库原子约束保证两个标识连续受保护，不能产生可重新预留的空档。完全匹配的旧请求只可回放当前有权获得的原安全结果或走只读核验。原结果不可在线回放时，仍须拒绝重新执行。同 ID 异参、同键异参或另绑新 ID 继续沿用既有候选冲突语义。旧 ID 的保护不得泄露其他员工的回执，摘要缺失或不可见也不能证明原操作未生效。

### R4 读回映射与写入准入候选

以下路径均以 `/api/core/v1` 开头。复用固定基线的 GET 及其权限。分页 GET 按现有游标契约查找精确记录，首屏未命中不能证明对象缺失或权限被撤销。可变对象必须满足原对象 ID、适用作用域与 revision 不低于提交版本；文件元数据须精确匹配 ID、品牌、板块、应用和 version。

| 受保护写入候选 | 既有 GET | 读回权限及定位 |
|---|---|---|
| POST `/employees` | `/employees` | 当前有效超管，匹配 `employee_id`。 |
| PATCH `/employees/{employee_id}` | `/employees` | 当前有效超管，匹配目标 `employee_id`，列表覆盖停用的目标员工。原操作者自停用见下文。 |
| PUT `/employees/{employee_id}/superadmin` | 本人用 `/me`，其他员工用 `/employees` | 本人 GET 只需当前有效员工身份，核对本人 `employee_id` 和 revision；同版本核对提交的 `is_superadmin` 值，更新的版本可展示后续变化。读取他人仍须当前有效超管。写入沿用超管及最后一名有效超管约束。 |
| POST `/brands` | `/admin/brands` | 当前有效超管，匹配 `brand_id`。 |
| PATCH `/brands/{brand_id}` | `/admin/brands` | 当前有效超管，匹配 `brand_id`，管理列表覆盖停用品牌。 |
| POST `/applications` | `/applications`（不带 `brand_id`） | 当前有效超管，匹配 `application_id` 及板块。 |
| PATCH `/applications/{application_id}` | `/applications`（不带 `brand_id`） | 当前有效超管，匹配 `application_id` 及板块，目录覆盖停用应用。 |
| POST `/roles` | `/roles`（无品牌或板块过滤） | 当前有效超管，匹配 `role_id`。 |
| PATCH `/roles/{role_id}` | `/roles`（无品牌或板块过滤） | 当前有效超管，匹配 `role_id`。 |
| POST `/employees/{employee_id}/grants` | `/employees/{employee_id}/grants?brand_id={brand_id}` | 当前有效超管，匹配目标员工、品牌、`grant_id` 及原板块和应用。仅有 `employee.grant.manage` 不满足当前 GET。 |
| POST `/employees/{employee_id}/grants/{grant_id}/revoke` | `/employees/{employee_id}/grants?brand_id={brand_id}` | 同一超管读回规则，匹配原 Grant 及提交的撤销状态。 |
| POST `/files` | `/files/{file_id}/metadata?brand_id={brand_id}` | 原作用域同时满足写入的 `file.upload` 与元数据读回的 `file.metadata.read`，沿用品牌、板块、应用及文件归属校验。 |

每条已启用路由须在预留前核对原写权限和上述读回资格。创建类检查的是目标作用域与读取策略，生成对象后再核对实际 ID、作用域及提交版本。上传在取得可信作用域后、创建暂存意图或写入文件内容前执行资格检查。确定缺少资格时按既有脱敏 403 拒绝，依赖故障按既有 503 处理。原业务事务在变更前按受锁事实或等价的版本条件重查原写入权限，在提交前核验变更后对象的读回资格。自我撤销超管按变更前的超管写入权限与变更后仍有效的本人 `/me` 资格分别校验。并发撤权使资格不成立时回滚，并按既有可信回滚或 UNKNOWN 规则协调回执。

与 `COMMITTED` 原子保存的最小内部证据绑定原员工、映射的读回策略及版本、`result_ref` 的对象和作用域、适用 revision/version 与访问 epoch、Core 判定通过的时点，以及证明当时资格所需的最小权限引用或版本。证据供后续独立撤权判定使用，当前读取资格仍以主库事实为准。仅有写入成功、客户端自报或业务对象正文都不能充当证据。

Grant 两条路由的本版候选是在**启用回执时**同时要求现有写入授权和当前超管读回资格。是否接受该准入收紧，或另行设计受控委托读回，须由 API Owner、权限负责人和 Portal Consumer 审批。在此之前两条路由均未获准启用回执。启用后不得降级绕过回执。上传须经同一读回准入审批及专项验收。若某个请求会使原操作者变为非 ACTIVE，例如自停用，现有本人核验流程无法使用。该情形在独立处置获批前不得在受保护流程成功提交，相关兼容处理列为启用前审批项。

### R4 Portal 本人回执恢复验收

固定候选的 `OperationGuard` 只为超管建立 actor，`AdminPage` 也要求超管。回执恢复入口须位于有效员工可访问的位置，使用 Core 当前会话中的稳定 `employee_id`，与 `AdminPage`、`is_superadmin`、已选品牌和应用可见性分离。登录、换设备或重新进入时从 Core 查询本人回执。两个 GET 仍只读，显式 PUT 才确认。登出或切换员工时清除页面上的旧主体结果，Core 始终验证当前有效员工及本人归属。

Portal Consumer 验收至少覆盖以下场景。

- 最后一名有效超管的拒绝语义继续适用。有其他有效超管时，本人撤销超管后重新登录并换设备，仍能找回回执，通过 `/me` 读回本人及版本后用 `OBJECT_VERIFIED` 确认，两个设备同步确认结果。管理页继续按原超管权限拒绝访问。
- 原本有读回资格、之后失去超管、品牌或应用权限的有效员工，仍能进入本人回执。仅在 Core 得出 `ACCESS_REVOKED` 时显示结果知悉确认，受限结果字段保持隐藏。验证真实撤权、资源停用、对象不存在和依赖故障分别按 R3 处理。
- 切换员工、猜测他人回执 ID 或直接访问受限对象时，现有员工归属与对象权限仍然生效。无初始读回权限的 Grant 或上传请求不能产生已提交业务结果。

### R5 Grant 稳定作用域及旧记录兼容

`POST /employees/{employee_id}/grants` 的稳定 Scope 由操作类型 `employee.grant.create`、路径中的**目标员工 ID**和经 Core 校验的**品牌 ID**组成。幂等唯一键另绑定可信会话中的**操作员工 ID**。品牌 epoch、目标员工 `expected_revision` 及其他可变前置条件只进入请求绑定摘要。原键在原 Scope 内永久占用。重试先查稳定键并使用已登记的原绑定核验；当前 epoch 变化时，保持原回执并按其状态只读协调，或者在绑定不符时返回既有 409。禁止从新 epoch 产生另一条业务操作。当前 epoch 的无锁定位只用于准备绑定，写入前必须在锁内复核。

**旧记录兼容采用双版本查找。** 旧 Grant 键是 `SHA256(Go json.Marshal([Principal.Kind, Principal.Subject, "grants:<目标员工ID>:<十进制epoch>", Idempotency-Key]))`，小写十六进制。旧 Scope 不含品牌 ID，旧表也不保存原幂等键。Core 保留旧摘要和其查询能力，用当前传入的原键和可信历史主体映射重算候选摘要，不从 SHA-256 反推或批量转换旧键。

- 在新回执预留及任何业务副作用前查稳定键和旧键。旧查询必须覆盖该目标员工与可信旧主体所有可能用过的 epoch，跨品牌核查，不得只查当前品牌或当前 epoch。可用经证据证明的历史 epoch 全量集合或安全上界枚举，或者用完整的兼容索引提供等价覆盖。现有生产会话用 `Kind=employee` 和员工 ID 作为 `Subject`；历史来源若不同，须纳入经核实的映射。
- 旧键命中且没有可用的新回执时，拒绝执行并返回既有 `409 IDEMPOTENCY_CONFLICT`。旧键可能覆盖别的品牌，响应不披露旧记录内容或对象存在性，不补造 `COMMITTED` 回执。若旧记录覆盖不完整、历史范围无法证明、兼容查询失败或预算不足，本次不得新建回执或写业务，已启用时按依赖故障处理。其余纳入回执的写入口同样保留已存在的旧幂等保护，按各自固定基线旧 Scope 查找。
- 启用前暂停该入口的旧写入并排空在途事务。所有副本启用双查及新约束后再恢复受保护写入。兼容查询使用主库和完整旧台账，依照既定锁序保护预留，不允许旧写入与新写入混跑。回滚也必须继续拦截已登记的旧键和新键；若旧版本不具备该保护，则保持该写入口暂停。只要旧请求仍可提交，保留原摘要或等价永久拒绝证据。

### R5 永久摘要 V1

新防重放记录采用 `digest_version = 1`。将下列有序数组按 RFC 8785 JCS 编码成 UTF-8，再计算 SHA-256，以 64 字符小写十六进制存储。数组首项固定，分别区分三类用途。[RFC 8785](https://www.rfc-editor.org/rfc/rfc8785.html)

| 摘要 | V1 有序输入 |
|---|---|
| `operation_id_hash` | `["ops-core:receipt:operation-id:v1", operation_id]` |
| 稳定幂等键摘要 | `["ops-core:receipt:idempotency-key:v1", actor_employee_id, operation_type, scope_parts, idempotency_key]` |
| 请求绑定摘要 | `["ops-core:receipt:request:v1", actor_employee_id, operation_type, scope_parts, method, route_template, path_params, query_params, validated_payload, preconditions]` |

`operation_id` 使用校验后的标准带连字符小写 UUID。操作员工 ID 由 Core 认证取得，操作类型、方法（大写）及完整路由模板由服务端白名单取得。业务标识和校验通过的 `Idempotency-Key` 按解析后的原值逐字节比较，保留大小写。固定路由、Scope 和前置条件见 R6 映射表。路径参数、查询参数、业务字段及前置条件按已校验的契约值构建对象，空对象编码为 `{}`。字符串保留原 Unicode 序列。重复属性和无效 Unicode 拒绝。缺省字段省略，显式 null 保留，除非已批准的接口明确将两者定义为同一值。数组保持顺序；若接口明确为集合，按元素 JCS UTF-8 字节排序并去重。整数含 epoch、revision、文件大小以无前导零的十进制字符串编码，零为 `"0"`。时间转换为 UTC RFC 3339，保留有效小数秒、去掉小数末尾零，以 `Z` 结尾。上传绑定已验证的文件元数据、大小及内容 SHA-256 小写十六进制，不含正文或存储凭据。

旧版查询维持固定基线的 Go JSON 字节规则，不能用 JCS 替换。持久记录保存摘要版本。以后改变算法、规范化或字段映射须新建版本并保留旧版读取。已存在的绑定按记录版本复算。V1 的全局 Operation-Id 和稳定幂等键摘要继续作为共同的唯一性约束，版本升级不会重新分配标识。若未来必须替换这两个摘要的算法，须经独立契约变更，并先建立同时覆盖所有旧版本的原子唯一性保障。启用新版本前须验证跨版本查找和原子约束无缺口。不能因旧算法不可用、版本未知或新版本查无而放行，也不能用旧摘要直接生成新摘要。

### R6 写入路由与摘要映射

表内路径省略 `/api/core/v1` 前缀。计算请求绑定时使用含此前缀的完整路由模板，保留模板参数名。表内 `operation_type` 是摘要和回执使用的固定区分值，区分大小写，与既有审计动作名独立。旧 Scope 按固定 Core 基线 `807b8cef` 的拼接规则生成，仅用于旧台账查询，不能由新 `scope_parts` 推导。

| Method | Path | `operation_type` | V1 `scope_parts` | 历史旧 Scope | `preconditions` 键 |
|---|---|---|---|---|---|
| POST | `/employees` | `employee.create` | `[]` | `employees:create` | `{}` |
| PATCH | `/employees/{employee_id}` | `employee.update` | `[target_employee_id]` | `employee:update:{employee_id}` | `{expected_revision}` |
| PUT | `/employees/{employee_id}/superadmin` | `employee.superadmin.update` | `[target_employee_id]` | `employee:superadmin:{employee_id}` | `{expected_revision}` |
| POST | `/brands` | `brand.create` | `[]` | `brands:create` | `{}` |
| PATCH | `/brands/{brand_id}` | `brand.update` | `[brand_id]` | `brand:update:{brand_id}` | `{expected_revision}` |
| POST | `/applications` | `application.create` | `[]` | `applications:create` | `{}` |
| PATCH | `/applications/{application_id}` | `application.update` | `[application_id]` | `application:update:{application_id}` | `{expected_revision}` |
| POST | `/roles` | `role.create` | `[]` | `roles:create` | `{}` |
| PATCH | `/roles/{role_id}` | `role.update` | `[role_id]` | `role:update:{role_id}` | `{expected_revision}` |
| POST | `/employees/{employee_id}/grants` | `employee.grant.create` | `[target_employee_id, brand_id]` | `grants:{employee_id}:{epoch}` | `{brand_epoch, expected_revision}` |
| POST | `/employees/{employee_id}/grants/{grant_id}/revoke` | `employee.grant.revoke` | `[grant_id]` | `grant:revoke:{grant_id}` | `{expected_revision}` |
| POST | `/files` | `file.upload` | `[brand_id]` | `file.upload:{brand_id}` | `{previous_file_id}` 或 `{}` |

`target_employee_id` 取路径参数 `employee_id`，与可信操作者 `actor_employee_id` 分开。`brand_id` 取服务端确认的路径或请求作用域。`expected_revision` 取请求中的版本约束，按 V1 编为十进制字符串，从 `validated_payload` 移入 `preconditions`。创建角色沿用基线的零值语义，缺省和显式零的版本约束都投影为 `{}`。Grant 创建额外绑定原服务端 `brand_epoch`，重试使用已登记的原值，锁后另核对当前值。上传有前序文件时将校验后的 `previous_file_id` 移入 `preconditions`，缺省或空值代表首次上传并投影为 `{}`。前序记录仍须按既有作用域及版本链规则核验。

### R6 严格 JSON 预解析校验

适用的已启用回执写入在可信身份和 CSRF 检查后，须先对受大小限制的**原始 JSON 请求字节**做严格词法和结构检查，再把同一份已检查字节交给 Go 标准 `encoding/json` Decoder。不得先解码到 map 或结构体后做去重、Unicode 检查或摘要。预检保留后续摘要所需的字段存在性与显式 null 信息，随后仍执行原请求的未知字段、类型和业务校验。Multipart 上传另按 R7 执行文件名与元数据预检，文件二进制不进入 JSON 检查。

- 严格检查 UTF-8、JSON 语法及完整单值，拒绝非法 UTF-8、任何未配对的 Unicode surrogate 转义和对象内的重复属性名。检查所有嵌套对象。属性名以校验后的解转义字符序列比较，`"brand_id"` 与 `"\u0062rand_id"` 在同一对象内重复。若允许现有别名或大小写变体，两个属性也不能同时写入同一已知业务字段。
- 示例原始 JSON 为 `{"brand_id":"A","brand_id":"B"}`、`{"brand_id":"A","\u0062rand_id":"B"}` 和 `{"reason":"\uD800"}`。非法 UTF-8 示例为十六进制 `7b 22 72 65 61 73 6f 6e 22 3a 22 c3 28 22 7d`。有效的 Unicode 代理对须按实际码点保留。
- 失败返回既有 `422 VALIDATION_ERROR`，不进入摘要、回执或幂等预留，不触发业务副作用。不得把解析器覆盖的重复值或替换后的 Unicode 用于摘要。拒绝本次输入不改变已存在回执，也不能推断旧操作的执行结果。[RFC 8785 §3.1、§3.2.2.2](https://www.rfc-editor.org/rfc/rfc8785.html#section-3.1)

### R7 Multipart 文件名及元数据 UTF-8 预检

本条仅适用于启用回执后的 `POST /api/core/v1/files`。固定 Portal 候选已将所有元数据放在文件分段之前。Core 先完成身份及 CSRF 检查，在现有大小、分段数与时限内读取文件前的元数据和文件分段头。所有元数据须在唯一文件分段之前出现，文件必须是最后一个分段。

- **分段头数量。** 每个 Multipart 分段必须恰好包含一条 `Content-Disposition`，头名称按 ASCII 大小写不敏感计数。在调用 `FormName()`、`FileName()` 或解析参数前，读取全部同名头值，例如用 `part.Header.Values("Content-Disposition")`。零条或多条均返回 `422 VALIDATION_ERROR`，即使各条的值相同。不得只取首条或末条，也不得先合并再解析。发现此错误时立即停止，不读取或排空该分段内容。对前置元数据或文件分段头的拒绝必须先于文件体读取、回执和幂等预留、上传槽位、意图及暂存。文件之后的额外分段继续按本节末尾的拒绝与恢复规则处理。[Go Multipart 源码](https://go.dev/src/mime/multipart/multipart.go#L104) · [Go MIMEHeader 源码](https://go.dev/src/net/textproto/header.go#L25)
- **普通参数与扩展参数。** RFC 7578 §2 的百分号编码发生在普通 `filename` 的值内。RFC 5987 的 `filename*=charset'language'value` 使用独立参数，RFC 7578 §4.2 禁止该形式用于 Multipart 分段。本路由须按参数名的 ASCII 大小写不敏感语义检查原始 `Content-Disposition`，先识别参数，再交给可能合并、覆盖、自动解码扩展参数或取 basename 的库。出现 `filename*` 或 `filename*0`、`filename*0*` 等扩展或续段形式，或重复普通 `filename`，返回 `422 INVALID_FILE_NAME`。普通参数同在、两个值相同或扩展值为空均不构成例外。缺少普通文件名、无法可靠解析的分段头及非法字段名返回 `422 VALIDATION_ERROR`。不得回退、拼接或丢弃冲突参数。[RFC 7578 §2](https://www.rfc-editor.org/rfc/rfc7578.html#section-2) · [RFC 7578 §4.2](https://www.rfc-editor.org/rfc/rfc7578.html#section-4.2) · [RFC 5987 §3.2.1](https://www.rfc-editor.org/rfc/rfc5987.html#section-3.2.1)
- **普通 `filename` 解析。** 校验原始参数字节和按 MIME token 或 quoted-string 语法提取的值为合法 UTF-8。对普通文件名从左到右只进行一轮百分号解码，每个 `%HH` 输出一个字节，十六进制不区分大小写，其他字节原样保留。字面 `%` 使用 `%25`；裸 `%`、不完整或非十六进制转义返回 `422 INVALID_FILE_NAME`。保留 `+`，禁止表单查询串解码、再次解码、替换非法字节、字符集猜测或 Unicode 归一化。分段字段名和五个元数据值不进行百分号解码。
- **校验与绑定。** 解码后的整段字节必须是合法 UTF-8，并在任何路径处理前通过既有文件名校验。空白名、点名、路径分隔符、NUL、CR/LF 或超过既有长度限制均返回 `422 INVALID_FILE_NAME`。同一文件名以原始 UTF-8 或合法百分号编码传输，得到相同的已校验文件名；后续摘要、业务字段和回执使用同一份已校验值，不再解释其中的百分号。Portal 当前运行代码不变；启用回执上传前，消费者验收须覆盖由 FormData 发送字面百分号的文件名，发送方应在普通文件名值中以 `%25` 表示该字符。
- 对 `brand_id`、`module_id`、`application_id`、`task_id`、`previous_file_id` 校验原始值为合法 UTF-8，再执行既有字段、作用域和文件名规则。校验先于替换、裁剪、路径处理、Unicode 归一化或摘要计算。合法 Unicode 文件名保留原字符序列。文件二进制不要求 UTF-8。
- 上述预检与既有权限预检通过后，才能预留本次回执和幂等键、占用上传槽位、创建暂存目录或文件及上传意图，并开始读取、复制或计算文件分段的内容摘要。`PENDING` 仍先于暂存，最终请求绑定仍在文件流式 SHA-256 完成后核验。文件名非法沿用 `422 INVALID_FILE_NAME`，字段名、字段值或无法定位到文件名的分段头非法沿用 `422 VALIDATION_ERROR`。预检失败时不主动读取或排空文件体，不产生本次预留、暂存或业务写入。
- 文件流结束时须核对 Multipart 正常结束。若发现文件之后还有分段，拒绝该请求，禁止发布和提交，且按既有上传回执与意图恢复规则处理已产生的暂存。这类分段不能作为有效元数据，也不能覆盖已通过预检的字段。

### R6 固定摘要向量

以下为合成样例。标注为「规范字节」的代码块每组只有一行，以 UTF-8 编码，无 BOM、无尾部换行。REQ-1 的两个输入是单独的请求体示例。LEGACY-1 按旧 Go JSON 字节校验，其余按 V1 规则，VERSION-2 仅为演练。

#### OP-1

输入 `550e8400-e29b-41d4-a716-44665544A001`，经验证后按小写 UUID 计算。

规范字节

```json
["ops-core:receipt:operation-id:v1","550e8400-e29b-41d4-a716-44665544a001"]
```

SHA-256 `ac8b3613c928870601c53a328d2deccd8876593e2f126a6162bd4629f642a096`

#### KEY-1

操作员工 `actor-01`，Grant 创建 Scope `[employee-02, brand-A]`，原键 `550e8400-e29b-41d4-a716-44665544b001`。

规范字节

```json
["ops-core:receipt:idempotency-key:v1","actor-01","employee.grant.create",["employee-02","brand-A"],"550e8400-e29b-41d4-a716-44665544b001"]
```

SHA-256 `bb219b69f82189615519b2ff06ce592813f2e35145480eeb5994e96387565cf9`

#### REQ-1

完整 Grant 创建绑定。请求体输入 A 和 B 得到相同字节和摘要，覆盖属性顺序和 Unicode 转义。服务端原品牌 epoch 为 7，目标员工预期 revision 为 9007199254740993，两者以字符串编码。

输入 A

```json
{"reason":"核验 café 😀","module_id":"P1","expires_at":null,"brand_id":"brand-A","application_id":"app-A","actions":["a.read","z.read"],"expected_revision":9007199254740993}
```

输入 B

```json
{"actions":["a.read","z.read"],"application_id":"app-A","brand_id":"brand-A","expected_revision":9007199254740993,"expires_at":null,"module_id":"P1","reason":"\u6838\u9a8c caf\u00e9 \ud83d\ude00"}
```

规范字节

```json
["ops-core:receipt:request:v1","actor-01","employee.grant.create",["employee-02","brand-A"],"POST","/api/core/v1/employees/{employee_id}/grants",{"employee_id":"employee-02"},{},{"actions":["a.read","z.read"],"application_id":"app-A","brand_id":"brand-A","expires_at":null,"module_id":"P1","reason":"核验 café 😀"},{"brand_epoch":"7","expected_revision":"9007199254740993"}]
```

SHA-256 `ceb08db7b6062691476b61bcebd408473158c2e72b9136f9fe4e95a654e2e52c`

#### REQ-2

从 REQ-1 输入 A 省略 `expires_at`，保留其余输入及原前置条件。摘要与显式 `null` 不同。

规范字节

```json
["ops-core:receipt:request:v1","actor-01","employee.grant.create",["employee-02","brand-A"],"POST","/api/core/v1/employees/{employee_id}/grants",{"employee_id":"employee-02"},{},{"actions":["a.read","z.read"],"application_id":"app-A","brand_id":"brand-A","module_id":"P1","reason":"核验 café 😀"},{"brand_epoch":"7","expected_revision":"9007199254740993"}]
```

SHA-256 `0766c6829e053ce66ca4dd33da44ede8721e2be2a6f6949173b9faef930d6e91`

#### LEGACY-1

固定基线 Go `json.Marshal` 向量。旧主体 `employee` / `actor-01`，目标员工 `employee-02`，旧 epoch 7，原键同 KEY-1。

规范字节

```json
["employee","actor-01","grants:employee-02:7","550e8400-e29b-41d4-a716-44665544b001"]
```

SHA-256 `70aadb557c32539e2a6665fc198d867c1b945665356305ea94b471d58163a7b1`

#### ARRAY-1

独立规范化向量，不是路由请求。集合输入 `["中","a","é","a"]` 与 `["é","a","中"]` 得到同一 `set`。有序数组输入 `["中","a","é","a"]` 原样保留。

规范字节

```json
{"ordered":["中","a","é","a"],"set":["a","é","中"]}
```

SHA-256 `fe819dbfd791e01050965d112b586c6962a6b98e0581eeaaa5ffb0e3d40ede92`

#### ARRAY-2

沿用 ARRAY-1 的集合，普通有序数组改为 `["a","中","é","a"]`，摘要必须变化。

规范字节

```json
{"ordered":["a","中","é","a"],"set":["a","é","中"]}
```

SHA-256 `e362bd8ccabd6fdeaec65abb09028948f1bca4260d249a99686cb9c9abe3a31d`

#### VERSION-2

仅供版本迁移演练。模拟版本 2 只替换 REQ-1 的请求绑定域标记，版本 1 的已存请求仍按 REQ-1 校验。模拟切换前后 OP-1、KEY-1 相同，原请求不能产生新预留。未注册该版本的环境必须拒绝，演练不启用版本 2。

规范字节

```json
["ops-core:receipt:request:v2","actor-01","employee.grant.create",["employee-02","brand-A"],"POST","/api/core/v1/employees/{employee_id}/grants",{"employee_id":"employee-02"},{},{"actions":["a.read","z.read"],"application_id":"app-A","brand_id":"brand-A","expires_at":null,"module_id":"P1","reason":"核验 café 😀"},{"brand_epoch":"7","expected_revision":"9007199254740993"}]
```

SHA-256 `ac342a4824342242b3806b5a85f54f9b2b3ee8a923f2861575fe00f6e65ff9cb`

### 验收及交付门禁

- 对白名单逐路由验证缺头、非法头及非 Portal 客户端均不能绕过门禁。覆盖跨路由 409 恢复、所有副本切换、各事务锁序及归档前后重放。

- 覆盖关闭浏览器、清空本地存储、重登及换设备。确认前后两设备看到同一员工的相同核验状态和时间。校验跨员工、跨品牌、撤权、CSRF 失败与切换身份。
- 验证隐藏 404 的真实撤权、对象缺失、范围或版本不匹配、品牌/应用停用和依赖故障分别按 R3 内部证据判定。覆盖确认与撤权/恢复权限并发，以及原键在归档切换前后的并发回放和异参冲突。
- 覆盖重复 PUT、双设备并发确认、丢失 PUT 响应、确认旧 `NOT_APPLIED` 与新操作竞争。验证 GET 无写入，确认不改业务结果或业务数据，PENDING 和 UNKNOWN 始终保持门禁。
- 覆盖登记前断线、登记回执丢失、事务前后进程中断、提交未知、旧执行代次争用、同键异参和不同 ID 的每员工并发。验证未确认终态跨 TTL 仍可找回。
- Grant 创建、撤销和文件上传须在获准的 MySQL、PostgreSQL 各自覆盖并发重放、协调与相同业务行竞争。验证无锁定位后 epoch、归属、版本或权限变化时不错误绑定原键或提交业务结果，并验证业务、审计、幂等及回执的原子性。
- 启用 Grant 回执前，在 MySQL、PostgreSQL 分别验证映射 GET 的员工和品牌查询无显式行锁，403/404/503、品牌与员工过滤和分页行为一致，并覆盖 GET 与 Grant 写入、撤销并发及依赖故障。
- 在两种数据库分别覆盖归档和清理期间的并发重放、摘要删除后的同键同参和异参、原键换 Operation-Id、原 Operation-Id 换键、跨员工及跨 epoch 复用，确认两个唯一性约束仍生效。
- 在获准的 MySQL、PostgreSQL 分别验证 Grant 稳定键跨 epoch 不再预留，覆盖旧记录跨品牌、非当前 epoch、旧主体、旧写入在途及切换回滚。验证旧键命中、覆盖无法证明和查询故障均无业务副作用。用固定字节及哈希样例覆盖旧 Go JSON、V1 三类摘要、Unicode、长整数、缺省与 null、字段次序及版本兼容。
- 逐路由核对 R6 摘要映射和固定旧 Scope。逐字节复算 8 组固定向量，并验证原始 JSON 重复属性、非法 UTF-8 与孤立代理项在 Decoder 前返回 422，且无回执、幂等预留或业务副作用。
- R7 文件名用例使用真实 Multipart 分段头字节。普通 `filename="报告.txt"` 与 `filename="%E6%8A%A5%e5%91%8a.txt"` 得到相同文件名；`100%25+done.txt` 得到 `100%+done.txt`，`literal%252F.txt` 得到字面 `literal%2F.txt`。验证回执摘要输入的文件名一致，合法文件仍可包含任意二进制。
- 对普通文件名分别覆盖原始非法 UTF-8、`%C3%28`、`%`、`%A`、`%GG`、`%00`、`%0D`、`%0A`、`%2F`、`%5C`、`%2E%2E`，均返回 `422 INVALID_FILE_NAME`。覆盖重复 `filename`（含大小写变体及相同值）、仅 `filename*`、普通与扩展参数共存、空扩展值及续段形式，均在合并参数前同码拒绝。无文件名或无法可靠解析分段头返回 `422 VALIDATION_ERROR`。覆盖分段字段名及五个元数据字段的非法 UTF-8，并验证字段名及值未发生百分号解码。
- `Content-Disposition` 数量用例用原始分段头构造，分别覆盖零条、两条且文件名不同、两条文件名相同但参数顺序不同。重复头至少一组混用头名称大小写。对文件分段及文件之前的元数据分段验证均返回 `422 VALIDATION_ERROR`，用读取文件体即报错的测试流和副作用断言证明没有读文件体、创建回执、预留幂等键、占用槽位或创建意图、暂存文件。
- Portal Consumer 启用前须用实际浏览器生成 Multipart 并核对浏览器实际发送的分段头字节及 Core 读回。覆盖字面 `%` 在请求的普通 `filename` 值中为 `%25`、中文与 Emoji 正常保留，以及原始文件名含字面 `%2F` 时发送 `%252F`、Core 只解码一次后仍读回 `%2F`。仅检查 FormData 字段顺序不能作为验收证据。
- 对前置拒绝用文件体读取即报错的测试流证明不主动读取或排空文件体，断言无新增回执、幂等预留、上传槽位、意图、暂存、发布或业务写入。保留文件在前、文件之后追加元数据时的拒绝与恢复验收。
- 文件单独验收中断、提交不明、关联意图和证据保留。实现后分别以获准的 MySQL、PostgreSQL 验证锁、隔离、迁移及恢复。
- 以上 R1–R7 是保留的设计及验收条款；专项审批和后续限定实施授权以本节开头的中央固定登记为准。Core 原有 A/B/C 功能不扩展，契约与代码合并不自动授予发布、生产部署或 LIVE 权限。

## 管理中台审计汇总

依据 [中央 PR #18 已冻结 V1.0](https://github.com/srinnnn/ops-platform-docs/blob/4e3ff4a6055aeeced27e88e043082ee0ba30c2ee/docs/contracts/OPS_CORE_AUDIT_DASHBOARD_READ_CONTRACT_V1.md) 的一次性授权实施 Core。Portal 消费与目标环境分别验收。

- GET /api/core/v1/statistics/audit-summary 支持 date、brand_id、actor_id、application_id。按北京时间自然日返回 date、timezone、window_start、window_end、as_of、coverage、totals 及 24 个 hourly 桶。快照建立后采样一次数据库 UTC 时间。总量和分桶共享同一快照，失败只计 failed。无可核实历史来源时员工数返回 null，未来小时计数返回 null。
- V2 Portal 可为现有汇总请求添加 X-Ops-Audit-Metrics: management。相同快照、日期和筛选范围的 totals 增加 management_event_count（已记录的 MANAGEMENT 事件）和 permission_change_event_count（已成功记录的超级管理员权限、角色、品牌应用开放、成员关系和个人授权变更）。空结果返回 0。未携带此头的客户端保持原响应，分小时只保留既有三项统计。计数代表已记录事件，覆盖说明沿用原接口。
- GET /api/core/v1/audit-events 通过 sort=occurred_at_desc 启用新版，要求 occurred_from 和 occurred_to，区间左闭右开且最长 31 天。可按 status 筛选。按 occurred_at DESC、id 字节降序分页，limit 默认 50、范围 1–100，返回 items 和 next_cursor。新 Cursor 绑定主体、规范化筛选、排序及页大小，10 分钟到期。旧模式及 /statistics/usage 沿用原语义。
- 仅当前有效超级管理员可读。无品牌参数时包含跨品牌及无品牌审计。指定品牌时精确筛选。响应 no-store，依赖异常 503，参数及 Cursor 错误 422。新版未启用时已授权的新版查询返回 503。

## BEE 就绪探针

`GET /customize_health` 与 `GET /health/ready` 共用处理逻辑，供 BEE 容器探针匿名读取。HA 校验通过且数据库查询成功时返回 HTTP 200 和 `status=ready`；数据库查询失败时返回 HTTP 503 和 `DEPENDENCY_UNAVAILABLE`。两个入口都经过相同的 HA 校验和请求日志处理。

<a id="maintenance"></a>
## 独立维护服务

本节仅适用于 `cmd/maintenance`。正常 Core 的探针语义和 OpenAPI 保持不变。维护程序在 8000 端口处理 HTTP，不接受命令行参数，不读取业务配置。入口须透传状态码、响应头和响应体，禁止把失败请求转交另一副本重试。

| 请求 | HTTP 状态 | 语义 |
| --- | --- | --- |
| GET 或 HEAD /customize_health | 200 | 维护进程能响应，业务仍不可用 |
| GET 或 HEAD /api/core/v1/maintenance-status | 200 | 只读维护状态 |
| 其他业务路径或写入方法 | 503 | 未受理，不写入、不跳转、不修改会话 |

路径精确匹配，不带查询参数。固定响应头为 `X-Ops-Maintenance: 1`、`Cache-Control: no-store` 和 JSON 内容类型。除 HEAD 无正文外，响应为 `{"status":"maintenance","business_available":false}`。该服务不处理身份、业务数据或用户输入，不提供执行命令的入口。

在 backend 目录用修补后的 Go 1.26 工具链（至少 1.26.12）执行以下检查。构建脚本只生成独立 Linux 程序，不启动容器、不上传镜像。扫描对象是该程序，不代表整个平台或运行环境的安全结论。

```sh
go test -mod=readonly -count=1 ./cmd/maintenance
go vet -mod=readonly ./cmd/maintenance
python3 scripts/verify_maintenance.py
govulncheck -mode binary dist/maintenance/ops-maintenance
```

交付时单独使用 `Dockerfile.maintenance`。使用非特权用户、只读根文件系统，移除全部附加能力，禁止提权和业务目录、凭据或服务账号令牌挂载。限制出站流量，只允许入口与探针访问。直接向主进程发送 SIGTERM，给足 6 秒排空时间并预留退出余量。不得继承 Core 的 Shell 启停钩子或启动参数。未确认独立部署配置、路由、恢复方式和回退版本前，不得切换业务流量。

## P1 品牌字段字典

`GET /api/core/v1/brands/{brand_id}/field-dictionary?application_id={application_id}` 返回当前品牌的字段映射元数据。可追加 URL 编码的 `report` 精确匹配一个报表或功能。由 P1 在员工会话上下文调用，Core 校验启用的品牌、P1 应用和 `dictionary.read` 操作权限。该操作允许读取此品牌全部 P1 映射，报表筛选仅缩小结果范围。

成功返回 `brand_id`、`schema_version`、`catalog_sha256` 和 `mappings` 数组。对象格式示例见 [字典配置](DEVELOPMENT.md#p1-字段字典配置)。`mapping_id` 是来源映射 ID，`field_id` 是目标字段 ID。消费者需同时保留报表上下文和审核状态。对于 `scoped` 字段，应在其品牌及报表内解释。对于 `shared_candidate` 字段，应逐条确认语义后再跨来源使用。`draft` 可供核对，`confirmed` 表示该条映射已获业务确认。原始类型单位中的“待确认”及空口径均应原样处理。取数任务可记录响应的摘要以追溯使用的快照。

目录可逐条登记可选字段 `physical_table`（数仓物理表）、`physical_column`（物理列）、`null_meaning`（空值业务含义）、`brand_difference`（该品牌的口径差异）。未登记的键省略。报表列、逻辑数据集、来源位置均不自动转换为物理表或列。已有文件和已发布版本可继续读取，版本摘要仍按原文计算。

已获授权但缺少品牌字典配置返回 404 `FIELD_DICTIONARY_NOT_CONFIGURED`。已配置品牌的报表无匹配，返回 200 和空数组。非法查询参数返回 422 `VALIDATION_ERROR`。鉴权错误沿用现有 Core 规则。此端点是增量接口，首个消费者为 P1，现有调用方无需修改。

### PostgreSQL 版本与 P1 任务读取

启用字典版本库后，同一 GET 返回 `catalog_version`。可传 `catalog_version={已发布版本}` 回读历史，未发布或不存在返回 404。员工会话保留原查询行为。P1 服务端凭证必须绑定当前品牌、P1 应用、有效任务、指定 `report` 和 `dictionary.read`，指定报表为必填，仅返回 `confirmed`。P1 应在任务结果记录 `catalog_version` 和 `catalog_sha256`。

## 共享容器签发与 P4 文件归档

- `POST /api/core/v1/service-credentials` 消费经批准的首次认证渠道提供的工作负载凭据。请求体为 `module_id`、`brand_id`、`application_id`、`task_id`，P1 另需 `report`。Core 根据可信任务绑定解析员工和授权版本。成功返回五分钟的 `access_token`、`token_type`、`expires_at`。每次消费重新核对任务绑定、员工、品牌及应用授权。现有启动流程尚待装配真实工作负载适配器。
- `PUT /api/core/v1/service-file-uploads/{operation_id}` 接收 P4 任务 Bearer。正文是 `application/octet-stream` 原字节，头部为 `Content-Disposition: attachment; filename=...`、`X-File-Role`（`original`、`result` 或下述 BAPE 专用的 `evidence`）、`X-File-Size`（十进制字节数）和 `X-File-SHA256`（64 位小写十六进制）。品牌、应用和任务来自凭据。回执包含 `scope`、`file_id`、`file_role`、`original_name`、`size`、`sha256`。
- BAPE 的派生证据使用 `evidence` 角色、`bape-evidence-<64位小写十六进制>` 操作号和 `evidence-000001.json.part` 格式的文件名，分片从 1 编号，每片 1 字节至 1 MiB。写入和服务端回读分片回执均需要任务本人当前具备 file.upload 与 execute，提交前再次核对任务票据有效期。各片持久写入同一 Core 任务工作区，使用独立的检索键和幂等回执。通用文件目录、原文件接口及核价结果下载均不返回这些分片；旧版 Core 拒绝此角色。
- `GET /api/core/v1/bape-evidence/{task_id}/{file_id}/content?brand_id=<BAPE>` 使用员工会话与 `X-BAPE-Evidence-Operation` 头，每次检查任务本人和当前 BAPE 价格核验查看权，并校验归属、大小与 SHA-256。成功返回 `application/octet-stream`、`Content-Length` 和 `X-File-SHA256`。
- Rituals 已确认的原 PDF 使用同一任务私有分块存储。仅 Rituals 既有品牌和核价应用可以写入，要求 `evidence` 角色、`rituals-pdf-<64位小写十六进制>` 操作号与 `source-<文档SHA256>-000.pdf.part` 格式的文件名，序号从 0 起。每片最多 1 MiB。普通文件目录不登记这些原件。
- `GET /api/core/v1/rituals-pdf/{task_id}/{file_id}/content?brand_id=<Rituals>` 要求员工本人登录、当前核价查看权和 `X-Rituals-PDF-Operation` 操作头。Core 核实分块与任务、员工、品牌、应用、归档回执和摘要的对应关系，再返回字节。工作台经 Functions 提取已确认页。先部署 Core 再启用 Rituals 原件归档，旧 Core 会拒绝新的分块请求；原件及其收据在版本回退后保留。

- `GET /api/core/v1/service-file-uploads/{operation_id}` 回读当前任务的已提交回执。每个文件使用一个稳定操作 ID。首次 PUT 返回 201，已提交后匹配的重试返回 200，内容或归属变化返回 409。GET 返回 404 表示当前未观察到可读回执，原请求可能仍在处理。超时或未知时，先查再用同一 ID 重试。两份回执均确认后由 P4 标记已归档。
- `GET /api/core/v1/service-file-uploads/{operation_id}/content` 供碧柔 P4（`p4-biore-review`）使用同任务短期 Bearer 读取已提交的 `original`。Core 检查当前任务绑定、归属、员工的 `file.upload` 和 `execute` 权限，并核对回执、文件记录、大小与 SHA-256。成功返回 200、`application/octet-stream`、`Content-Length` 与 `X-File-SHA256`，在共享存储开启该文件并返回内容。读取事件由 Core 审计。P4 收到内容后再次核对 SHA-256，再用于预览或已授权设备领料。
- Rapido P4 的同一路径只读取该任务已冻结的标准。须明确登记该品牌和应用的采集工作区。Core 核对任务所有者、唯一已确认的输入、上传回执及文件摘要。其他任务、结果文件及设备执行不在此范围。
- Rapido 任务服务新归档的原件与结果仅供任务本人读取。员工端通用文件接口同样核对任务归属、当前查看权和对应的文件操作权限。撤销查看或下载权限后，已签发的下载票据随即失效。普通员工上传的同名文件仍按原品牌权限处理。回退应使用保留本人鉴权且关闭 Rapido 新工件写入的兼容版本。
- 原表内容读取返回 401 表示 Bearer 不合法或已过期，403 表示当前绑定或权限不满足，404 表示该操作 ID 没有本任务可见的已提交原表。查结果包操作 ID、其他任务操作 ID 或直接传入通用文件 ID 均不会返回内容。存储不可用或文件校验失败返回 503。已有上传、回执、员工下载契约继续适用。
- 员工通过现有 `access-authorizations` 和 `content` 接口下载。测试需分别核对两个文件的 SHA-256。Portal 员工会话与共享容器凭据各自适用对应入口。

## P1 / P4 任务汇总

`GET /api/core/v1/statistics/task-summary` 由 Portal 使用员工会话请求，仅当前有效的 Core 超管可读，无查询参数。Core 使用配置中的试点品牌和应用，请求 P1、P4 各自的 `task-metrics/summary`。响应包含北京时间日期和统计窗口、`sources` 和 `totals`，来源各自携带 `as_of`、`status`、`coverage` 和三项指标。单个来源不可用时保留另一个来源，无法确认的合计为 `null`。超出新鲜度窗口的来源标记 `STALE`，数字为 `null`。两个来源均无可核验快照时返回 503。三项指标为 `created_task_count`、`queued_task_count`、`running_application_count`，试点范围的明确空数据为 0。

## BIORE_WEB_REVIEW_V1 员工任务绑定（增量候选）

- P4 完成经员工会话鉴权的任务创建后，以工作负载 Bearer 调用 `POST /api/core/v1/service-task-intents`。正文包含 `module_id,brand_id,application_id,task_id,employee_id`，P1 另传 `report`。员工 ID 来自 P4 的可信创建记录。调用方在返回 200 后再交给 Portal 确认。重试使用相同 ID。归属/范围冲突 409。这个增量服务端接口待三端正式契约评审。
- Portal 以当前 UAC 会话、同源 Origin 和 CSRF 调用 `PUT /api/core/v1/service-task-bindings/{task_id}`。正文为 `module_id,brand_id,application_id`（P1 另传 report）。只确认已登记且与会话员工及范围匹配的任务。未登记 404，冲突或已撤销 409。200 返回 binding_id、state、revision、expires_at。有效期七日；有效期内重复调用保留原版本与期限，过期后同一员工重新授权产生新版本。
- `POST /api/core/v1/service-task-bindings/{binding_id}/revocations` 接受 expected_revision、reason，仅本人或超管能撤销；版本过期 409。下一次消费时复核版本及员工权限。撤销为终态。
- P4 后端经现有 service-credentials 换取五分钟任务 Bearer。服务身份从受控配置取得，碧柔文件操作核验 file.upload。派发前可用同 scope 领证核对绑定，文件凭据仅限归档操作。已关联的 Core 执行记录还需通过发起员工、任务、品牌、应用与来源核对。配置 verifier_ref 后启用本节增量入口。

### 员工设备与执行回执

| 请求 | 凭据及数据 | 成功响应 |
| --- | --- | --- |
| GET `/api/core/v1/automation/my-review-resources?brand_id=…&application_id=p4-biore-review` | 员工 Cookie，复核当前试点 execute。查询本人仍在心跳窗口内的 READY / BUSY 资源，要求 EMPLOYEE_AGENT、版本至少 1.0.0、已登记 review 和当前品牌能力。 | 200，resources 数组包含 resource_id、resource_generation、runtime_version、state、last_heartbeat。没有合适资源时数组为空。 |
| POST `/api/core/v1/automation/my-review-executions` | 同一员工 Cookie、Origin、CSRF，原 1.1-draft.1 EXECUTION_REQUEST，来源 ops-p4-review，目标 EMPLOYEE_AGENT，应用 p4-biore-review，task_type=review，payload_ref 与 idempotency_key 均为 task_id。P4 持久保存首次 envelope。 | 202，含 execution_id 和 task_id 的原有派发回执。当前 execute 与有效员工绑定共同授权。 |
| GET `/api/core/v1/automation/my-review-executions/{task_id}?brand_id=…&application_id=p4-biore-review` | 同一员工 Cookie。派发超时先按原 task_id 查回执。 | 200，execution_id、task_id、source_application、dispatch_state、revision。有效绑定尚无执行记录返回 404。 |
| POST `/api/core/v1/automation/executions/{execution_id}/lease-checks` | 已获信的资源身份。正文包含 task_id、brand_id、application_id、resource_id、resource_generation、lease_id、fencing_token。P4 服务在每次授权读取、上报前转交设备凭据及本次租约。 | 200，回显核实的以上字段及 employee_id、execution_id、execution_revision、execution_target、lease_expires_at。已失效或失配的租约拒绝。 |

批准配对时，碧柔资源取得 `review` 与 `biore.<brand_hash>` 两项能力，brand_hash 为对 UTF-8 编码的 brand_id 计算的 SHA-256 小写十六进制。此专用设备只领取本人、相应品牌的碧柔执行。现有通用注册、heartbeat、claim、renewal、events 继续使用 1.1-draft.1 运行协议。客户端应在实际配对插件兼容且在线时发送心跳。Core 按登记的员工、设备代次、心跳、执行、活动绑定、当前权限和账户锁验证。插件在线状态由本机程序核实。

配置缺少已批准的生产资源身份和注册 provider 时，资源注册与租约校验无法完成员工 SIT 链路。当前 CLI 默认的 SessionIdentity 只接受员工会话。注入测试用合成 provider 得到的结果只代表隔离验证。

## 碧柔品牌工具集

Portal 通过同源 Core 请求获取安装包。两个 GET 接口都要求当前员工会话、有效品牌及应用访问资格和 `P4 / p4-biore-review / view` 动作，品牌参数限定为已登记的碧柔试点品牌。

| 请求 | 结果 |
| --- | --- |
| `GET /api/core/v1/brand-toolkits/{brand_id}` | `200` 返回 `brand_id` 和 `items`。数组固定包含 `biore-worker` 与 `biore-chrome` 两项，每项有 `id`、`name`、`available`、`version`、`size`、`sha256` 和 `path`。尚未发布时 `available=false`，版本、大小、哈希和路径为 `null`。 |
| `GET /api/core/v1/brand-toolkits/{brand_id}/{component}/content` | `200` 返回 `application/zip` 附件，含 `Content-Length`、`X-File-SHA256` 及 `Cache-Control: private, no-store`。未发布组件返回 `404 COMPONENT_NOT_PUBLISHED`。下载前核对文件大小和 SHA-256，并记录 `file.download` 审计。 |

缺少会话返回 401，权限不足返回 403。对员工隐藏的品牌也可返回 404。安装目录异常、清单无效或 ZIP 校验失败返回 503。下载路径使用同源 Core 前缀，Portal 的组件 ID 和目录字段沿用 P4 工具集。现有 Core 文件下载接口继续处理业务归档。

## 任务工作区持久化

基础路径为 `/api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/tasks`。首个开放范围 `P4/p4-biore-review/f394db42f21dc0b14546113c6bad3224` 继续使用已有工作区专用 Bearer。其他试点从 `shared_workload.workspace_scopes` 取得独立的范围授权，每份 Bearer 只允许访问登记的板块、应用、品牌组合。ANF 与 HCO 即使共用应用标识，也各使用本品牌的 Bearer。共享文件归档凭据无法调用此接口。Core 用当前员工状态、品牌、板块、应用及动作复核访问。

| 请求 | 授权与结果 |
| --- | --- |
| `POST` 基础路径 | `execute`。提交 `task_id, employee_id, idempotency_key, request_sha256, payload, summary`，新建返回 201。同一范围员工和键、同请求指纹返回 200 与已保存记录，即使重试提出另一个任务 ID。同键不同指纹、任务 ID 被其他请求占用返回 409。 |
| `GET` 基础路径 | `view`。查询必填 `employee_id`，选填 `idempotency_key`、数字 `cursor`。返回 `{items,next_cursor}`，每页最多 50 个任务摘要，按新到旧排列，末页 `next_cursor=null`。首屏省略游标或传 `0`，其余使用返回的游标字符串。列表项省略 `payload`。 |
| `GET` 基础路径 + `/{task_id}` | 按持久化所有者核验 `view`。返回完整快照。 |
| `PUT` 基础路径 + `/{task_id}` | 按持久化所有者核验 `execute`。提交 `expected_revision,payload,summary`，匹配时原子更新并返回新修订。过期返回 `409 TASK_WORKSPACE_REVISION_CONFLICT`，调用方应重读并按业务规则判断。 |

单项响应为 `{task_id,employee_id,idempotency_key,request_sha256,revision,payload,summary}`，新建修订为 1。`payload` 和 `summary` 均为 JSON 对象，分别限 12 MiB 与 128 KiB。调用方负责业务 Schema，Core 不解析字段业务语义。原表、结果包等二进制通过文件服务存储，工作区仅保存相应引用。功能层从当前员工会话或已验证设备租约推导用户身份和授权上下文。

工作区可先于任务意图创建。已有绑定必须与任务和归属一致，撤销后拒绝写入。P1 登记报告绑定时，绑定的 `report` 须与范围配置一致。读取仍受当前 `view` 权限保护。未认证返回 401，范围或权限不符返回 403，未知任务返回 404，超限返回 413，请求无效返回 422。未配置专用工作区校验时接口返回 503。配置专用校验且缺少 0011 时，Core 拒绝启动。

### 碧柔 P1 工作区文件

在上述基础路径之后追加 `/{task_id}/files/{operation_id}`。日报工作负载使用相同的精确 P1 工作区 Bearer。Core 从工作区取得任务所有者，并核对当前 `file.upload` 与 `execute`，以及相关任务绑定。

| 请求 | 结果 |
| --- | --- |
| `PUT` 文件路径 | 以 `application/octet-stream` 提交文件，头部沿用服务归档接口的 `Content-Disposition`、`X-File-Role`、`X-File-Size`、`X-File-SHA256`。角色可为 `original` 或 `result`。首次返回 201，同一任务的同操作号、同内容重放返回 200，冲突返回 409。 |
| `GET` 文件路径 | 读回本任务的已提交回执，包含 `scope`、`file_role`、`original_name`、`size`、`sha256` 和 `file_id`。没有回执返回 404。 |
| `GET` 文件路径 + `/content` | 只读回已提交的 `original` 文件。Core 在返回文件前核对尺寸和 SHA-256，并附上相应头部。没有原表回执返回 404。 |

日报网关检查当前员工是否为任务所有者，再通过 Core 的文件元数据、下载授权及内容接口交付日报产物。Core 员工文件接口继续按品牌、应用和动作授权。

## 上海 SIT 新增 P4 员工执行范围

`shared_workload.review_pilots` 可选配置 `{brand_id, application_id}` 对，仅接受 `p4-anf-hco-review` 或 `p4-bape-price-verification`。ANF、HCO 各以独立品牌配置。按既有接口登记可信任务意图、由员工会话确认绑定，再发起 `my-review-executions`。请求体沿用 `1.1-draft.1`，来源为 `ops-p4-review`，目标为 `EMPLOYEE_AGENT`，载荷引用和幂等键均为任务编号。既有复查使用 `review`，ANF/HCO 的只读活动列表使用下文定义的 `anf_activity_list`。

受信员工资源同时登记 `review` 与 `p4-review.` 加 UTF-8 `brand_id + NUL + application_id` 的 SHA256 小写十六进制。资源查询、领取及 lease-checks 均核对精确范围、员工和任务绑定。新范围缺少配置时拒绝。碧柔原有 `biore.` 品牌能力、任务接口及授权形式继续可用。服务凭据可读取本任务的已归档原表，校验范围、原表角色、文件大小和摘要。

Core 高可用配置将该列表纳入契约摘要。部署方按实际注册值在两个副本配置相同列表，通过受信登记渠道授予员工资源能力，并验证旧碧柔任务和撤权行为。测试凭据只用于隔离环境。

## BAPE 品牌工具下载

员工通过 `GET /api/core/v1/application-toolkits/{brand_id}/p4-bape-price-verification` 读取品牌及应用限定的员工采集包目录。Core 从当前镜像内只读目录 `/opt/ops-core-release/bape-collector` 提供 `bape-catalog-collector`，沿用员工查看权限与下载审计。响应包含 `brand_id`、`application_id` 和 `items`。上海过渡期间沿用原 NAS 目录与旧组件下载地址，新组件不可下载。按镜像内固定 SHA-256 启用原件采集包后，旧组件下载地址返回 404。

### ANF 和 HCO 品牌工具下载

同一接口支持 ANF 和 HCO 品牌及 `p4-anf-hco-review`。上海 SIT 的两个品牌以各自的品牌与应用授权下载同一员工安装包。列表仅显示 `p4-pilot-worker`，下载使用包含摘要的版本地址；员工无法从该入口领取旧的活动复查本机工具。下载授权和任务执行授权各自校验。

Portal 使用与碧柔品牌工具集相同的组件字段。清单中已有记录且对应 ZIP 为普通文件、大小匹配时，`available` 为 `true`。未就绪时返回 `available=false`，版本、大小、哈希和路径为 `null`。`path` 为同一清单路由加 `/{component}/content`，目录和下载都校验员工会话及相应品牌、P4 应用当前的 `view` 权限。下载前核对文件大小与 SHA-256 并记入审计。找不到组件或 ZIP 时返回 `404 COMPONENT_NOT_PUBLISHED`，清单的品牌、应用或组件不匹配时返回 `503 TOOLKIT_CATALOG_INVALID`，文件大小或 SHA-256 不匹配时返回 `503 FILE_INTEGRITY_ERROR`。

## P4 按任务授权本机执行（候选）

启用 `portable_review_sessions` 且完成工作负载范围和 `0012_p4_review_sessions` 迁移后，ANF/HCO 活动复核和 BAPE 价格核验可使用员工 Portal 会话批准单次接单。设备名称、先前的设备登记和工号均不在请求体内。员工身份取自 Core 会话，Core 对品牌、应用、任务的归属及当前 `execute` 权限实时校验。碧柔 P4 和其他执行端的协议照常适用。

| 接口 | 请求及响应 |
| --- | --- |
| POST `/api/core/v1/automation/my-review-session-grants` | Portal 会话，Origin 与 CSRF。JSON 包含 `brand_id`、`application_id`、`task_id`、`code_challenge`。200 返回 `expires_at`（最多 3 分钟）。任务已领取或结束返回 409 `REVIEW_TASK_NOT_QUEUED`。 |
| POST `/api/core/v1/automation/review-session-grants/redeem` | 本机程序提交 JSON `code_verifier`。200 返回 `device_bearer`、`resource_id`、`resource_generation`、`expires_at`、`brand_id`、`application_id`、`task_id`。尚未批准返回 404。批准窗口过期返回 410。相同证明在批准窗口内重试返回同一个资源与凭据。 |
| GET `/api/core/v1/automation/my-review-resources?brand_id=…&application_id=…` | 员工会话与当前 `execute` 权限。响应保留 `resources`，并给出布尔值 `portable_review_available`。Portal 仅在当前品牌应用明确返回 `true` 时显示短期授权入口。 |

领取时可提交字符串 `collection_source_protocol` 声明客户端能力。来源由服务端决定，普通复查兼容旧请求。合成来源首次和重复领取均要求 `af-hco-synthetic-v1`，否则返回 409 `REVIEW_SOURCE_PROTOCOL_REQUIRED`。批准时锁定来源，实际签发时保存独立回执。合成来源响应含 `collection_source`，员工与管理端历史记录仅凭核实过的签发回执显示 `collection_source_mode`。

ANF 和 HCO 的 Functions 可在已登记的 `p4-anf-hco-review` 范围派发只读活动列表。先以本品牌工作区身份保存任务摘要，包含 `task_type=anf_activity_list`、品牌、应用、任务和店铺，再沿用员工绑定和 `my-review-executions`。员工必须有当前品牌的执行权限。核心服务按摘要核对任务类型，并核对 `target_account_ref` 是原品牌和店铺的既有摘要。普通复查兼容历史工作区记录。两个任务类型不能互换。

活动列表沿用 `1.1-draft.1`，派发方为 `ops-p4-review`，目标为 `EMPLOYEE_AGENT`，载荷版本为 `1.0.0`。`payload_ref` 和 `idempotency_key` 均等于任务编号。`task_type=anf_activity_list`、`required_runtime_capabilities=["anf_activity_list"]` 和 `required_agent_version=1.1.0` 必须同时满足。领取回执含原任务类型和账户范围，心跳、租约、归档和带签名的关闭回执沿用已有接口。

新版 ANF/HCO 员工程序兑换时同时提交 `runtime_version`（至少 `1.1.0`）和 `capabilities=["review","anf_activity_list"]`。版本和能力固定到本次任务资源。老程序只提交 `code_verifier` 时可照常处理普通复查；对活动列表返回 409 `REVIEW_AGENT_CAPABILITY_REQUIRED`。设备列表可用 `task_type=anf_activity_list` 筛选本品牌已登记的可用设备。已批准的常驻设备继续按其登记版本和能力领取，便携设备继续依赖对应品牌已生效的便携授权。上海后继镜像须完成版本登记才接受新活动任务。回退到旧镜像前，仍可领取的活动列表必须先完成或取消，已领取的活动列表必须取得关闭回执。如仍有此类任务，回退返回 ANF_ACTIVITY_DRAIN_REQUIRED 并保留当前版本。普通复查及已完成关闭或未领取即取消、过期的活动列表允许回退。旧 Core 只接受原有兑换字段。

证明使用 32 个随机字节的无填充 Base64URL 表示。挑战为证明字符串的 SHA-256，再以同样格式编码。Portal 只处理公开的挑战。Core 仅保存登录会话及执行凭据的摘要。本机程序在进程内持有凭据，最长两小时，且受原登录会话和任务有效期限制。注销、取消绑定或收回执行权限都会阻止后续调用。凭据仅适用于本任务的资源读回、心跳、领取、续租、结果事件、租约确认及收尾。两个电脑可分别批准，只有一台可在同一任务上获得租约。

受影响消费者为 Portal 的 P4 连接页面和 P4 Windows 执行端。功能默认关闭。启用后，ANF/HCO 和 BAPE 的排队任务须使用临时授权领取。已发出的其他设备租约由已有执行协议核对。HTTP 请求体、Envelope 及发布范围均由各自版本单独验证。

按任务授权的资源提交执行事件时，回执额外提供 Core 当前 `dispatch_state` 与 `lease_current`。使用相同事件重试时保留原回执 ID，并读回当前执行代次、状态及租约有效性。业务结果确认由 P4 负责。若已超时、撤销或隔离，历史回执不可作为继续执行的授权。只有登记在 `portable_review_closure_scopes` 且具备可信工作负载的品牌应用可启用本链路。已知范围缺可信配置会返回 503 `REVIEW_CLOSURE_TRUST_UNAVAILABLE`。兑换还会按本次批准重新查询原范围。

### P4 试点收尾证明

`POST /api/core/v1/service-review-closures/{task_id}` 由 P4 服务使用现有任务级短期凭据调用。请求包含 `brand_id`、`application_id`、`execution_id`、`resource_id`、`resource_generation`、`lease_id`、`fencing_token`、`result_id`、`result_sha256`、`output_file_id`、`output_sha256`、`proof_sha256`。三个摘要均为 SHA-256 小写十六进制。P4 在验证工具终态和本次已归档结果后提交完整证明的摘要。

上海 SIT 的 HCO 便携会话仅接受 HCO0S01 店铺、本人任务及 `p4-anf-hco-review` 应用。须先确认 Functions 和采集器均已登记该店铺的工具签名。桥接模式停止签发新会话；已签发会话按原租约提交结果。回退期间仍有可用会话或账户锁时返回 `HCO_REVIEW_DRAIN_REQUIRED`。

HCO 启用要求发布 1039500 的五作用域合同已经登记 0012 便携会话表。旧发布的就绪标记无法区分两条登记路径。签发后的模式为 `hco-closure-active`，对应的桥接及恢复模式使用原有 BEE 版本、数据库和截止时间标记。原发布 698cace 的回退模式为 `hco-closure-restore`。碧柔 0013、安踏素材表已安装，或有按任务本人限制访问的 Rapido 归档时须使用 `hco-closure-restore-compatible`，并保留能读取这两项业务的完整五作用域镜像。候选中固定的兼容源码版本为 `06817ccabb755bf69a52d25de3d9f68ee79c6d6e`。该身份对应公司 Core 第 46 次构建。上海切换前须核实可恢复镜像的摘要。回退登记与 Rapido 私有归档写入在同一登记行上互斥，登记在旧版时暂缓此类新归档。

Core 核对任务绑定、员工权限、登录、资源心跳、有效租约和店铺锁，还会核对输出文件是该服务为本任务提交的 `result` 角色归档。当前指派下收到同一证明可重试，200 返回 `{task_id,execution_id,proof_sha256}`。未认证为 401，凭据范围不匹配为 403，资源代次未知为 404，指派已结束、归档不符或同指派证明内容变化为 409，无效请求为 422。提交证明保留店铺锁。

员工执行端按原 EXECUTION_REPORT 结构提交 `EXECUTION_COMPLETED`，以对应 P4 的 `result_id` 作为 `result_ref`。Core 在接受对应结果、并确认登录、资源和租约仍有效的同一事务内释放当前围栏。回执含 `closure_state=RECEIVED`、`dispatch_state=EXECUTION_COMPLETED`、`business_validation_required=false`、`lease_current=false`。同一事件重试保留收尾回执。同事件不同内容或与登记结果不符返回 409。缺少证明可保留技术完成和待复核记录，锁继续保留。过期、断线或注销均无法释放。按任务授权的旧 `closure-evidence` 路径继续记录待复核。

Core 将品牌工具签名校验委托给本范围内已认证的 P4 工作负载，并独立核对当前指派、任务绑定、归档与店铺锁。上海 SIT 的 `portable-active` 配置限定 ANF 和 BAPE。其他已登记试点继续使用各自已有授权模式。旧通用关闭验证器与本接口独立。正式场景启用前须核对 P4 服务端和员工工具的签名配置。

受限审计读取接口 `GET /api/core/v1/audit-events` 新增可见事件 `identity.login.success`，分类为 `AUTHENTICATION`。管理员可按 `actor_id` 筛选；详情含员工系统 ID、回调请求 ID 和匹配方式。Portal 及其他审计消费者沿用现有字段和分页。登录与回调的 HTTP 错误码、响应结构和 Cookie 校验规则保持原契约。

## A&F 和 Hollister 的日报工作台

在上海 SIT，Core 通过现有的受信 HTTPS 业务入口接收 `/p1/{brand_id}/p1-anf-hco-daily-report/`。品牌必须为 A&F 或 Hollister。Portal 保留原页面 URL，限定这两个品牌将该路径交给 Core。Core 对当前真实会话进行授权，再调用 Functions。回调使用原有两份独立工作区凭据和 Core 文件接口。

|原页面接口|所需操作|
|---|---|
|页面、页面资源、`GET api/daily-capabilities`、日报列表、按任务 ID 或提交键查看|查看|
|`POST api/daily-inputs`、`POST api/daily-reports`、`POST api/daily-reports/{task_id}/resume`|执行与上传|
|`POST api/daily-reports/{task_id}/result/access-authorizations`、`GET api/daily-reports/{task_id}/result?authorization_id=…`|文件下载|

任务详情和结果限定原员工及品牌。提交、补传和生成沿用原请求与回执，单次提交上限 32 MiB。员工原会话、既有任务、文件状态和在途读取方式保持兼容。
### 两店日报组合记录

员工接口为 `/api/core/v1/anf-hco-daily/combined-reports`。两个原品牌页经 Core、Functions 以及对应的私有回调读取同一组合。Core 在既有工作区表中按员工保存两店来源、报数日期、同比日期和人工合并稿。原单店与组合使用独立键空间。查看要求两品牌当前 `view`，写入还要两品牌当前 `execute`。每个来源都按原品牌及本人复核。

|操作|字段|
|---|---|
|集合 POST|JSON 包含 `report_date`、`comparison_date`、`sources.ANF` 和 `sources.HCO`。每个来源用 `submission_key` 或已存在的本人日报 `task_id`。员工及两店原提交确定组合号，无需另传请求幂等键。首次登记及补交变更后的当前来源均可查回原组合。|
|集合 GET|支持 `page/page_size/start_date/end_date`，返回本人历史 `items/page/page_size/total`，`page_size` 最多 100。|
|详情 GET /{report_id}|两侧来源分别返回提交键、已解析的任务 ID、状态和适用时的文字归档状态。两份同口径结果齐备时，私有回调交给 Functions 的原日报生成器。员工页面获得 `report_text`、`draft_text`、`has_manual_draft` 与 `draft_revision`。|
|PATCH /{report_id}/sources/{ANF或HCO}|用 `expected_revision` 和 `source` 更换未提交、失败或不兼容的一侧。同一来源绑定保持原版本。|
|PATCH /{report_id}/draft|用 `expected_revision` 和 `text` 保存人工稿，按上一份稿件的 `draft_revision` 比较，首次为 0，旧修订返回 409。可保存空稿，最大 1 MiB UTF-8。|

只读历史不会生成单店任务或补传业务文件。当前员工另外一家品牌的权限被撤销后，组合历史、详情及写入均拒绝。浏览器历史深链用 `?combined_report=<report_id>`；原单店入口继续接受 `?report=<task_id>`。

### 安踏 P2 工作台临时图片

用途固定为 `p2-dam`。员工须凭当前登录会话和安踏的 `view` 读取本人的图片。写入还须 `workbench.post`、同源 Origin 和原有 CSRF 校验。Functions 随同原员工请求走公司已验证的安全通道。授权品牌取自 Core 在上海 SIT 的服务端配置 `anta_image_brand_id`，第一次显式迁移会核对有效品牌和应用登记并固定该绑定。部署时由中台品牌目录核实这个 ID。请求无需提供品牌、员工或存储路径。

- `PUT /api/core/v1/anta/workbench-images/{image_id}` 接收原始 PNG、JPEG、WebP 字节。每张图片生成一个 32 位小写十六进制 ID，重试沿用该 ID。`X-Image-Name` 传 UTF-8 百分号编码的原文件名。大小上限沿用 Core 文件上限。首次返回 201，同内容同名重试返回 200，变更返回 409，超期返回 410。成功响应含 `image_id`、`image_name`、`expires_at`。
- `GET /api/core/v1/anta/workbench-images/{image_id}` 返回上述字段，期满后仅含 ID 和原文件名。
- `GET /api/core/v1/anta/workbench-images/{image_id}/content` 返回原图。进行中的上传返回 409，满 48 小时返回 410。重传不延长保留时间。另一员工的同名 ID 有独立记录。

Core 在已登记共享目录内隔离保存本功能新写入的图片。启动时及每分钟清理已到期的原件、临时片段和内容摘要。清理失败会重试，服务恢复后续清。关闭入口后应保持当前 Core 清理器运行至最后一批图片期满。若需回退到旧版二进制，先关闭入口并等待这些图片清理结束。
## 碧柔日报的任务规则

`GET /api/core/v1/service-task-workspaces/P1/p1-biore-daily-report/f394db42f21dc0b14546113c6bad3224/tasks/{task_id}/report-rules` 由 Functions 服务端调用。使用该工作区既有的服务凭据，需要任务存在、任务归属员工仍有执行权限，且已有服务任务绑定归属一致、未被撤销。请求体和查询参数均无需提供。

200 返回 `brand_id`、`application_id`、`task_id`、字符串 `version`、`sha256` 和 `files`。`files` 使用 `approved_business_treatments.yaml`、`legacy_formula_repairs.yaml` 和 `sku_mapping_adjustments.yaml` 三个键，值为原始 UTF-8 正文。按文件名字节升序拼接每个文件的小写 SHA-256、两个空格、文件名和 LF，最后对清单求 SHA-256。每次读取重算摘要并核对任务绑定。401 表示工作负载身份无效。403 表示无使用权限。404 表示任务不存在。409 `REPORT_RULES_NOT_PUBLISHED` 表示任务尚无可用版本。503 表示存储未就绪或完整性校验失败。
## ANF/HCO 新品排序采集回执

上海员工端通过原表生成的采集编号关联任务。路由前缀为 `/api/core/v1/p3-sort-collections/{brand_id}`，仅接受 ANF、HCO 和 P3 应用 `p3-anf-hco-new-product-sort`。使用员工会话，写入须提交同源 Origin 和 CSRF。每次访问均按当前权限及任务所有者重新核对。

| 方法与后缀 | 用途 | 应用操作 |
| --- | --- | --- |
| GET，无后缀 | 本人任务，倒序分页，支持 `cursor` 与 `next_cursor` | view |
| PUT `/{task_id}/request` | 登记原表、店铺、上新日期和查询范围，同一内容可重试 | execute |
| GET `/{task_id}/collection-request` | 员工采集器开始前核对执行权限与任务 | execute |
| PUT `/{task_id}/capture` | 接收原始规则和商品响应，核对与任务查询一致，须发送获领时的 `X-P3-Collection-Employee` | execute |
| GET `/{task_id}` | 本人的请求、状态、已收原始记录及其 SHA-256 | view |

每个请求和回传正文分别限 2 MiB。Core 将两份不可变记录保存在现有任务工作区表中；首次接受后同一内容返回相同回执，变更同一份已收内容返回 409。登记记录及采集记录与通用文件分开。回执证明当前员工向中台提交了这份原始记录；排序预览和商品规则校验由 Functions 执行。正式启用须已有任务工作区表，并分别登记两个品牌此应用的查看和采集执行范围。

### 上海 SIT 的 Functions 业务回调

Core 的私有 HTTPS 入口按已登记的品牌和应用转交业务回调，沿用对应公开接口的员工会话、任务归属或服务凭据校验。碧柔日报可读写本人任务、归档文件和读取任务固定版本的规则。使用字段词典时，应用和报表名须与该工作区登记相符，凭据须为该任务签发。碧柔、A&F、HCO、Rapido、哥伦比亚和 Rituals 的 P4 任务接口按各自已启用的工作区开放。Rituals 的 PDF 片段按现有任务和员工归属读取。

A&F、HCO 新品排序在私有入口创建采集请求并读取结果，员工采集插件继续经原有员工入口回传数据。BAPE 的 P3 价格调整只在私有入口核对该应用的员工权限。上述回调不更改品牌授权和现有 P4 设备指派流程。

新品排序的子路径 `/api/core/v1/p3-sort-collections/{brand}/{ticket}/image-reviews` 通过 POST 幂等保存判图批次、图片回执或原件分块，GET 和 PUT `/{record}` 读取记录或按版本更新。每次请求同时验证既有 Functions 服务身份、员工会话、品牌应用权限及本人原任务的登记。后台读需 view，写需 execute 和 CSRF。原件和归档清单仅可创建，图片和批次更新要求当前版本。原 XLSX 与摘要、日期和列映射归属原任务，图片缓存仅在同员工、品牌和模型规则内复用。


上海可先仅滚动更新镜像，保留 `five-scope-active` 和空激活标记。新版只在精确匹配 #45 登记时进入只读兼容桥，打印 `FIVE_RELEASE_BRIDGE_READY`。亦可显式使用 `five-release-bridge`。它同时核对旧版 #45 的源码、配置摘要、数据库与会话表 0012 的登记，保留既有五项服务。BEE 在两实例桥接就绪后使用 `five-release-active` 与现有按提交、目标库、截止时间和方向绑定的激活标记。登记成功后移除标记，以同模式核实两个实例。此路径保留 0012 的实际状态，HCO 签名关闭需另行启用。恢复到兼容 #46 使用 `five-release-restore-compatible`。如需恢复到 #45，`five-release-restore` 会检查碧柔、安踏及 Rapido 私有归档的约束。切回对应历史镜像后沿用其 `five-scope-active`，激活标记应为空。新包在 #45 登记期间暂缓写入需要新版属主校验的 Rapido 工件。


上海 SIT 中，仅 ANF 的 `p3-anf-hco-new-product-sort` 可按本应用的 P3 查看权获取统一员工工具，组件仍为 `p4-pilot-worker`。两个品牌原 P1/P4 下载各自鉴权。

ANF 配置任务以 `/api/core/v1/p3-sort-collections/{brand}/{ticket}/execution` 为入口，沿用员工工作区，按员工、品牌、应用和采集编号隔离。PUT 仅接受持工作负载凭据的已授权员工会话，计划绑定原表、采集、图片规则确认版本和每组原排序。GET 仅提供状态和摘要。员工 POST `/claim` 一次获取计划和领取标识，重复领取返回 409；PUT `/result` 回传 VERIFIED、STALE 或 UNKNOWN。相同回执可重传，状态冲突或未知态均不能自动重做。原表、图片或店铺规则发生变化，应重新核对。这里只记录员工回执；员工执行端负责独立读取商家状态验证实际保存。

员工在请求领取之前持久化 128 位随机 claim_id，并以 32 个小写十六进制字符与已确认的 plan_sha256 一起提交。每组商家保存前 POST `/check` 携带 claim_id、plan_sha256，复核员工当前执行权、已领取状态、原表及图片版本。校验不下发第二份计划。若领取成功但响应丢失，应按已有标识查询并回传 UNKNOWN。

上海 SIT 的 BAPE 价格核验与价格调整在各自的 application-toolkits 目录中返回同一份员工安装程序，组件 ID 为 bape-catalog-collector。实际下载使用目录返回的完整 SHA-256 地址，并重新检查当前账号的应用查看权限。
## 员工碧柔复查定时派发

POST /api/core/v1/automation/my-review-schedules 使用员工会话与 CSRF。请求包含 due_at 和原已确认任务的执行 envelope。计划时间必须晚于现在、早于原绑定和执行请求的有效截止时间。返回 201，包含 schedule_id、task_id、brand_id、application_id、due_at、status 和预留的 execution_id。相同请求可重放；变更同一任务的计划请求返回 409。GET 同路径列出当前员工自己的 items。POST /api/core/v1/automation/my-review-schedules/{schedule_id}/cancellations 取消尚未派发的本人计划。状态为 SCHEDULED、DISPATCHED、CANCELLED 或 BLOCKED；实际执行结果继续使用已有复查回执读取。

### 管理员执行耗时读取

`GET /api/core/v1/admin/execution-timing?to=YYYY-MM-DD` 仅允许有效超管。`to` 必填。可选 `from=YYYY-MM-DD`，省略时从所选范围最早的有效样本起统计。给出的日期均包含在内，以各项完成回执的北京时间归属统计。可选 `brand_id` 和 `module_id`，可组合使用，省略任一项时汇总该维度的全部数据。`module_id` 接受 `P1`、`P2`、`P3`、`P4`，按可信工作区授权的模块归属统计。显式空值、重复或未知参数、无效日期或模块、倒序日期均返回 422。执行和交付均值各用自己的有效样本，毫秒取整，无样本为 null。可从已授权品牌、模块和日期范围内的执行耗时样本直接获得 `execution_total_ms`，该字段返回执行机器耗时的精确毫秒和。无执行样本或总和超出 JSON 安全整数范围时返回 null，其他统计继续按原口径返回。一个耗时或相应完成时间无效时，仍计入同一回执中的另一项有效耗时。`timing_state` 分别表示有可信样本 `AVAILABLE`、已配置耗时发布方但当期无有效样本 `NO_DATA`、所选范围缺可信来源 `NOT_CONNECTED`。目前能够证明耗时投影已配置的是碧柔复查或 P1 日报（碧柔及 ANF/HCO）的工作区。其他已授权工作区中，归属核对通过且包含有效耗时的历史回执仍计入统计。`human_effort` 约定人工基准、实际介入、节省工时、降低比例和样本数。默认关闭 human_effort_view，字段为 null、状态为 NOT_CONNECTED。获批来源可提供 PostgreSQL 只读视图 public.ops_human_effort_samples，按全局唯一 task_key 记录同任务工作量的人工基准和真实介入，measurement_date 为上海自然日 DATE，brand_id 与 module_id 为归属，manual_baseline_ms 和 human_intervention_ms 为非负 BIGINT。逐条要求 business_status 为 COMPLETED、scope_comparable 为 TRUE，且 baseline_approval_ref 与 execution_evidence_ref 两个文本引用均非空、非纯空白；来源方对基准负责人确认及证据真实性负责。失败、UNKNOWN、部分完成、范围不可比或缺证的样本排除，引用不向前端输出。筛选后节省工时等于基准总和减介入总和，降低比例以基准总和为分母，允许负值，分母为零时为空。NO_DATA 表示样本数为零、人工耗时指标均为空；视图故障、重复任务或数据异常返回 UNAVAILABLE，各人工字段为空，机器耗时仍独立统计。weekly 按上海自然周的周一 week_start 升序列出本周 sample_count、saved_ms 和所选范围起算的 cumulative_saved_ms。by_module 按 module_id 升序列出 sample_count 和 saved_ms。两个分组均来自总览的同一批合格样本，只返回有样本的组。负值与零保留，缺源、无样本或数据异常时两数组均为空。Core 不创建迁移或写入该视图。

`GET /api/core/v1/admin/runtime-status?from=YYYY-MM-DD&to=YYYY-MM-DD` 仅允许有效超管，读取结果的缓存指令为 `no-store`。仅接受两个不重复的北京时间日期，包含首尾两日，最多 90 天。响应中的 `checked_at` 为 UTC，`instance` 描述处理本次请求的 Core 实例和配置。源码版本仅在构建带有合法 Git SHA 时提供。`database_pool` 来自当前 Core 进程的数据库连接池，其中等待次数和毫秒数为进程累计值，连接上限未设置时返回 null。日期范围用于历史观测数据，连接池始终为本次读取的实时快照。`database_pool.last_successful_probe_at` 是当前 Core 完成连接探测后的 UTC 时间。探测失败返回 `503 DEPENDENCY_UNAVAILABLE`。历史监控配置 runtime_metrics_views 默认关闭，可分别从 PostgreSQL 的 public.ops_runtime_api_snapshots、public.ops_runtime_query_snapshots 与 public.ops_runtime_infra_snapshots 读取。三视图各含 from_date DATE、to_date DATE、complete BOOLEAN、payload JSONB；一个精确上海日期窗口至多一行。complete 表示来源确认整个窗口完整覆盖（当前日截至快照时刻）。缺行或覆盖不完整返回 NOT_CONNECTED；重复或读取失败仅对应来源返回 UNAVAILABLE。API payload 要求 request_count、count_2xx、count_4xx、count_5xx 及 p50_ms、p95_ms、p99_ms；百分位必须来自整个窗口的真实请求，不得按日均值拼接。三个比率均用 request_count 作分母，其余响应类别可导致合计低于 100%。查询 payload 含 query_count、error_count 和 p95_ms。两类分母为零时计数分子均为零，毫秒百分位均为空，状态 NO_DATA；request_count 保留观测的零。设施 payload 的 gateway、nas、logging、scheduler 独立报告 HEALTHY、DEGRADED、DOWN 或 AVAILABLE、NO_DATA、NOT_CONNECTED、UNAVAILABLE。前三种要求有明确测量证据；AVAILABLE 仅指有观测来源，未知设施状态按 UNAVAILABLE 展示。设施 payload 可选 logging_lag_ms 表示该窗口内首次持久化的可配对事件，从事件发生到日志首次持久化间隔的 P95 毫秒数。仅当日志来源明确有观测时返回顶层 event_ingest_lag_ms，未提供、无样本或不合法时为空。所有错误均不替代实时连接池探针结果。告警可由配置 runtime_alerts_view（默认关闭）读取 PostgreSQL 只读视图 public.ops_runtime_alert_snapshots。from_date DATE、to_date DATE 精确匹配上海窗口，一个窗口最多一行。complete BOOLEAN 表示来源确认覆盖所选窗口（当前日截至快照时刻），items JSONB 为结构化公开记录数组。关闭、无行或覆盖不完整返回 NOT_CONNECTED；完整空数组返回 NO_DATA；有有效告警返回 AVAILABLE；重复窗口、来源错误或非法数据返回 UNAVAILABLE。仅 AVAILABLE 有明细；来源故障保留实时探针。每项含唯一公开 id、occurred_at、service（CORE/PORTAL/DATABASE/GATEWAY/STORAGE/SCHEDULER/P1/P2/P3/P4，后四项仅表示历史服务观察）、category（ERROR_RATE/LATENCY/AVAILABILITY/CAPACITY/DISPATCH）、severity（INFO/WARNING/CRITICAL）、status（OPEN/ACKNOWLEDGED/RESOLVED）、可空的公开 request_id。标识仅限安全业务编号；禁止提供令牌、日志正文和个人信息。服务/类型/等级/状态转换为固定展示标签；范围外、未来日期、重复 id、未知标签或额外字段整组拒绝。完整 JSON 上限 1 MiB。成功响应不代表其他副本或外部依赖健康。

应用可在原工作区 summary 提供公共计时投影。任务、应用及品牌标识与写入权限范围须一致。`timing.executionMs` 对应顶层 `executionFinishedAt`，`timing.deliveryMs` 对应顶层 `deliveryFinishedAt`。耗时为非负安全整数，完成时间为带时区的 RFC3339 时间戳。缺失回执的旧任务不计入对应样本。Core 不读取任务内容或解释业务状态。

The active superadmin reads independent execution and delivery sample counts and mean durations in milliseconds. The optional authorized workspace projection supplies each duration and its completion instant. The inclusive date range uses Asia/Shanghai. Missing evidence yields no sample and an empty mean is null.

### 工作站任务入口

Portal 使用 `GET /api/core/v1/me/workbench-task-entry?brand_id=…&application_id=…` 读取员工在该品牌应用下可进入的任务入口。两个参数均必填，拒绝重复、额外和非法参数。Core 从应用目录取 `module_id`，核对有效品牌、应用开通配置、员工品牌与模块成员关系及当前 `view` 授权。超级管理员在员工工作站同样需要这些授权。会话失效返回 401，非员工主体返回 403，不存在或不可见的品牌应用统一返回 404，数据库故障返回 503。

成功响应包含 `brand_id`、`application_id`、`module_id`、`entry` 和 `reason`。空 `entry` 表示当前无任务入口。已登记的 AF/HCO 复查范围可返回 `ANF_HCO_REVIEW`；平台验证可返回 `PLATFORM_VALIDATION`。基础构建中，BAPE、Rapido、Columbia 的固定 P4 范围须同时具备现有 ReviewPilots、关闭范围、工作区授权及共享信任登记，并通过当前员工 `view`、`execute`、`file.upload` 授权，才返回 `P4_COLLECTOR_REVIEW`、`AVAILABLE`。缺执行或上传权限为 `NO_EXECUTE_PERMISSION`，缺登记仍为 `NOT_RELEASED`；应用ID或历史工作区存在本身不能开放入口。碧柔及其他未获批业务保持关闭。入口可用只定义允许进入表单，不代表定时、通知、客户端或真实商家已经验收。

该查询不写入任务、计划或权限，也不调用业务服务。Portal 仅在返回精确品牌、应用及非空已知入口时加载对应模块。后续模块仍须独立核对执行、调度和结果回传。

### 员工工作流模板

员工会话通过 `GET /api/core/v1/me/workflow-templates` 查询个人模板和有应用访问权的公司模板。可按 `brand_id`、`application_id`、`scope=personal|company` 筛选，用 `limit`（1–100，默认 20）和 `cursor` 续页。按提交时间、模板编号倒序。返回 `items` 与 `next_cursor`；游标绑定查询及当前可见结果。列表每条记录的 can_use 为当前员工在该模板品牌、模块、应用的实际 view 和 execute 权限判断，P4 碧柔入口同时要求 file.upload；管理角色的查看权限不授予员工使用权限。已归档模板不出现在列表。模块发布与执行仍受独立门禁。模板不返回内部所有者。切换筛选、记录变化或授权撤销后，旧游标若失效，收到 422 后从第一页重读。

`POST /api/core/v1/me/workflow-templates` 保存 `name`（1–60 字）、可选 `description`（最多 500 字）、`brand_id`、`application_id` 和可选 `scope`。默认 `personal`，`company` 仅有效超管可发布。Core 从应用目录确定 `module_id`，重新核实品牌开通和 `view` 权限。请求头 `Idempotency-Key` 必填。返回 200 与模板记录，包括唯一 `template_id`、状态 `archived`、`revision` 和 `created_at`。重复提交沿用原结果。

`POST /api/core/v1/me/workflow-templates/{template_id}/archives` 使用 `expected_revision` 及 `Idempotency-Key` 归档。个人模板仅所有者可归档，公开模板仅有效超管可归档。返回 200 与 `template_id`、`archived=true` 和新 `revision`，并保留归档记录。新建与归档写审计，说明正文不进入审计。

AF/HCO可在原创建请求中携带`preset`，限定为两项已批准品牌、P4及`p4-anf-hco-review`。预设最多64 KiB UTF-8 JSON，保存活动编号、工作表、可选累计基准、筛选条件及逐筛选列表头；拒绝未知或重复JSON字段。`baseline_sheet`省略、显式null和字符串分别保留。预设不保存文件、凭据、授权、排期或接收人，不能替代本次原表预检。当前员工使用带预设的模板，还须具备该范围的`file.upload`权限；公司模板发布仍只允许有效超级管理员。预设经校验后的原始意图参与原创建幂等检查，重复或改参请求沿用既有规则。

`GET /api/core/v1/me/workflow-template-submissions/{idempotency_key}`只读当前调用者原`workflow-template:create`幂等记录及当前模板，返回`status=FOUND|NOT_FOUND`和`template`；`NOT_FOUND`时模板为null，不代表可以安全换键重发。`GET /api/core/v1/me/workflow-templates/{template_id}`读回当前模板，包括`archived/can_use/preset`，私有模板须为所有者，公司模板须有当前查看权限。已归档模板不能使用；归档后的读回还应确认编号、范围及版本。两项GET不写入、不自动重试，返回前继续使用现有身份与权限校验。

`0018_workflow_templates`旧模型保持原列，普通模板在没有预设迁移时继续可读写。已有`0026_workflow_template_presets`仅给同一模板表增加可空TEXT列`preset`及其迁移记录，无新表或历史行回填。非空预设必须先具备已验证的0026；缺少0026、孤立列没有账本或列类型不符时拒绝保存预设，不自动修复。显式`migrate`命令在0018之后调用原0026迁移，已安装时幂等校验；服务启动及普通读写请求均不执行DDL。恢复这份既有实现不表示已在任何公司或SIT数据库执行迁移，实际0026应用状态须单独只读核实。


此版本只保存模板元数据及应用范围，不接受凭据、权限、业务载荷或执行状态。使用模板不能新增授权或产生任务，执行时仍需独立校验。未执行模板迁移时返回 503。

### 员工反馈

管理端列表可选 `status=new|reviewing|resolved`，由 Core 先筛当前状态再分页。省略时沿用全部反馈的原有顺序和响应。续页须沿用同一筛选；若游标指向的记录已不在该状态，返回 `422`，从该状态的第一页重新读取。空值、重复值和非法状态返回 `422`。员工自己的列表不变。

员工会话在 `/api/core/v1/me/feedback` 使用 POST 提交、GET 查询自己的记录。POST 提交客户端生成的小写 UUID（id）、problem 或 suggestion（category）、1 至 2000 字的 content。同一员工重试同一编号和内容返回原记录，冲突返回 409。超管使用 GET /api/core/v1/admin/feedback 查看记录，PATCH /api/core/v1/admin/feedback/{id} 提交 reviewing 或 resolved 及可选的最多 2000 字 reply。new 可进入 reviewing 或 resolved，reviewing 可进入 resolved；相同处理可重试，已完成的记录保留最终答复。两种写入均返回 200 和当前记录。两种列表均按提交时间倒序，每页最多 50 条，next_cursor 为空时结束，否则使用 ?cursor= 读取下一页。接口仅返回反馈编号、类别、正文、状态、答复及提交时间，不返回提交人标识。登录及写请求使用现有员工会话与 CSRF 校验。
POST 可只传 brand_id 提交品牌反馈，也可同时传入 brand_id 与 application_id 定位品牌应用，省略两项为平台反馈；不能只传 application_id。品牌反馈校验有效品牌及员工品牌访问；品牌应用反馈继续校验品牌、模块成员关系和应用 view 授权。服务器从目录记录名称快照。同编号重试必须保持对象不变，改对象返回 409。处理中或已处理可不附回复，提交和状态处理写入审计，不记录反馈正文。
GET /api/core/v1/me/feedback/applications?brand_id={id} 返回可提交应用反馈的 items，每项含 application_id 和 name。不可见品牌、不存在的品牌、没有实际 view 授权均返回空列表。

普通员工查询本人反馈时，品牌或应用权限已失效的记录只返回 id、status、created_at 和 scope_redacted=true；不返回类别、正文、回复及品牌或应用标识与名称。原请求的幂等重试同样应用该规则。权限查询依赖故障返回 503，不得以脱敏或空列表掩盖。管理员查询仍按管理员权限返回完整记录。

### 员工工作台和管理中心的 Core 派发记录

基础版的已授权历史复查可以用 `historical_review_access` 配置原先批准的服务 ID 和品牌应用范围。读取仍要求当前 `view`、`execute` 权限，且绑定须与原服务、员工、品牌、应用、任务及执行一致，并有效且未撤销。Portal 沿用同一请求与摘要格式。

GET /api/core/v1/me/platform-tasks 支持 brand_id、application_id、module_id（P1–P4）和 cursor。工作台模块按 Core 记录的来源服务筛选，筛选同时适用于列表、游标和全量计数。按创建时间及执行编号降序，每页最多 50 条。员工只能查询本人的执行摘要，需具备当前品牌及应用的 view 权限，受托复查还要具备 execute 权限和有效任务绑定。超管使用员工入口同样执行上述检查。指定未知、停用或未授权品牌，以及同时指定品牌和无权应用，均返回 403；其他列表筛除不可见记录；查询失败有独立的错误响应。首页显式传 view=tasks，同品牌、域、应用、任务编号只取最新可见派发。无任务编号时各执行单独展示。先选最新，再筛状态和搜索，续页也排除已见任务。省略 view 时返回原派发历史。任务视图首屏可传 include_counts=true，同时获得 counts 中 all、pending、running、waiting 和 failed 的全量条数。计数与列表使用相同的员工、品牌、应用和历史任务授权，不受搜索词、当前状态筛选或 50 条分页限制。all 含其他所有可见状态。后续游标页省略该参数。下一页游标为空时结束。仅返回执行编号、可选的原任务编号（缺失时为空串）、品牌、应用、原始派发状态及创建时间。

员工可选 `status` 在分页前过滤当前状态。`pending` 匹配排期或排队，`running` 匹配已领取、执行中、待上传或核验中，`waiting` 匹配等待员工确认或登录过期。其余取值为 `completed`、`failed`、`unknown`、`cancelling`（正在取消或等待清理）、`cancelled`、`expired`。`unknown` 仅匹配 `OUTCOME_UNKNOWN`。非法值和重复传参返回 422。切换筛选后从第一页读取。

工作总览可通过可选 `q` 搜索任务编号、执行编号或品牌展示名。去除首尾空白后接受 1–100 个 UTF-8 字符，按字面子串匹配，忽略大小写。在员工可读范围和品牌、应用、状态筛选内匹配，再按原顺序分页。业务标题、载荷、品牌正式名称及别名均不参与搜索。提供 `q` 的 Portal 应使用支持该参数的 Core，省略参数的消费者行为保持一致。管理员汇总接口不接受 `q`。

Portal 的执行计划使用 `status=scheduled`，仅返回仍为 `SCHEDULED` 的本人授权记录。Core 能用同一执行编号、任务编号、员工及品牌应用匹配已持久化的碧柔复查计划时，附带 `scheduled_for`（UTC RFC 3339）。其他已排期记录省略该字段。派发为 `QUEUED` 或取消后离开计划列表，仍按原权限出现在执行记录。查询不触发派发，管理员汇总接口维持原契约。

GET /api/core/v1/admin/platform-task-summary 限有效超管，from 与 to 为必填的北京时间日期，两端均包含；可按 brand_id、application_id 筛选。每条执行按当前派发状态、品牌、应用及 module_id（P1、P2、P3、P4）计数，模块由 Core 记录的派发来源映射。管理中心可以按模块使用这些汇总行；同品牌、应用及状态跨模块时会返回多行，求和仍等于覆盖范围内的执行总数 total。重复派发同一任务会产生多条执行记录。两端使用 core_executions 来源，只覆盖 Core 接收的派发记录；缺失品牌、应用或无法辨认派发来源的历史数据排除。创建日期与执行完成日期的口径不同。上述读取均不包含业务载荷、员工编号、文件、令牌及回执引用。

业务终态管理接口 GET /api/core/v1/admin/business-outcomes 限在职超级管理员，from 与 to 是包含两端的上海自然日。brand_id 可选，省略取全部品牌。两个业务终态汇总接口均可按 application_id 精确筛选，响应顶层回显 scope 对应的 application_id，空字符串表示全应用。domains 含 P1–P4，totals 是跨域按唯一业务任务去重后的结果。confirmed_terminal_count 包含所有已明确终态，用作完成率分母。未接入或无精确范围记录时数量均为 null；已接入且观测为零时返回 0。

可选 Core 配置 business_outcomes_view 默认关闭。获批统计来源可在同一 PostgreSQL 数据库提供只读视图 public.ops_business_outcome_snapshots，Core 仅 SELECT，无新迁移。每行对应一个完整覆盖范围，from_date 和 to_date 为 DATE，brand_scope 为品牌编号或空字符串（全品牌），module_scope 为 P1–P4 或 ALL（跨域去重）。可选 application_scope TEXT 区分应用编号及去重后的全应用空字符串；旧视图缺列时只支持全应用。SQL NULL 不匹配任何应用范围。六个 BIGINT 列分别为 total、completed、pending、failed、unknown、confirmed_terminal_count。计数非负，支持 JavaScript 安全整数。completed 与 failed 为明确终态子集，pending、unknown 与明确终态互斥。其他进行中状态可使分项合计小于 total。提供方须保证每一范围恰有一行完整结果，缺行表示未覆盖。Core 不跨日期或品牌推算。启用后数据库错误、重复范围、非法计数或覆盖关系冲突均返回 503。未启用时无视图依赖。


人工工时视图可选提供 public_operation JSONB，仅限获准向管理中心公开的操作和统计凭证。该对象包含 operation_id、operation_name、task_ref、baseline_version、execution_ref、result_ref 及可空 machine_ms。除展示名称外，各标识须满足 Core 的 ID 格式。来源方必须提供可公开的业务编号和已脱敏名称，不得将原始凭据、私有证据地址或个人信息放入这些字段。没有投影的样本继续进入原人工总览、周趋势及业务域贡献；仅具有公开投影的合格样本进入 operations。每个品牌、业务域、操作分别汇总样本数、人工基准与介入毫秒总量。任一样本缺少机器实测耗时或总量超出安全整数时，machine_total_ms 为空。若同一范围的任务展示编号重复或同一操作出现冲突名称，人工统计不可用。

GET /api/core/v1/admin/effort-operation-samples 限有效超级管理员。必填 to、brand_id、module_id、operation_id，可选 from 和 cursor；沿用效率接口上海自然日口径。items 按公开 task_ref 升序，每页最多 50 条；next_cursor 非空时按同一筛选条件继续。每条仅返回公开 task_ref、baseline_version、execution_ref、result_ref、measurement_date、manual_baseline_ms、human_intervention_ms、machine_ms。未接入时返回空数组，完整性故障返回 503。响应不包含原始审批引用、原始执行证据或内部任务键。


GET /api/core/v1/admin/brand-business-outcomes 为有效超管返回品牌运营表格统计。参数 from 与 to 是上海自然日（含两端），brand_id 重复传参，1 至 100 个不重复品牌编号。items 按请求顺序返回品牌编号、state、total、completed、failed、unknown、confirmed_terminal_count。一次参数化查询从现有业务终态视图读取整批品牌的精确日期窗口，使用与单品牌接口相同的完整性检查及去重 ALL 记录。不从各域或不同品牌推算。未配置来源或缺 ALL 为 NOT_CONNECTED；单品牌窗口内容不合法为 UNAVAILABLE，该品牌数量均为 null。整组视图不可读返回 503。品牌每次仅按请求清单返回，无隐式全品牌读取。


GET /api/core/v1/admin/business-outcome-trend 限有效超管。from、to 是上海自然日，含两端，最多 90 天。可选 brand_id、application_id、module_id（P1–P4），参数显式空值无效。响应回显三个筛选值（省略项为空字符串），items 按日期升序每天一项。completed、failed 按业务确认完成或失败之日归属，unknown 按业务结果首次进入待核实状态之日归属；来源应按日、类别及当前精确范围对业务任务去重，保留当日发生的状态变化，同一任务后续在另一日确认结果可贡献另一日的数据。禁止把当前派发状态和创建日期代作业务状态变化时间，禁止拆分多日汇总。

可选布尔配置 business_outcome_trend_view 默认关闭。固定 PostgreSQL 只读视图 public.ops_business_outcome_daily 提供 measurement_date DATE、brand_scope TEXT、application_scope TEXT、complete BOOLEAN、completed/failed/unknown BIGINT。视图可选 module_scope TEXT 列，空字符串代表已核实的全域，P1–P4 仅覆盖各自域，NULL 不作为全域。没有该列的旧视图仅用于全域读取。空范围值仅代表来源明确提供且已去重的全品牌、全应用或全域范围，Core 不对局部行求和。请求天缺少精确范围行或记录声明覆盖不完整为 NOT_CONNECTED；完整覆盖并观测到零返回 AVAILABLE 和真实 0。某日重复、完整却包含无效数量或其他损坏返回 UNAVAILABLE，只影响当天；后两种缺证状态均返回三个 null。当前日计至来源核实时点，未来日不产生已核实值。整个已配置视图不可读取时返回 503。无需数据库迁移。


GET /api/core/v1/admin/employee-activity 限有效超管。from、to 为必填上海日期（含两端），可选 application_id 和 1 至 100 个互异的 brand_id 重复参数。返回 from、to、application_id 及按请求顺序的 items；每项仅含 brand_id、state、active_employee_count。省略品牌仅返回一项全品牌去重值，省略应用仅用于全部应用的独立去重来源。全品牌、全应用均须有该精确范围的观测，不能用各品牌、各应用或各日的人数相加。员工明细不读取、不输出。

employee_activity_view 默认关闭。只读 PostgreSQL 视图 public.ops_employee_activity_snapshots 的列为 from_date DATE、to_date DATE、brand_scope TEXT、application_scope TEXT、complete BOOLEAN、active_employee_count BIGINT。空范围字符串表示对应维度的全范围；来源方确认窗口内已纳入合格的实际员工使用事件、按员工身份去重，并确认事件覆盖完整后才能将 complete 标记为 true。登录、员工账号数量、授权员工数和部分审计事件均不能替代真实使用。关闭、无精确匹配或覆盖不完整时为 NOT_CONNECTED，数量为空。完整覆盖的零为 AVAILABLE 和 0。同品牌窗口重复、数量非法或完成标记损坏仅该品牌为 UNAVAILABLE；整组视图无法读取为 503。Core 不创建、不写入该视图。

GET /api/core/v1/admin/business-exceptions 仅限在职超级管理员。from、to 为上海自然日，含两端，最多 90 日。brand_id、application_id、module_id 可选，缺省各表示该维度全部。Core 从 public.ops_business_exception_snapshots 只读查询完全匹配的 from_date、to_date（DATE）及 brand_scope、application_scope、module_scope（TEXT，全范围为空串），默认关闭 business_exceptions_view。来源方须逐范围确认覆盖并对公开 exception_id 去重。complete BOOLEAN 为真时 total BIGINT 为该范围异常总数，items JSONB 必须是按 observed_at 时间降序排列的最近 min(total,50) 条，时间相同由来源维持稳定顺序。一条事件只记一次；项目必须有品牌、应用、业务域和至少一个获准公开的任务、请求、事件或回执编号。类别为失败、待核实、延迟或事件覆盖异常，状态为待处理或已解决。接口拒绝自由文本、系统告警、超出窗口的观测或范围不符的数据。完整且无异常返回 AVAILABLE、0 和空数组；缺行、未配置或未确认覆盖返回 NOT_CONNECTED；重复或损坏的快照返回 UNAVAILABLE；来源整体不可用返回 503。Core 不创建视图，也不从派发、登录或探活事件推算业务异常。

该业务异常接口的每条公开明细可提供 severity 值 INFO、WARNING 或 CRITICAL，旧来源缺少该字段时保留未知。可选投影列 attention_counts（JSONB 对象）中的 unknown_results 为仍待核实的去重业务结果数，p2_delayed_batches 为仍延迟的去重 P2 素材批次数，event_coverage_gaps 为已确认尚未补齐的员工使用事件覆盖范围数。提供方须分别核实相同上海日期、品牌、应用及业务域的完整统计。每项允许缺失或 null，表示该指标尚未确认。接口始终返回三项；观察为零保留 0。三种计数分别按结果、批次、覆盖范围计量，独立于明细数量；Core 仅采用明确统计来源。

业务终态汇总接口的 domains 同时提供业务域事件覆盖 event_coverage 和专项指标 metrics_state、metrics。domain_observations_view 默认关闭。公共只读视图 public.ops_domain_observation_snapshots 按 from_date、to_date（上海 DATE）、brand_scope、application_scope（TEXT，空串分别为独立全范围）和 module_scope（TEXT，P1–P4）唯一定位。event_coverage（TEXT）由获批来源明确评估为 COMPLETE、PARTIAL、NOT_CONNECTED 或 UNKNOWN；缺行或来源不可用显示 UNKNOWN。metrics_complete（BOOLEAN）须为真才采纳 metrics（JSONB 数组），每域最多 32 个已确认可公开的指标。metric_id 为稳定编号，label 为审定展示名，unit 采用 COUNT（计数）、MS（毫秒）或 PERCENT（百分比）。value 可为空，零为实测零；计数及毫秒须为安全非负整数，百分比取 0 至 100。数据按指标编号排序。来源负责确定指标定义、单位和去重范围。冻结原型未规定的指标名称由获批业务来源提供。缺行或未确认指标完整性返回 NOT_CONNECTED；快照重复、指标出错或来源不可读返回 UNAVAILABLE 并清空相应指标。有效事件覆盖与专项指标各自独立，统计来源故障保留已有任务终态。Core 仅查询投影，不调用业务执行服务。

GET /api/core/v1/me/platform-tasks/{execution_id} 仅返回当前员工在该执行所属品牌、应用和模块仍可查看的详情。历史复查沿用员工列表同一项业务范围和有效任务绑定检查。派发状态 state 来自 Core。error_code 仅公开 LEASE_EXPIRED、HEARTBEAT_EXPIRED、RESOURCE_REVOKED、EXECUTION_EXPIRED。业务状态 business_state 单独取自已核验的业务结果，默认 UNKNOWN。可选 employee_task_evidence_view 默认关闭；来源 public.ops_employee_task_evidence 按六项 TEXT 员工编号、品牌、模块、应用、执行编号、任务编号（列名 employee_id、brand_id、module_id、application_id、execution_id、task_id）精确唯一匹配，缺任务编号传空字符串。获批来源为该次执行提供 business_state（COMPLETED、FAILED、UNKNOWN）、可向该员工公开的 evidence_ref（终态必需）、可空 operation_id。提供方负责验证业务终态与执行、引用及回执间的实际关联。Core 核对回执开关、在线账本、操作编号和本人归属，仅返回回执编号和状态。未覆盖返回 NOT_CONNECTED，坏源返回 UNAVAILABLE，均保留基础派发事实，业务结果为 UNKNOWN。详情不提供操作按钮或写入行为。

历史联系人搜索接口 GET /api/core/v1/me/task-notification-recipients 保留原受控目录语义；新创建表单使用下述本人关联接口。brand_id、application_id、kind（person 或 group）、q 均必填。员工须具备该品牌、模块、应用范围的员工查看、执行及入口要求的其他操作权限；历史专项仍受既有范围门禁。q 取 2–40 字符显示名前缀，大小写不敏感，不支持通配符。返回 state、最多 20 个仅含 recipient_id 和 display_name 的对象、has_more。可选 task_notification_directory_view 默认关闭。获批 PostgreSQL 来源 public.ops_task_notification_directories 按 employee_id、brand_id、module_id、application_id、kind 五个 TEXT 字段唯一标明确切授权范围。complete BOOLEAN 为真时，recipients JSONB 数组只能含获准公开的内部随机 UUIDv4 和显示名；源端负责及时撤除已失效人员、群组及成员关系，禁止投影飞书账号、外部标识、凭据或联系方式。每范围至多 2000 项、按 PostgreSQL JSONB 文本 UTF-8 计 512 KiB；超限返回 UNAVAILABLE 和 reason=DIRECTORY_LIMIT_EXCEEDED，无部分结果。显示名和检索支持中英文括号、方括号、& 及中英文连接号。重复范围、重复编号、非法字段或源故障返回 UNAVAILABLE；未覆盖或未配置返回 NOT_CONNECTED；获批目录为空或无匹配返回 AVAILABLE 和空数组。接口不发送通知，也不创建、执行任务。


## 登录员工本人飞书关联

GET /api/core/v1/me/task-notification-self 仅接受 brand_id、application_id；从可信登录身份确定员工，不接受 employee_id、姓名、飞书标识或自由联系人。先核对请求业务范围的员工授权，再返回唯一有效的本人绑定，返回沿用 state、items、has_more 结构：AVAILABLE 时恰好一项，未绑定返回 NOT_CONNECTED，重复或无效绑定返回 UNAVAILABLE，has_more 恒为 false，不暴露飞书标识。本人映射复用现有接收绑定表中 brand_id/application_id 均空、kind=person 的受信记录；普通范围联系人不自动成为本人。通知登记及实际发送均重查当前授权、唯一本人映射和飞书应用归属；未配置通知、停用或异常绑定均不发送。无关联时 reason 说明缺少可信工号 NO_NUMBER、通讯录权限不足 NO_PERMISSION、无匹配 UNBOUND、冲突 CONFLICT、离职或停用 DISABLED、已撤销 REVOKED 或服务不可用 UNAVAILABLE。

启用 0027 后，UAC 登录提交成功再独立核对已验证的人事工号。通讯录必须返回同工号、唯一、在职、账号活跃且未离职的应用内身份。已有可信本人绑定不自动替换。停用后原投递不能跟随新绑定，主动撤销后登录不再自动关联。

超级管理员 GET `/api/core/v1/employees/{employee_id}/feishu-identity` 返回 employee_id、employee_number、status、binding_id 和 revision。BOUND 为已关联。POST 同路径的 /recheck 或 /revoke 提交 expected_revision，撤销还须提交当前 binding_id。只撤销该员工在本应用的指定本人关联。显式重新匹配可恢复已撤销的关联。沿用幂等键和操作回执，操作类型 employee.feishu.recheck、employee.feishu.revoke。审计不记录工号原文或外部账号。

GET /api/core/v1/me/task-notification-employees 接受 brand_id、application_id、q（2 至 40 字符）。AF、HCO、BAPE、Rapido、Columbia 复查按姓名或已验证工号搜索。发起人须可查看和执行，接收人须在职且可查看该品牌应用，管理员选择同样受限。可选 employee_number 用于同名核对，未关联行的 recipient_id 为空并附 reason。GET /api/core/v1/me/task-notification-last 只接收同样的品牌、应用参数，按执行创建时间读取本人最近启用的复查设置，复核当前权限和绑定快照后返回可复用名单。五品牌以外维持超管检索有效本人绑定的旧规则。最多返回 20 人，has_more 提示缩小搜索。创建和投递均按当前权限重新校验，无法确认资格时不发送。

## 通用任务飞书提醒

配置 task_notifications 并执行独立迁移后，员工可对自己的现有 execution 保存提醒。

- POST /api/core/v1/me/executions/{execution_id}/notifications，JSON 必填 recipient_id（授权绑定的 UUID）。可选 remind_at 为未来 RFC3339 时间，须早于执行过期时间；省略或 null 表示立即提醒，由服务端采用当前时间排队。显式零值、过去时间及已过期执行被拒绝。
- 上述五品牌复查可另传 additional_recipient_ids（最多 19 个额外的个人绑定 UUID）和 include_result（为 true 时订阅结果）。每人只允许一个有效本人绑定，禁止重复或群组。POST 与 GET 回显已启用的选项，空列表省略。变更名单、顺序或是否订阅结果均与原请求冲突。其他应用和平台验收保留原单人契约。
- 即时任务按名单发送任务卡片和结果摘要。定时任务单独向本人提前五分钟提醒，所选人订阅结果。快速完成或失败的复查仅在未过期、明确订阅结果且未指定提醒时间时可补登记结果，跳过启动提醒。主提醒的 status 只代表首位收件人的执行提醒。取消对整份名单生效。旧任务不补发。执行完成须核实收尾、任务绑定、执行和结果编号及业务结论，文件状态另核归档和文件记录。失败、取消、过期如实提示。仅任务本人在已确认的 SIT 门户源收到登录链接，其他人只收到摘要及联系创建人的提示。不会授权查看任务或下载文件。
- 首次 POST 和 GET 同一路径返回 notification_id、execution_id、recipient_id、immediate、remind_at、status、message_id 和 revision。immediate 明确是否为立即模式，remind_at 始终为实际入队时间。PENDING 只表示已排队，不能当作已送达。
- POST /api/core/v1/me/executions/{execution_id}/notifications/cancellations，正文为空对象，取消尚待发送的提醒。

POST 使用现有 Idempotency-Key 和 Operation-Id 契约，受保护写入产生 COMMITTED 操作回执。员工只能操作自己的执行并须持有当前品牌、模块、应用权限。服务及设备身份无权调用这些员工接口，包括重放已有操作。每个执行保存一条 REMINDER 偏好，重复同一请求复用原提醒，更换接收对象或时间返回冲突。同一偏好对经核实的 WAITING_FOR_USER、AUTH_EXPIRED 事件仅提醒本人。OUTCOME_UNKNOWN 按事件和收件人去重发送待确认卡片，保留最终结果订阅。取消关闭 Enabled，保留已有发送记录。GET 返回主 REMINDER 偏好，已发送记录的状态和消息编号不因取消被抹去。

立即请求持久保存省略时间的语义，换用新的操作号或幂等键重复提交仍复用原提醒和原时间；把立即模式改成显式时间（即使等于原实际入队时间）或反向修改均返回 TASK_NOTIFICATION_CONFLICT。相同操作号和幂等键重放沿用操作回执响应，而非再次返回通知对象。GET /api/core/v1/operations/{operation_id} 的 result_ref 对通知返回服务端校验的 execution_id；Portal 按该编号 GET 通知并核对 notification_id 后，通过原 PUT /operations/{operation_id}/acknowledgement 的 OBJECT_VERIFIED 完成确认，释放写入门禁。UNKNOWN 先查询该操作回执，不生成新键重发。

接收对象使用受信管理配置的 TaskNotificationRecipientBinding，员工请求不能提交任意飞书用户、群编号或自由消息正文。绑定包含员工、品牌、应用、飞书应用和个人或群身份，发送前重新校验。消息正文优先采用已保存的执行显示名，没有显示名时使用原任务标识；已保存通知正文不追溯改写。

ACCEPTED 表示飞书返回有效消息编号。REJECTED 表示明确拒绝，UNKNOWN 表示结果待核对，SUPPRESSED 表示发送前资格失效，CANCELLED 表示已取消。仅消息端点从未被调用的情况恢复为 PENDING，并延后扫描。UNKNOWN 不自动重发。接口不返回 provider_id 或应用密钥。

GET `/api/core/v1/me/executions/{execution_id}/notifications/history` 仅向仍有任务查看及执行权限的本人返回逐条 items，含通知编号、触发类型、接收人姓名、状态、版本、更新时间和可用的消息编号。POST 同级 /retry 提交 notification_id 和 expected_revision。只有无消息编号的 REJECTED 可以重新排队，需重新核权并核对原绑定，操作类型 task-notification.retry。UNKNOWN 只核对原认领对应的可信回执，缺少证据时保留待确认。任务结果待确认与飞书发送结果待确认分别记录。

## 员工执行显示名

GET、PUT /api/core/v1/me/executions/{execution_id}/display-name 仅限 ACTIVE 员工本人，服务端复核该执行当前品牌、模块、应用的 view 和 execute 权限；超级管理员也不能借此改写他人的执行。PUT 正文只接受 display_name 字符串，拒绝控制字符，去除首尾空白后须为 1–90 个 Unicode 字符。GET 在尚无名称时返回 RESOURCE_NOT_FOUND，不创建任何记录。成功响应为 execution_id、display_name、revision、updated_at。

显示名在独立 0024 表中持久保存，初次 revision=1；相同名称换操作键不改版本及时间，名称改变时仅元数据 revision 加一，不改变 Execution.Revision、状态、租约或冻结 Envelope。PUT 沿用 Idempotency-Key，启用回执时要求 Operation-Id；相同操作重放返回原回执，改变同键请求返回冲突。operation_type 为 execution.display-name.update，result_ref.type 为 execution-display-name，id 为 execution_id，revision 为名称版本。读回本人显示名并核对引用后，以原 OBJECT_VERIFIED 确认释放员工写入门禁。撤权后不再返回对象引用，也不能使用 OBJECT_VERIFIED。

员工执行列表、详情增加可选 display_name，列表搜索包含该名称；没有 0024 的旧库维持原读取字段。新名称写入要求先显式迁移。显示名写入不会创建执行、派发任务或启用 Functions，不提供通用业务审批能力。

## 独立基础平台合成验收应用

完整候选契约见 [PLATFORM_VALIDATION.md](PLATFORM_VALIDATION.md)。固定 `platform-validation` / `ops-platform-validation`，仅获批上海 SIT 范围启用，默认不开执行。创建及可选通知原子登记，使用既有回执、租约、事件和员工权限。任务响应明确 `synthetic_acceptance=true`，不代表任何品牌业务完成；历史 P1–P4 门禁保持。

<a id="rapido-platform"></a>
## RAPIDO 常规促销（中台候选，未部署）

`GET /api/core/v1/applications?brand_id=842552234f8c9496f6c55ba2359ae221` 在已登记 RAPIDO 试点范围内为启用且可见的 `P3/p3-rapido-promotion` 和 `P4/p4-rapido-review` 返回可选字段 `promotion_platform:true`。该标记只表示支持此流程。服务端每次按本人、品牌、模块和应用核验权限，不增加授权。

专用工作区仅限已登记的 Functions，使用 `POST /api/core/v1/service-task-workspaces/P4/p4-rapido-review/842552234f8c9496f6c55ba2359ae221/rapido-promotions/{operation}`。正文带从员工会话取得的 `employee_id`。固定店铺为 `sit-rapido-review`，原模拟接口仍限合成测试。

| 操作 | 范围与约束 |
| --- | --- |
| `stored`、`catalog` | 按 `module` 核验 P3 或 P4 查看权，读已存目录。发起新读取或执行未完成的插件任务还须有执行权 |
| `current`、`history`、`template` | P3 查看权，按 `rule_id` 取当前或指定版本、版本列表、模板所需的场次信息 |
| `open`、`preview`、`confirm` | P3 查看和执行权。开启预览时替换该场旧草稿，签发绑定本次目录的 30 分钟票据。确认核对版本和摘要，同版同摘要返回原确认记录 |
| `capture`、`reports` | P4 查看和执行权发起取数，锁定本人该场最新确认版，缺标准记为 0。查看权可读已完成报告 |
| `task`、`claim`、`complete`、`fail` | 按任务查本人及原模块权限。读取任务有效期 150 秒，领取一次，回传须匹配 `claim_id`。过期、重复提交、迟到的旧目录或取数中换版返回 409 |

审计动作以 `p3.rapido.promotion.` 或 `p4.rapido.promotion.` 开头，记录 `request`、`claim`、`complete`、`fail` 或 P3 的 `confirm`。`fail` 的审计成功仅表示已记录失败原因。复查结论由 P4 提供。

## Chrome 扩展登记与授权

- 本人确认后返回 client 及已选择的 scheduled_reviews。仅本人新确认的 Chrome 长期登记可在原网页自然到期后继续连接，有效期从批准起 30 天。主动退出撤销本人所有长期登记，包括临时关闭设备功能期间的退出。解绑只影响原资源及代次。
- POST `/api/core/v1/device-bindings/refresh` 只接受 JSON 字段 refresh_token。长期登记密钥只用于续期和核对解除结果。响应 device_bearer 与 expires_at 最长 15 分钟。兑换和续期响应头 X-Device-Time 提供服务端时间，避免电脑时钟偏差影响判断。
- POST `/api/core/v1/automation/resources/{resource_id}/device-revocation` 使用原设备短凭据和 resource_generation。回包丢失后仅用 POST `/api/core/v1/device-bindings/revocation-status` 提交原 registration_token 读取 revoked，不自动重发解除。
- GET `/api/core/v1/me/device-bindings?client=chrome` 核实本人的有效扩展登记。无参数的接单列表仍要求有效接单状态。普通登记不能用于定时领取。
- BAPE 核价使用 `GET /api/core/v1/me/device-bindings?brand_id=b3fcfcc319ba669fae2a92780cc62601&application_id=p4-bape-price-verification`，可同时传 `client=chrome`。仅返回本人在线且声明可接 BAPE 核价的 Chrome。Windows 仍走无参数列表及原 `bape_ready` 预检。
- Chrome 的 review-starts 轮询提交 `code_challenge`，声明 `chrome_bape_price:true`、`chrome_rapido_coupon:true` 或两者。按本人当前权限逐项筛选，`pickup_only` 可指定其中一项接单。仅登记 BAPE 时，同时声明两项但只询问优惠券仍返回 `{"available":false}`，不刷新就绪记录或改派原单。停收发送 `{"enabled":false}`。首次确认、兑换和领取要求最近 60 秒的就绪记录及有效心跳。
- BAPE 仅限店 22 的 `price_review`，创建时须已由本人确认导出，工作区中的 `export_confirmed:true` 不可追加或撤换。只向本人逐单指定的 Chrome 派发，返回原品牌、应用、任务、执行编号和 `chrome_bape_price:true`。
- RAPIDO 优惠券最终事件已送达但响应丢失、临时授权已过期时，原设备可在轮询端点单独提交 `chrome_rapido_coupon_status:true`、`code_challenge`、`task_id`、`execution_id`。只读核实原单、绑定、结案、最新人工归档和账号释放。仅接受 `EXECUTION_COMPLETED`，不重新派单。
- RAPIDO 优惠券候选用 `GET /api/core/v1/me/device-bindings?brand_id=842552234f8c9496f6c55ba2359ae221&application_id=p4-rapido-review&client=chrome` 查本人就绪浏览器。仅接受原店铺 `coupon` 立即任务，须有 `view`、`execute` 和 `file.upload`。逐单指定时仅传 `chrome_rapido_coupon:true` 这一项能力，不带预约时间。结束前核对原设备、租约、逐券复核、最新归档与停止回执。定时及其他操作沿用原流程。常规促销读取独立于此设备派单接口。
- 本人逐单 POST my-review-starts 除原六个标识外须传与任务对应的一项 Chrome 声明。定时单另传 `scheduled_reviews:true` 和原时间 `due_at`（RFC3339），成功原样返回。GET `/api/core/v1/automation/my-review-starts/{execution_id}` 可查本人任务的 start_status。只有 MANUAL 响应中对应能力为 true 才可选择 Chrome。附带 `binding_id` 与 `resource_generation` 可读回同设备原授权，未找到返回 404，设备不符返回 409。
- 兑换和领取沿用原受控设备流程。已授权的 Chrome 租约在 lease-checks 额外返回对应的能力字段、原 `binding_id` 和正整数 `binding_generation`。登记停止凭据与释放时均核对原执行、设备、在用租约、停止摘要、核价结果及归档回执。BAPE 已开始导出时不能改报未导出。确认尚未开始时，先以 `failure=BAPE_NO_EXPORT` 登记同单停采证明，再从 RUNNING 直接报 `FAILED`、`error_code=BAPE_NO_EXPORT`、`result_ref=null`。正常核价经 UPLOAD_PENDING、VALIDATING 再报 EXECUTION_COMPLETED。以 `closure_state=RECEIVED` 和 `lease_current=false` 同时成立核实释放。
- 若 Chrome BAPE 已登记意图但已确认未发出请求，须保留原 `_chrome_bape_binding`、`bape_export_started`、意图与库存摘要、提交和登记时间。仅当 `bape_submitted_after`、`bape_intent_registered_at` 各自已过去超过 120 秒，且没有上传、采集、结果或输出记录时，才允许用 P4 核实的同单签名证明走上述未导出流程。`bape_not_sent_intent_sha256` 须等于原 `bape_intent_sha256`，`bape_not_sent_proof`、`no_export_proof`、`_chrome_bape_stop` 及停采回执 `proof_sha256` 须相同。超时本身不能释放，缺少冻结时间的旧单也不能使用此特例。
- 仅限店 22 已确认导出的 Chrome BAPE 原单。P4 先核对原件、原意图、商家导出编号与文件摘要及停采证明，在原工作区固定 `_chrome_bape_rejection`。原意图首次登记快照时一并固定 `_chrome_bape_baseline`，其中 `ids` 可为空数组，`sha256` 绑定原意图摘要和有序编号列表。已登记内容不可改写，旧单不可补填。`INVENTORY_CHANGED` 要求该基线可核实、本次导出编号未在原列表出现、原快照和复查快照摘要不同，且从未上传。仅有处理记录不足以认定拒收，`CAPTURE_REJECTED` 须在提交停采证明前已记录同一文件的明确拒收，复查快照字段为空串。两者都不得有结果、输出文件或未导出证明。P4 以 `failure=BAPE_EXPORT_REJECTED` 签收同一任务、执行、资源、租约及围栏的停止摘要。原设备从 RUNNING 回报 `FAILED` 且 `error_code=BAPE_EXPORT_REJECTED`、`result_ref=null`，Core 再次核实全部依据后才释放店铺。结果未知、仅超时、处理中或仅有插件声明时继续保留原单，不按未导出处理。
- 已领取的 Chrome BAPE 原单超时后，原登记设备可用原设备凭据 POST `/api/core/v1/automation/resources/{resource_id}/review-starts`。请求仅含 `chrome_bape_status:true`、原 `code_challenge`、`task_id`、`execution_id`。只读查询不会续租、更新就绪记录或领取新单。Core 核对本人、设备代数、原授权、店 22、终态事件与停止回执，且原租约时间已过、账号占用已释放，才返回 200。回执包括 `chrome_bape_price:true`、`brand_id`、`application_id`、`task_id`、`execution_id`、`binding_id`、`resource_generation`、`closure_state:RECEIVED`、`lease_current:false`。另有 `status:EXECUTION_COMPLETED` 与 `error_code:null`，或 `status:FAILED` 与 `error_code:BAPE_NO_EXPORT` 或 `error_code:BAPE_EXPORT_REJECTED`。其他响应或字段不匹配均须保留本地占用。
- 同店其他设备后续领取过任务时，只有店铺当前空闲、后续每个领取序号均可核实已签收并释放，才能再次读回原单终态。查询只返回原单的回执，不会改变任何任务状态。
- Chrome BAPE 的 `GET /api/core/v1/automation/my-review-executions/{task_id}` 依旧传 `brand_id` 和 `application_id`。核对原执行、停采、结果与归档后才返回 `closure_state=RECEIVED`、`result_ref`、`result_sha256`、`output_file_id` 和 `output_sha256`。已确认导出后失败的原单，复核停止、原件和释放回执后只返回失败状态、签收状态、错误码、经核实的两种固定原因之一（`bape_rejection_reason`）与空结果引用，不产生核价报告。管理端和通知采用同一核验条件，未闭环时不展示核价结论。历史 Windows 任务按原规则读回。
- P4 店 22 核价任务通过原 service-file-uploads 接口归档。Chrome BAPE 的全部原表和报告仅限任务本人按当前权限和文件授权访问，不得用作普通上传的 `previous_file_id`。仅此任务受控服务的 `result` 文件 `bape-verification.zip` 上限为 128 MiB，超出普通限制时另核对反向归档回执及文件完整性。历史 Windows 订单按原规则访问。原表、私有证据分片、员工上传和其他应用的限制不变。
- 登记本身不延长任何旧任务。定时任务须逐单确认 scheduled_reviews，按原设备、员工、任务、来源和执行编号核验。首次领取不得晚于计划时间后 30 分钟，截止时刻不再允许开始。已开始的执行按原租约核实，不能重放。

## 基础员工设备绑定候选

`employee_device_bindings` 默认 false；仅固定上海 SIT origin、HA sit 配置及操作回执开启时允许启用，不自动启动任何业务 Functions。仅本机候选，未部署验收。

- `POST /api/core/v1/me/device-bindings/approvals`：真实 UAC 会话和 CSRF；仅当前已存在、ACTIVE 且身份 BOUND 的员工本人。原请求为 `{code_challenge, device_name}`，新扩展另传 `client: chrome`、必填的 `expected_employee_id` 和可选的 `scheduled_reviews: true`。员工编号来自打开确认页时的登录状态，仅用于核对。缺失或与当前本人不符时在回执和登记前返回 403 PERMISSION_DENIED，登记归属始终由当前登录确定；challenge 是32字节 SHA256 的43字符无填充 base64url，设备名1–80字符且不能含控制或格式字符。拒绝客户端指定登记归属、品牌、应用或回调地址。使用现有 `Operation-Id`、`Idempotency-Key` 回执契约，成功200。返回 binding_id、employee_id、device_name、resource_id、resource_generation、approved_at、redeem_by、expires_at、revision、revoked、redeemed，不返回挑战或凭据。
- `GET /api/core/v1/me/device-bindings/{binding_id}`：仅 ACTIVE、BOUND 本人读取上述元数据，配置关闭后仍可读历史。回执 result_ref.type 为 employee-device-binding；按此读回核实后用现有 OBJECT_VERIFIED 确认。
- `POST /api/core/v1/device-bindings/redeem`：正文 `{binding_id?:string, code_verifier, runtime_version, client?:chrome, scheduled_reviews?:boolean}`，无需浏览器Cookie。省略 binding_id 时按证明的唯一 SHA256 challenge 找批准；未批准统一404 DEVICE_BINDING_NOT_READY，不创建资源。runtime_version 为数字三段版本。首次兑换须在批准后5分钟及真实会话有效期内；成功200，恰返回 device_bearer、resource_id、resource_generation、employee_id、expires_at、origin。原证明和版本重复兑换恢复同一资源和同一凭据；恢复不会延长设备有效期，过批准期只允许已兑换者恢复。

设备凭据使用独立 opsd. 前缀及既有 HA 签名密钥进行用途隔离，数据库仅存摘要。设备身份只可使用下述受限轮询及 `GET /api/core/v1/automation/resources/{resource_id}` 与 `POST /api/core/v1/automation/resources/{resource_id}/heartbeats`，只能访问本人绑定的同一ID、世代、版本及两项能力集合 device.heartbeat/device.status。GET 沿用资源8字段；心跳正文为 resource_generation、expected_revision、event_id、runtime_version、observed_at，返回 resource_id、resource_generation、revision、state、received_at。

每次请求重验 ACTIVE、BOUND、未撤销且未过期的绑定、原真实登录会话及资源；平台退出即失效。直接领取、事件、租约、员工及其他 API 全部拒绝；P1–P4 原编译门禁保持。关闭配置后批准/兑换返回503，设备认证拒绝，历史元数据与回执仍可读，不删除记录。未知写入先核对原回执，不换键重试。


## 管理中心平台数据字典

`GET /api/core/v1/admin/platform-dictionary?platform=tencent-youshu&dataset=&version=` 仅供有效超级管理员读取。未认证返回401 `UNAUTHENTICATED`，普通员工及其他非有效超级管理员返回403 `PERMISSION_DENIED`；每次请求重核现有身份与权限。接口不依赖P1、Functions、品牌或店铺绑定，不查询业务数据，没有HTTP写接口。

`platform`必填，只允许`tencent-youshu`。`dataset`是本目录候选入口ID，不是厂商查询数据集；省略或空值读取全部候选。`version`省略或空值读取按版本名倒序排列的最新嵌入版本，显式传入时只读该版本，不回退。两个可选参数均接受字母、数字、点、下划线或连字符组成的标识（首字符为字母或数字，最长128字符）。未知参数、重复参数（包括重复空值）、非法标识或不能解析的查询返回400 `VALIDATION_ERROR`。未知版本返回404 `PLATFORM_DICTIONARY_VERSION_NOT_FOUND`，未知候选入口返回404 `PLATFORM_DICTIONARY_DATASET_NOT_FOUND`；先核版本，再核入口。身份或授权依赖不可用沿用503错误。

响应顶层始终包含`schema_version/platform_id/platform_name/catalog_version/catalog_sha256/status/scope/baseline_source_id/assessment_source_id/coverage/sources/definitions/conventions/datasets/versions`。当前`schema_version=2`；`scope=current_authorized_visible_scope`；`status=evidence_and_gaps_verified`仅表示资料证据与明确缺口已核实，不表示全平台字段、全部定义口径或来源公共标准全部确认。`versions`只列实际保留且通过摘要校验的嵌入版本。未发布旧十项及空样例已退出默认目录，只归档在`platform-dictionary-unpublished/`，不作为已发布历史版本提供读取兼容。

`catalog_sha256`为完整版本原始UTF-8 JSON全部字节（包括末尾换行）的SHA-256。按`dataset`筛选仅减少`datasets`数组；版本、摘要、来源、定义、公告口径及`coverage`仍描述整个版本。`coverage`分别统计候选入口、UI出现位置、有名/空名配置出现及完整配置范围，不能相加当唯一字段数；`unique_field_count=null`、`platform_complete=false`。当前资料包含28个候选、399个UI位置、310处有名及6处空名配置出现；只取得7条完整配置响应，另21个候选完整配置未核，两份未配置数据源的入口明确保留缺口，不推断无字段。

每个`datasets`项保留入口ID、名称、导航、非秘密页面定位、来源标准性、配置完整状态、覆盖与缺口，以及相互独立的`ui_fields/model_fields/unnamed_configuration_entries/widgets`。`ui_fields`是逐位置实见标签与界面角色，不带未绑定的模型标识；原表头、角色待核、同名不同位置均保留。`model_fields`只表示有名配置出现，模型字段ID、组件字段ID及原始类型码不代表物理列、数据库类型或取数API键；后几项本轮保持null。空名配置单列而不编名字。`widgets`保留父子关系；未能确定的UI父图保留多个候选，不因同名强配。

UI和模型条目的`attributes`保存定义、单位、粒度、更新频率及来源公式文字；未知属性为null，`verified_attributes`只列已确认的属性。`semantic_status`区分`unknown/related_reference/document_matched/configuration_label_explicit`；相关文档仅由`reference_only`关系引用，不等于已应用定义。`definitions`保存来源原文及定位、警示；`conventions`独立保存交易公告中的两条概念事实，限定为交易概念，不自动回填全部同名字段，也不执行公式或SQL。

`sources`保留来源种类、证据文件名、SHA-256、核实日期、已核官方域名/路径及必要非秘密定位；`source_pointer`定位该证据内的原始出现位置。核实日期不等于厂商发布日期，来源文件摘要不等于整个目录摘要。版本存储、生成与维护方式见[资料存储说明](PLATFORM_DICTIONARY.md)。本契约与接口专项只证明后端行为，不替代Portal或真实SIT验收。
2026-12-11资料v2追加可选`datasets[].export_fields`及`coverage.export_column_occurrences`：仅表示用户提供导出表的列名、顺序、分组与来源摘要，独立于`ui_fields`和`model_fields`，不作为已核模型、物理列、接口键或统计定义。来源种类`provided_export_schema`不声明官方域名；只保存脱离业务行的表结构证据。字段角色固定`export_column`，属性与口径保持未知。原v1省略新增可选属性，内容摘要不变；默认读取最新已发布版本，显式旧版本仍可读。

资料v3另保留可选`datasets[].report_notes`：来自本报表配置的原文说明、原组件ID、来源位置与原文冲突警示，独立于官方文档定义，不自动回填到同名字段。导出列的`parent_candidates`仅可为空，或整个导出集合共同指向一个已核后台组件；关联成立前须核该组件所有模型字段与导出列总数相同且逐位置名称相同。局部、混合、错序或同名错表关联均拒绝；关联只证明表结构，不证明物理列或统计口径。原v1/v2缺少新属性仍可读取。

## AF/HCO准备状态与派发

AF/HCO新准备流程可先保存原件、创建草稿工作区并建立本人绑定；这些动作不代表可以执行。立即派发、排期及后续执行准入同时核对工作区摘要和私有`payload.task`的`preparation_state`：各自缺少字段时保留旧任务兼容，存在字段时必须为准确的`FROZEN`；显式null、`DRAFT`及其他值均拒绝。摘要和私有任务必须分别满足条件，不能仅凭原件已归档或其中一侧冻结放行。现有身份、权限、范围、绑定和执行校验继续生效。

AF/HCO员工及管理员任务列表、详情不展示摘要明确为`DRAFT`的准备任务，分页继续扫描后续合法条目；不读取或公开私有payload。原三品牌投影、统计及已批准来源不因该准备流程改变。此处定义候选行为，不表示SIT或真实店铺性能已经验收。

## 已登记工作区的服务端执行候选

本节只接公共任务生命周期，不运行品牌算法，不登记员工机或服务器资源，不增加权限配置、凭据、能力或数据表。默认历史业务拒绝保持。采集型三品牌沿原 `POST /automation/my-review-executions`、`POST /automation/my-review-schedules`、排期列表与取消接口；仅增加既有三品牌精确登记范围的准入、列表和到期过滤，原AF/HCO及碧柔路径不变。创建业务任务和上传原表不等于执行；由既有业务确认入口选择立即派发或排期后，才取得真实 execution_id。

离线Columbia只接受原操作 `fixed-price`、`legacy`、`fixed-price-custom`、`membership`、`direct`。基地址为 `/api/core/v1/service-task-workspaces/P4/{application_id}/{brand_id}`，使用原精确工作区 bearer；不接受请求自报员工身份或扩大到其他范围。每次操作及幂等读回均重新核验当前工作区、原绑定所有者、execute/file.upload、原表服务归档回执及完整范围/原表摘要。原绑定到期、撤销或授权取消不因之前取得执行编号而失效。

- `POST {base}/tasks/{task_id}/execution`：必填 `Idempotency-Key`，JSON为 `{expected_revision,due_at?}`。202返回 `{execution_id,task_id,source_application,dispatch_state,revision,workspace_revision,lease_id,fencing_token,lease_expires_at,result_ref,error_code,schedule_id?}`。同事务沿原workspace revision做一次CAS预留、绑定唯一execution；消费者用返回的workspace_revision继续原CAS保存。立即执行为QUEUED，未来排期为SCHEDULED；同key同body重放返回原回执，不创建第二个执行，不绕过工作区现有排期预留。
- `GET {base}/tasks/{task_id}/execution`：读回当前执行及可选schedule_id；未创建执行404。也可沿原员工 `GET /automation/my-review-executions/{task_id}?brand_id=...&application_id=...` 取得真实编号，再分别调用原显示名与提醒接口，不要求新增原子提交。
- `POST {base}/execution-claims`：必填 `Idempotency-Key`，body为空对象。200返回 `{execution:null}` 或 `{execution:{上述执行回执}}`。只领取已到期且仍有效的QUEUED执行；空poll不写永久幂等记录。丢失非空回执时用同key恢复同lease；新poll换新key。以数据库状态/修订号CAS保证两个Core副本不能把同执行交给两次计算。
- `POST {base}/tasks/{task_id}/execution/reports`：必填 `Idempotency-Key`，body为 `{execution_id,expected_revision,lease_id,fencing_token,status,result_ref?,error_code?}`。status只接受EXECUTION_COMPLETED或FAILED；成功回报需未过期的同租约、同fence和revision。完成的业务FAIL仍是EXECUTION_COMPLETED，原业务outcome保留FAIL；不完整结果报FAILED及REVIEW_RESULT_INCOMPLETE，省略result_ref，原workspace业务UNKNOWN不改成完整成功。

`result_ref`是同任务原报告的Core FileRecord.file_id，不是本地路径、operation_id或result JSON摘要。EXECUTION_COMPLETED还需p4-review-v2中的完整FUNCTIONS结果、顶层/结果原表和采集摘要一致、合法NOT_REQUIRED事实、两阶段真实FileRecord归属，以及payload.archive.output的单个result角色服务归档回执，其operation_id/file_id/name/size/sha256均匹配。result_sha256继续指业务结果JSON摘要，与报告字节摘要分开。

真实执行复用Execution.Kind=SERVER_WORKER，SourceApplication=ops-p4-review，ResourceID为空，无浏览器关闭证明；租约使用现LeaseSeconds并受执行/绑定有效期约束。本轮不增加续租接口。原到期循环把尚未领取的过期执行置EXPIRED，已领取租约过期置OUTCOME_UNKNOWN，不重新排队；已知回报重放仍受当前所有者授权检查。未登记/未开放503，范围或当前授权拒绝401/403，任务不存在404，CAS/不同幂等内容/绑定冲突/租约或未核实结果409，无效输入422。这里只定义本地候选契约，不代表SIT真实业务已验收。

## 已登记复查监控（p4-review-v2）

### Rituals 上新价格复查（开发候选）

基础版仅在 `workspace_scopes`、`review_pilots` 及 `portable_review_closure_scopes` 同时登记 P4 的 `6fda585d42e1e842fcdc26a34888c3be` / `rituals-price-audit`，且独立工作区凭据与便携会话有效时启用。仅有历史 PDF 工作区不能派发。当前员工同时具备 `view`、`execute` 和 `file.upload` 权限时，`GET /api/core/v1/me/workbench-task-entry` 返回 `RITUALS_REVIEW` / `AVAILABLE`。未修改默认登记、存量五品牌范围或数据库结构。

上海 SIT 基础版沿用有时效的续登记入口。六范围目标须在原五范围之后追加 Rituals，使用 `bee-rituals-workspace` 对应的 `OPS_CORE_TASK_WORKSPACE_RITUALS_SECRET_SHA256`，且只接受原五范围的精确前驱或已登记的同一目标。既有两范围与五范围之间的变更保留，不允许由两范围直接切换到六范围。

复用 `ops-p4-review` 的单次员工机执行、领取、租约及回执。任务号为 32 位小写十六进制，店铺范围标识为 `sit-rituals-review`，工具和操作为 `rituals` 和 `price`。派发前核对 Functions 确认摘要、派发时间和唯一原件 `confirmed-standard.json` 的归档回执。PDF 分片沿用专属私有归档，设备不提供核价结论。此范围不开放定时任务。

员工读取 `GET /api/core/v1/automation/my-review-executions/{task_id}` 时，Rituals 仅在实际执行为 `EXECUTION_COMPLETED` 且停止证明、归档结果文件均已核实时返回 `closure_state=RECEIVED`、`result_ref`（任务号）、`result_sha256`、`output_file_id` 和 `output_sha256`。绑定过期后仅允许仍具有查看和执行权限的原员工读取同一范围、未撤销且已核实完成的回执，不续期，不授权写入。

管理中心沿用下述接口。Rituals 额外要求同一执行的停止证明与结果摘要、归档文件一致，且原件和结果包均已核实。执行中、执行结果未知或归档待确认时保留处理记录，不展示最终核价结论。采集完整时，服务端结果 `complete=true` 才可给出 PASS。已有确证错价的任务保留 FAIL，即使其他款号仍待核实。没有确证错价且 `complete=false`、结果摘要齐全时可给出 INCOMPLETE。未绑定、采集不完整或缺少可信结果时保留 UNKNOWN。Rituals 的 `outcomes` 增加独立的 INCOMPLETE 计数，该类计入已出结果数和异常任务数，按任务去重。归档和实测耗时分别核对。

### 公共读取规则

同一管理中心列表和详情 URL 的 `application_id=p4-anf-hco-review` 精确分支保留既有 AF/HCO v1 只读契约；员工仍可通过 `GET /me/review-collections`、`GET /me/review-collections/{task_id}` 读取自己的 AF/HCO 任务，管理端仍须超级管理员及当前范围权限。AF/HCO 返回原 `source/items/next_cursor`、`review_outcome`、v1 `collection/review_result` 及最多16KiB的 `review_input`，沿用原有结果来源，其他采集应用的输入与统计均与 AF/HCO 隔离。两种管理端响应由 OpenAPI `oneOf` 表达，缺失或无效事实沿各自原契约保持未知。

员工 AF/HCO 单笔详情在待领取、已排期时返回只读 `start_status`。Core 根据已绑定执行、本人权限、设备登记、会话有效期和店铺锁核实，忽略业务摘要中的同名字段。仅 `QUEUED` 且 `MANUAL` 可提示手动启动。`AUTO` 为已自动登记，`AUTHORIZED` 为已授权本机，`STORE_BUSY` 为已授权但同店占用，`EXPIRED` 为已过期，`UNAVAILABLE` 为无法核实。自动授权过期不恢复手动入口，状态读取不授权、不领取、不释放占用。领取已发生而业务摘要仍待领取时，详情优先显示 Core 已核实的领取与执行进度。列表和管理端不新增授权查询。

管理中心只读接口：`GET /admin/review-collections`、`GET /admin/review-collections/summary`、`GET /admin/review-collections/{task_id}`，均使用 `/api/core/v1` 前缀。复用当前有效员工身份、超级管理员校验和目标品牌应用的 `view` 权限；不增加权限、表或数据写入口。只读取显式工作区授权及对应精确登记的范围：原三品牌 ReviewPilots、既有 RapidoCollection、Columbia 专属 P4 WorkspaceScope 或上述 Rituals 完整登记；不以品牌名或应用名猜品牌范围。

三个接口必填 `brand_id`、`application_id`；可选 `employee_id`、`state`、`operation`、`from`、`to`。日期为上海时区 `YYYY-MM-DD`，按任务 `created_at` 过滤，`to` 包含整日；缺少可信日期的条目不进入日期过滤结果。列表另支持 `limit=1..100`（默认20）、`cursor`；游标为现有签名、五分钟有效、一次性管理游标，绑定管理员和完整过滤条件，按 `task_id` 降序翻页。详情和统计拒绝分页参数、重复或空参数及未知参数。

列表返回 `{source_state,items,next_cursor}`。条目含 `task_id/employee_id/brand_id/application_id/revision`、`source_state`、`binding_state`（`NOT_BOUND/BOUND/REVOKED/CONFLICT`）、`state/operation/shop_id/tool/created_at/updated_at`、`collection`、`review_result`、`outcome`、`file_archive`、`timing.executionMs/deliveryMs`、`executionFinishedAt/deliveryFinishedAt`。缺少计数或时间事实返回 null；`source_state=UNKNOWN` 表示摘要缺失、格式或身份不可信。工作区真实键及员工键必须一致；绑定存在时核验完整范围、员工、撤销状态及实际执行归属；过期不抹掉可读历史。未绑定草稿计入任务总量，但结论固定 UNKNOWN。

公开摘要版本为 `summary_version="p4-review-v2"`。`identity` 包含 `task_id,employee_id,brand_id,application_id,shop_id,tool,operation`；`collection={state,complete,recordCount,fileCount}`；`review_result={producer,complete,outcome,result_sha256,standard_sha256,capture_sha256}`。只有已鉴权专属工作区、有效匹配绑定、`producer=FUNCTIONS`、完整服务端结果、真实非空 SHA256 及顶层和结果中的标准/采集摘要一致才认可结果。producer 字符串本身不是鉴权。通常要求采集 COMPLETE；Columbia 的 fixed-price/legacy/fixed-price-custom/membership/direct 历史运算允许 NOT_REQUIRED（计数及complete为null）。业务结论、任务状态、归档状态分别展示。未测耗时返回 null，不推算节省工时。 Rapido 优惠券的 collection 可选保留 identity_source="COLLECTOR_OBSERVED"、context_kind="MERCHANT_GLOBAL"、coupon_shop_scope="UNKNOWN"、coupon_brand_scope="UNKNOWN"；仅接受这些精确枚举，缺失或其他值不输出为已核事实。商家全局券范围与原算法 PASS/FAIL 并列保留，不表示店铺或品牌已独立核验；不传商家主体、原始 URL、选择器、预期店铺或客户记录。

统计独立遍历全部匹配任务，返回 `source_state,total,states,outcomes:{PASS,FAIL,UNKNOWN},result_count,collection_complete,collection_incomplete,collection_unknown,archive_verified,archive_pending,archive_unknown,exception_count`，不受当前页影响。异常按已发布完整结果的 FAIL/UNKNOWN、Rituals 已核实的 INCOMPLETE 结论或任务、采集的 FAILED/INCOMPLETE/AUTH_EXPIRED 计数，同任务最多一次。尚未计算的草稿不当成异常。无数据为 NO_DATA；未登记/未接通为 NOT_CONNECTED，数值及分布为 null；读取失败或超时503，不返回部分总数。归档 VERIFIED 另须各阶段文件ID、摘要、任务、品牌应用模块和创建人均匹配现有 FileRecord；仅证明归档元数据匹配，不代表现场重新下载校验字节；完全缺少归档事实计入 archive_unknown，不冒充待归档。

详情增加 `trace={coverage:"CONFIRMED_ONLINE_LINKS_ONLY",operation_receipts,audit_events}`，各部分含 `source_state,items,truncated`，最多20条。仅沿精确任务/已核绑定执行/完整 FileRecord 归属关联在线记录；普通上传回执需存在真实文件引用，服务端归档不倒推不存在的操作ID。返回ID、类型/动作、状态和时间；不读取私有payload，不返回原始审计详情、存储路径、凭据或原始错误。未证明关联为 NOT_CONNECTED，表/查询/结构失败为 UNAVAILABLE，空数组不表示接通。以上仅定义候选源码契约，本地合成测试不代表 SIT 或真实店铺验收。


### AF/HCO 和 BAPE 原员工机单次任务后台启动（开发候选）

- GET `/api/core/v1/me/device-bindings` 需要本人登录，返回 `items`，沿用单台设备元数据。只列出本人绑定、心跳有效且最近 30 秒轮询过的电脑，过期时间取本人当前登录和原设备授权的较早者。
- POST `/api/core/v1/automation/my-review-starts` 需要本人登录及 CSRF。创建确认后提交 `binding_id, resource_generation, brand_id, application_id, task_id, execution_id`。成功原样返回这六项，同执行同参数可安全重读，改设备或已有手动授权会冲突。仅接受已开放的 AF/HCO 本人复查或已完成本机预检的 BAPE 本人核价任务，定时须在两份登录有效期内。原始数据来源和指定执行一并冻结。
- POST `/api/core/v1/automation/resources/{resource_id}/review-starts` 仅本人绑定设备凭据可用。发送 `{code_challenge}` 登记后台在线，仅返回 `{available:false}` 或 `{available:true,brand_id,application_id,task_id,execution_id}`。发送 `{enabled:false}` 停止显示在线，未兑换的授权暂停兑换。只有调度已入队的任务可领取。证明有效三分钟，丢失应答使用原证明重试，超时未兑换可由同一设备换新证明。后续沿用原兑换及领取接口，重新检查本人登录、绑定、设备世代和执行范围。兑换重试仅恢复同一短期凭据。

### 原任务启动和占用核实（开发候选）

BAPE 本人绑定电脑须在最近 30 秒内报告 `pilot_auto=true` 与 `bape_ready=true`，才能选择自动执行。领取前再次核对设备、店铺、原表及授权。GET `/api/core/v1/automation/my-review-starts/{execution_id}` 返回本人 BAPE 任务与启动状态，只有确认 `MANUAL` 才提供手动启动。兑换后未领取且没有占用、租约、事件、近期心跳的任务，可在原批准窗口结束后由同一绑定重新取得接单证明。原凭据随之失效，原登录与任务有效期不延长。

GET `/api/core/v1/automation/review-recovery/{execution_id}?brand_id=…` 分别核对执行结果、原店占用、清理回执、电脑接单状态与处理权限。POST 同路径，提交 `brand_id, task_id, expected_revision, idempotency_key, action` 和本人防伪请求头。CANCEL 只取消未领取任务。UNLOCK 仅管理员可用，需要已核实的原电脑、原租约与占用版本、已到期租约以及服务端登记的 BAPE 未导出停止凭据。操作后读回原任务。超时、失联、商家结果不明或缺少凭据时不释放。

上海 SIT 的 BAPE 店铺 22 仅对已固定的原任务和原执行支持按导出时点核价。首次归档授权须已兑换并自然到期。Core 核实原机登记、执行租约均已自然失效，前三个事件和工作区保持原样，且没有上传、结果、通知或冻结写入。本人兼管理员使用新登录在原详情读到 `device_confirmation.phase=SNAPSHOT_REQUIRED` 后，沿用同一路径 POST、`action=ARCHIVE`、原机确认和 `idempotency_key=bape-snapshot-<execution_id>`。仅接受一次确认。状态只通过 GET 读回，确认后为 `ARCHIVING`，签收后为 `ARCHIVED`。新授权过期或证据不足时继续保留原单。

新授权单独保存并关联首次授权摘要。既有凭据、幂等回执和审计保留，旧凭据不可复用。仅新授权的 `lease-checks` 在 `archive_only=true` 基础上增加 `bape_export_snapshot=true`。原租约、任务绑定期限、执行号和前三个事件不变。P4 将 `result.export_snapshot` 随报告固定，包含 `export_id`、`exported_at`、`observed_at`、`on_sale_delta`、`sku_delta`、`changed_items_verified=false`、`catalog_products`、`catalog_skus`。Core 核对报告、停止证明和原执行的第 4 个事件后仅释放原店铺，不发送通知。该签收只表示本次原件核价完成，当前全店价格仍未确认。

管理列表的可选 `recovery` 区分自动收尾、人工操作和无记录。耗时仅统计有凭据的停止登记至实际释放区间，缺失值不计零。电脑尾号来自原绑定，临时会话无法确认原机时留空。
