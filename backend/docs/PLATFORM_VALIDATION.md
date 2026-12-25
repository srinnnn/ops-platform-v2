# 独立基础平台验收应用

本模块是明确标识为合成验收的、无外部业务副作用的确定性 SHA-256 运算应用。它验证 Core 的员工鉴权、任务、排期、租约、围栏、事件、人工确认、回执和通知协议；不代表任何品牌业务执行成功，不连接 P1–P4 Functions、外部业务系统、员工客户端或浏览器。

默认 `platform_validation` 缺省，创建、确认和列表入口不注册，后台不启动。单任务历史读取始终保留，旧业务门禁不变。启用时必须设置 `mode=production`、`ha.deployment_environment=sit` 并保留操作回执。

环境变量 `OPS_CORE_SIT_PORTAL_HOST` 只填写 SIT 入口主机名，不带协议、端口或路径。`public_origin` 必须与 `https://` 加上该主机名完全一致。主机名缺失、格式非法或入口不匹配时，系统拒绝启用并返回 `PLATFORM_VALIDATION_CONFIGURATION_INVALID`，不会回退到默认域名。

配置字段为 `brand_id`、`employee_id`，开启通知时另需唯一的 `notification_recipient_id`。应用目录固定为 `platform-validation`，P1 仅作现有模块命名空间，逻辑来源为 `ops-platform-validation`；不伪装为 `ops-p1-data`。

固定范围不是业务授权替代物。每次读写均检查当前员工 ACTIVE、范围本人、品牌和应用活动及开通、已确认品牌/模块成员、当前 view 和 execute 授权，超级管理员也不能跳过员工授权。SIT 初始化必须单独固定新隔离品牌、应用、本人专用成员及授权清单，保留所有原品牌、账号、权限和历史任务。

## API

- `GET /api/core/v1/me/workbench-task-entry?brand_id=...&application_id=platform-validation`：只在本范围及员工权限满足时返回 `entry=PLATFORM_VALIDATION`、`reason=AVAILABLE`。其他原业务入口不因此开放。
- `POST /api/core/v1/me/platform-validation/tasks`：正文仅允许 `task_id`、`display_name`、可选 `run_at`、`require_confirmation` 和可选 `notification:{recipient_id,remind_at?}`。排期沿现有 Envelope 日期格式接受未来时间，不另加一小时限制；按数据库微秒精度规范化，执行有效期覆盖计划时间后的一天，无排期则从创建时起一天。服务端固定来源、员工、品牌、应用、资源和账户范围，不接收任意地址、脚本或真实业务参数。
- `GET /api/core/v1/me/platform-validation/tasks`：启用时仅当前范围本人可读，单次最多100条。`GET .../tasks/{execution_id}` 始终保留，按持久化员工、品牌、来源、应用、派生账户及完整 Envelope 严格核对，仅本人且当前 ACTIVE、view/execute 员工授权均满足可读；不依赖执行或发送配置，明确 `synthetic_acceptance=true`。
- `POST .../tasks/{execution_id}/confirmation`：仅同 scope 的当前 WAITING_FOR_USER 事件、资源、sender、租约和围栏均被持久证据核实时接收 `expected_revision`。请求版本不得早于真实 WAIT 事件回执的 execution_revision、不得晚于当前执行版本，续租本身不让已经看到 WAIT 的页面失效。审计分别保存 requested_revision 和 accepted_revision；实际接受版本与回执 ResultRevision/ACK 一致。不伪造资源事件，续租仅在剩余租约接近半个配置窗口时进行。

写入使用既有 Idempotency-Key、Operation-Id、CSRF 和操作回执协议。回执扩展必须与模块一起集成；缺任一受保护路由时模块拒绝注册/启动。历史任务单读与回执可在配置停用后按同一持久对象规则、原身份及当前员工权限核验；新创建、确认、列表及领取仍要求当前配置范围。未安装可选通知表时，历史 GET 返回 notification:null，不启动通知或读取发送凭据。

通知偏好与任务、排期、显示名和通知请求摘要在同一个受保护事务原子提交；不存在“任务已创建，再单独保存通知”的间隙，不嵌套 HTTP 或独立通知回执。任一步失败整笔无任务/偏好，沿原 NOT_APPLIED 回执处理；未请求通知则不保存偏好。GET 的 notification 为原 TaskNotification 投影或 null，immediate 依据原请求摘要核实；任务回执的读回证据绑定实际登记的偏好和请求摘要，偏好送达状态推进不影响创建结果核实，登记事实被删改则不得 OBJECT_VERIFIED。既有独立 notifications API 保持原契约。

## 调度与数据保全

只复用现有 executions、resources、account_locks、resource_events、review_schedules、execution_display_names 和审计/回执表，无新增表或迁移。固定资源由 Core 内部纯算法持有，不签发外部服务身份；scope 同时限制员工、品牌、应用、来源、账户和资源。领取的活动查询、候选查询和缓存重放均校验相同范围。历史队列和旧复查调度器不启动。

运算按原 claim、renew、report、close 状态机持久化。纯算法关闭证据只证明本模块无外部进程和业务副作用，不能用来确认浏览器或其他业务资源已清理。租约过期进入 UNKNOWN，不自动新建执行、重试或接管其他任务；进程恢复只沿原资源、执行、租约、围栏和事件继续。

通知继续使用独立飞书应用凭据引用、0022/0023、既有发送器及真实送达状态。公共通知扫描可同时处理已获授权的业务任务和本模块任务；每条发送前重查员工、业务权限与接收绑定，普通员工仅在已单独授权的应用内可按当前权限选择同事，其他情况仅限本人，超管接收对象按公共通知规则核验。本模块自身的创建和发送仍只能使用配置批准的本人个人绑定，禁止群、他人绑定和请求自由正文；本模块配置不会关闭其他已批准业务的通知，停用的验收品牌也不会因此恢复执行或通知权限。配置/凭据或迁移缺失仍真实拒绝，合成发送器测试不代表 SIT 飞书送达。

## 验证与回退边界

本机组件测试使用合成身份/数据，SQLite 与专用本机 PostgreSQL 16.15 分开记录。`OPS_A23_PG_TEST=1` 仅连接测试代码固定的本机专用容器 `127.0.0.1:19691/ops_validation_test`，为每项创建独立合成 schema 并在结束后清除；不接真实数据库。通知测试发送器完全在本机，不向飞书发信。

原 Core74/76 镜像和程序不修改。本机原制品实测证明它们可在19条账本下严格启动并保全新增验收行，但不能读回新来源任务及新回执对象，因此仅属于基础启动及数据保全兼容，不是新模块完整功能回退。模块停用回退应使用同版新程序的基础配置，关闭执行与发送，保留严格授权的历史单任务 GET 和回执核验。SIT 迁移、本人通知绑定、已有凭据注入、构建和部署均不由本模块本机测试自动完成。
