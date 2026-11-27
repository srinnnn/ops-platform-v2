---
document_id: OPS-CORE-LOGGING-GAP-MATRIX
title: "M1 ELK JSON 文件日志差距矩阵"
version: V1.1
status: REVIEW
created_at: 2026-11-10
updated_at: 2026-11-10
maintainer: "待指定 Core 日志维护负责人"
applications: "ops-core"
related_adrs: "ADR-019、ADR-020（APPROVED）"
---

# M1 日志差距矩阵

TASK=OPS_CORE_COMPLETE_DELIVERY_V1 / M1；CORE_BASELINE_SHA=`c7b66613a6e4f736c87604bcbadbf480c7bff0c7`；BRANCH=`feature/ops-core-elk-logging-v1`。矩阵记录编码前基线、最小改动与所需证据，不把方案或计划测试当作 PASS。最终实现状态、测试命令、时间、固定源码 SHA 与产物哈希由本批次交付记录绑定。

用户后续授权“没有，这个我们可以根据日志文档自定，他们就是抓取”，因此项目策略由项目选定，见 [项目策略及采集确认](LOGGING_OPERATIONS_CONFIRMATION.md)。项目名、归档方案、时区及附加字段不再等待额外运维批准；真实挂载和 ELK 采集仍未验证。

基线搜索命中 cmd/core/main.go 的标准 log.Print / log.Fatal（含直接传入错误的分支）；internal/core/app.go 中 GORM logger 为 Silent。未发现按级别写 JSON 文件、轮替或 ELK 采集适配器。日志与数据库 AuditEvent 是不同事实源；本批次保留业务审计、权限、Session、Cursor、幂等、revision、迁移、数据库双引擎和冻结 Envelope。

| 要求 | 基线缺口 | 最小改动 / 复用边界 | 必需验证与公司门禁 |
|---|---|---|---|
| 公司目录结构 | 标准日志输出未建立分级文件目录 | 新增独立文件日志模块，按 root/env/project/app 组装目录；正式 root 遵守 /service/logs/app，本地隔离允许临时根目录 | 配置合法 / 非法边界；项目选择 ops-platform / ops-core，ENV 显式配置；永久挂载 PENDING |
| 环境名 | Core mode 与 ELK 环境并未建模为独立概念 | 日志 env 仅 prod/sandbox/uat/sit；保留 Core production/local/test 运行模式 | production 作为 env 拒绝；四合法 env 覆盖 |
| 四种活动文件 | 无 debug/info/warn/error 独立文件 | 每个等级只写对应 `.log`，不累加写多个等级文件 | 四等级文件名与隔离断言 |
| prod DEBUG 关闭 | 无文件日志环境策略 | prod 丢弃 DEBUG 记录，即使配置请求 debug 也不写出 | prod DEBUG 无记录及非 prod 的 debug 开关 |
| JSON 与 timestamp | 标准日志不是规定格式的 JSON Lines | mandatory timestamp、level、project_name，JSON 编码控制字符 | 每行可独立解析；毫秒格式与指定时区；多行输入不得破坏记录边界 |
| 附加字段 | 无批准的附加字段清单 | 项目选择启用受控 event / request_id，保留配置开关；不设计任意 attrs 或自由 message 通道 | 关闭开关只含必要字段、启用仅增加选定字段；不需要额外字段批准 |
| 采集注入字段 | 无采集器配置证据 | 应用不写 fields.*、app、unique_appname；保留采集端 project_name + app 规则 | JSON 不含保留注入字段；真实映射与查询 NOT_RUN |
| 日期轮替 | 无轮替 | 写入前按配置时区的日期边界轮替；保留旧文件 | 日期跨界、空文件与重启后的旧文件日期；项目选择 Asia/Shanghai |
| 大小轮替 | 无轮替 | 写入前判断整行 JSON 字节数，MaxBytes 严格小于 1GB；大记录安全拒绝 | 恰好阈值 / 超阈值 / 单行过大 / 既有超大文件；项目选择 104857600 字节（100 MiB） |
| 归档安全 | 无归档 | 非覆盖原子 rename，<level>.<date>.<random128>.log；归档至 /service/logs/archive/${ENV}/ops-platform/ops-core/，要求同文件系统；不自动删除 | 同日重复轮替、碰撞 / rename 失败、旧记录保全；项目命名和目录已选定；真实挂载 / 采集仍 PENDING |
| 并发写入 | 标准 logger 未体现分级轮替并发 | 同一 Logger 的锁覆盖编码 / 轮替 / 写入临界段 | 多 goroutine 无混行、丢行或越界文件 |
| 进程重启 | 无文件状态恢复 | append 既有活动文件，检查日期 / 大小；独占锁由 OS 管理生命周期 | 正常重开和异常退出后的重新获取；不将存在锁文件误判为仍有进程 |
| 两副本隔离 | 无批准挂载方案 | 不允许两个进程写同一普通目录；独立目标仍需运维物理隔离确认 | 两实际本地子进程各自临时目录、误共目录拒绝；不等于公司两副本 / 共享存储验收 |
| 目录与磁盘故障 | 基线未证明日志失败恢复 | 返回固定脱敏错误；不输出底层路径 / 驱动文本；失败不偷偷切输出目录 | 权限故障或明确故障注入、磁盘写失败 / 短写、关闭与恢复；不以 mock 称真实磁盘满 |
| 敏感数据 | CLI 直接 log.Fatal(error) 存在原始错误通道 | 集成处改用固定安全事件；库拒绝或脱敏未知事件和无效请求标识，无原始请求 / 错误记录入口 | 合成 Cookie/Token/Code/Password/Header 等值不落日志；完整 Diff 静态检查 |
| Core 入口集成 | 标准 CLI 日志不进入新文件管道 | 配置、生命周期及受控请求结果接入；保留业务返回及权限判断 | CLI / HTTP 合成链路、依赖错误与日志错误处理；原有全量回归 |
| 数据库业务审计 | 已有 AuditEvent | REUSE，不用文件日志代替，不因 GET 日志添加数据库业务副作用 | 原审计 / GET 只读 / Cursor V1.1 回归及冻结字节比较 |
| ELK 端到端 | 未提供采集器 / 公司环境 | 本批次只交付应用日志和确认清单，不建设第二采集平台 | ELK 实际采集 NOT_RUN；轮替后采集完整性须运维实际验收 |

## 实施与验证边界

REUSE：Go 工具链及锁定依赖、现有 CLI / HTTP 入口、GORM Silent、数据库审计、安全错误 Envelope。EXTEND：显式日志配置和受控事件接入。NEW_CODE_REQUIRED：现有工程没有文件日志与日期 / 大小轮替，故新增专用 logging 包，不能用标准 logger 输出存在来冒称满足公司规范。

本地验证仅在临时目录和合成数据中进行，覆盖 JSON、时间戳、等级 / 文件名、prod DEBUG、环境、日期与大小边界、并发、重启、权限 / 写入故障、敏感输入和双进程隔离。真实测试结果在固定源码记录中逐项登记；本矩阵自身不声明测试通过。Windows/amd64 构建、全量 Go 回归、vet、mod verify、OpenAPI 与冻结 Envelope 检查由 root 统一执行，不累加子任务各自结果当集成通过。

归档策略已按用户授权由项目选择，采用 Windows MoveFileEx flags=0 / Linux Renameat2 RENAME_NOREPLACE，不使用 hard-link；跨文件系统 rename 安全失败，不能因 archive_dir 可配置就承诺跨盘。14天保留仅为项目目标，由受控外部维护落实，本批次不增设清理命令或自动删除，不声明维护已执行。跨主机挂载及真实采集验证仍保持单独门禁；项目策略选择不是 ELK 会采全量归档的保证。

## 后续批次

M1 独立 Draft PR 后停止等待 ChatGPT 固定 SHA 审核。M2 公司 UAC、M3 MySQL、M4 PostgreSQL、M5 真实双节点、M6 共享文件、M7 委托管理员权限和 M8 综合验收均各自建批次 / 分支 / 报告 / PR，不混入日志 PR。未提供正式外部参数不猜测地址、凭据、权限动作或挂载；日志本地实现不解除这些门禁。

ELK_INGESTION_STATUS=NOT_RUN；PROJECT_LOG_POLICY=CHOSEN_BY_PROJECT_USER_AUTHORIZATION；INFRASTRUCTURE_CONFIRMATION=PENDING；RETENTION_MAINTENANCE=NOT_RUN；REDIS_DEPENDENCY=NONE；PRODUCTION_DEPLOYMENT=NOT_AUTHORIZED；RELEASE_CANDIDATE=NOT_CREATED；RELEASE=NOT_AUTHORIZED。

## 第二轮复审缺口 R2/R3

R2原问题：正式归档仅绝对/分离校验，任意绝对路径可能通过。最小扩展Config.Validate：按配置字段计算规范Linux归档目录，原始路径及清理结果均须精确匹配；拒绝遍历、大小写/分隔符/盘符/UNC别名。New在Windows上拒绝将正式Linux路径转换为当前盘目录，LocalOnly原生路径和轮替机制保留。新增四环境/错误项目应用环境/同目录/穿越及clean别名/无目录创建/LocalOnly/配置示例断言。R3以merge纳入main c617437a9ac46999c22808a5e3e851274a6113a1及PR11，保留双方文档与全部M1/request_id代码。完整最终结果由本轮固定SHA证据绑定，真实挂载及ELK未验。
