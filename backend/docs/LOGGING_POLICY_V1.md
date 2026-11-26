---
document_id: OPS_CORE_LOGGING_POLICY_V1
title: "Core 项目日志策略"
version: V1.0
status: REVIEW
created_at: 2026-11-10
updated_at: 2026-11-10
maintainer: "Core维护负责人待登记"
applications: ops-core
related_adrs: "ADR-019、ADR-020（APPROVED）"
---

# 项目日志策略

用户在M1确认：“没有，这个我们可以根据日志文档自定，他们就是抓取”。据此项目自行制定下列规范，不再要求额外运维批准项目字段/归档命名/时区/附加字段。本文为实施选择记录，不伪造运维签署，不授权生产部署。公司目录挂载与实际采集仍需真实环境证据。

| 项 | 选定策略 |
|---|---|
| PROJECT_NAME | ops-platform（项目选择，不冒称既有公司资产登记） |
| APP_NAME | ops-core |
| 环境 | 显式选择prod/sandbox/uat/sit；提供sit片段，生产必须prod，切换环境须同步archive_dir |
| 活动目录 | /service/logs/app/{ENV}/ops-platform/ops-core/ |
| 活动文件 | debug.log、info.log、warn.log、error.log；精确等级分别写入，prod禁DEBUG |
| 单文件阈值 | 104857600字节（100MiB），写入后严格小于阈值，包含UTF-8整行及换行 |
| 时间戳 | Asia/Shanghai，YYYY-MM-DD HH:mm:ss:SSS，无隐含主机时区；格式来自公司规范 |
| JSON | timestamp、level、project_name；启用受控event和request_id，不提供自由文本message/任意attrs；维护失败记录额外允许封闭字段operation、storage_key、error_code、failure_count、recovered_count，取值经白名单校验，不合法则整组丢弃 |
| 采集器字段 | 不写fields.*、app或unique_appname；采集端unique_appname仍按project_name + app要求映射，实际映射待验 |
| 归档 | /service/logs/archive/{ENV}/ops-platform/ops-core/，必须与活动目录同文件系统 |
| 归档名 | {level}.{YYYY-MM-DD}.{随机128位hex}.log；非覆盖原子重命名，不copytruncate/跨卷复制 |
| 保留目标 | 14天；由后续获准的外部日志维护流程执行，应用本期不自动删除，不声称已安装保留任务 |
| 双副本 | 每副本独立物理目标/持久挂载；可见目录相同也不能共写同一普通文件。OS目录锁只防误并写，不证明实际拓扑 |
| 故障 | 固定脱敏错误、停止后续日志写；原业务HTTP结果保留并触发有界服务停止。未完整/超限旧文件保留并拒绝启动，不自动修复 |

[正式形态片段](../config/logging.fragment.example.json)仅提供日志配置结构，不能独立启动Core；数据库/身份配置和公司挂载未随之开通。[本地片段](../config/logging.local.fragment.example.json)只用于local/test，合成名和临时/相对目录不进入正式配置。operations_confirmation_ref现在是可选追溯引用，不是强制运维审批或机器代签条件。

尚待实际验证：部署k8s/vm、永久挂载、目录身份/权限、两副本物理隔离、同卷原子重命名能力、采集器旧inode/新文件发现/归档排除和去重、unique_appname实际映射、磁盘告警、14天维护执行。ELK_INGESTION_STATUS=NOT_RUN；PRODUCTION_DEPLOYMENT=NOT_AUTHORIZED；RELEASE_CANDIDATE=NOT_CREATED。

## R2 正式路径校验

LocalOnly=false 时，Root 必须精确为 `/service/logs/app`，ArchiveDir 必须精确为 `/service/logs/archive/{ENV}/{PROJECT_NAME}/{APP_NAME}`，由配置字段计算；项目示例为 ops-platform/ops-core。采用大小写敏感的 Linux 规范路径：正斜杠、无尾斜杠，不接受 `..`、`.`、重复分隔符、反斜杠、盘符或 UNC 别名；即使清理后相同也拒绝。Windows 上可纯校验此 Linux 配置，但不能把无盘符的 Linux 路径解释成当前盘根目录并创建文件；实际 Windows 文件测试使用 LocalOnly。LocalOnly 仅限 local/test，活动及归档目录可自定义并按宿主机 filepath 语义核对分离。路径通过只证明配置格式，永久挂载/同卷能力/实际采集仍未验证；原子非覆盖 rename、无备用目录及无自动删除保持。

上海 SIT 的 `bee-start` 使用 BEE 提供的每 Pod 日志挂载。该入口从校验后的实际日志目录派生 `.archive/`，保证活动日志和归档落在同一挂载点。通用配置路径校验沿用上述规则。SIT 采集与保留范围见 [日志挂载与版本更新](DEVELOPMENT.md#上海-sit-日志挂载与版本更新)。

## 登录诊断

在 Bee 选择 Core 应用和发生故障的环境，用页面或响应头里的服务端 `request_id` 搜索。查看 `login_diagnostic` 事件的 `login_stage`、`login_reason` 和 `employee_resolved`。这里的 `false` 表示尚未确认员工身份。每次进入登录或回调处理器会在结束时报告一次，HTTP 通用事件继续独立记录。

| 阶段 | 日志的含义 |
| --- | --- |
| `start` | `redirect_issued` 表示 Core 已生成跳转响应。其他原因可区分发现服务、配置、凭据存储或登录记录写入失败。 |
| `callback` | `cookie_missing` 表示 Core 没收到可读取的登录 Cookie。参数缺失或超长、找不到登录记录、记录已使用、已过期、浏览器标记不匹配分别记录；后三者对应 `state_consumed`、`state_expired`、`browser_mismatch`。 |
| `identity` | 区分换取令牌失败、身份令牌无效、nonce 校验失败、用户资料读取失败和主体不一致。 |
| `employee` | 区分登录名格式无效、用户资料登录名不一致、缺少登记、登记变更、员工停用、绑定冲突和查询失败。 |
| `session` | `created` 表示会话和成功审计已提交。凭据存储、会话写入、审计写入和提交结果未知分别记录。 |

同一个常规长度的 state 派生相同的 `attempt_id`，可跨副本按它搜索起始与回调事件，并用两个时间戳比对间隔。该标识仅用于排查。命中服务端记录后，`attempt_age_ms` 给出校验时距签发的毫秒数；早期失败可能只有请求 ID。Core 无法判断浏览器为什么没有发回 Cookie。使用现有 `include_event` 和 `include_request_id` 开关启用完整诊断。程序按阶段及原因白名单写入；应用日志不含员工标识、登录名、身份声明、Cookie、授权码、state 原文或回调网址。

管理员可在 `GET /api/core/v1/audit-events?actor_id=<员工系统ID>` 中查找 `identity.login.success`。详情中的 `request_id` 对应成功回调，`match_method` 为 `preferred_username`（通过登记登录名完成首次绑定）或 `issuer_sub`（已有身份绑定）。该事件从启用此版本起产生。
