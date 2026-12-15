# Core 与员工机通信契约（本地联调候选）

## 基础设备连接

基础连接自 0.2.0 阶段保留。当前版本见 [version.py](version.py)，实际分发见[进度记录](../docs/ADMIN-COVERAGE.md#progress)。

默认入口只调用固定上海SIT的设备批准、证明兑换、本人设备读取和心跳接口。批准由浏览器现有UAC会话及操作回执完成，客户端不接收浏览器Cookie或UAC凭据。公开URL只含挑战和设备名称；原证明和原版本在DPAPI中保留，失响应或重启继续原兑换，不重复登记。开启后台运行后，客户端还会向本人资源的 `review-starts` 提交单次挑战。等待期间每5秒查询一次，响应丢失时在3分钟内沿用同一挑战。关闭或停用时通知 Core 停止接收，若断网，设备可用状态也会在30秒后失效。只允许本人已在工作站确认且指定本机的 AF/HCO 任务，独立进程通过标准输入接收证明并兑换任务授权。外部链接仍须本人授权。设备凭据不提供下表的业务登记、领取、续租或报告权限。

GET返回resource_id、resource_kind、resource_generation、runtime_version、capabilities、state、revision、last_heartbeat_at；心跳正文沿用下表5项，结果必须对应本人资源及代次。客户端每次先读实际revision，心跳成功READY后才显示已连接；断线后核对服务器最新revision，版本变化要求本人重绑。基础协议已本机实现，真实SIT发布和验收尚未执行，不能据此声称已连接。

## 保留的历史业务执行联调资产

状态：业务执行未开放。共同事实源是 `backend/docs/execution-envelope.schema.json` 和 Core 现有 `/api/core/v1/automation` 实现。执行信封 `1.1-draft.1` 沿用当前Core结构；本次明确拒绝把云端合成验收任务改标成员工机任务。历史业务设备执行身份及租约须在各模块重新接入时独立确认，下表不能当作本次基础设备拥有的权限。

Core 保管员工身份、授权、任务与审计；员工机只保管设备连接、本地浏览器和执行环境。传输不包含浏览器 Cookie、密码或业务登录凭据。客户端不能把自身本地状态或模拟服务当作任务授权。

| 操作 | Core 已有路径及请求主要字段 | 成功响应主要字段 |
| --- | --- | --- |
| 登记 | POST `/automation/resources`：`enrollment_approval_ref`, `resource_kind`, `runtime_version`, `capabilities`, `idempotency_key` | 资源记录；真实设备信任和员工绑定过程待定 |
| 心跳 | POST `/automation/resources/{resource_id}/heartbeats`：`resource_generation`, `expected_revision`, `event_id`, `runtime_version`, `observed_at` | `resource_id`, `resource_generation`, `revision`, `state`, `received_at` |
| 领取 | POST `/automation/resources/{resource_id}/claims`：`resource_generation`, `expected_revision`, `idempotency_key` | `assignment`（允许 null）, `resource_revision`, `execution_revision`, `lease_expires_at` |
| 续租 | POST `/automation/executions/{execution_id}/lease-renewals`：`resource_id`, `resource_generation`, `lease_id`, `fencing_token`, `expected_revision`, `idempotency_key` | `execution_id`, `lease_id`, `fencing_token`, `revision`, `lease_expires_at` |
| 报告 | POST `/automation/executions/{execution_id}/events`：原 assignment 改为 `EXECUTION_REPORT` 并增加 `event_id`, `event_revision`, `status`, `progress`, `result_ref`, `error_code` | `receipt_id`, `event_id`, `duplicate`, `execution_revision`, `business_validation_required` |

路径均以前缀 `/api/core/v1` 开始。引用的输入和响应以 Core 当前代码为准；服务端逐次校验可信主体及员工归属。`payload_ref` 为不透明引用，不可携带脚本或 URL。领取空结果是正常情况。心跳不等于续租或授权；过期、撤销、未知结果及资源回收遵循 Core 策略，不自动重放可能产生副作用的任务。事件相同身份与内容重传必须保持同一 event_id；相同 ID 不同内容为冲突。网络请求结果未知时先读回或用同一幂等键协调，不生成新键盲目重做。

本地暂用的状态名 `WAITING_CONFIRMATION`、`COMPLETED`、`UNKNOWN` 是客户端内部原型，不能直接作为 Core 报告；Core 状态及合法流转由 `backend/internal/core/automation.go` 的 `armTransitions` 定义。模拟服务只为测试，不能声称实现真实认证、权限、租约或 Core 的全部语义。

未决项：真实SIT基础设备本人批准、下载后安装、断网及重启恢复实证；业务模块的设备执行审批、租期及回传仍未开放。基础连接本机验证不能替代这些真实环境证据。
