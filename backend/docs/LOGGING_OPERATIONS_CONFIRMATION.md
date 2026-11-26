---
document_id: OPS-CORE-LOGGING-OPERATIONS-CONFIRMATION
title: "M1 日志运维确认与采集门禁"
version: V1.1
status: DRAFT
created_at: 2026-11-10
updated_at: 2026-11-10
maintainer: "待指定 Core 与运维日志负责人"
applications: "ops-core"
related_adrs: "ADR-019、ADR-020（APPROVED，非日志运维批准）"
---

# 日志运维确认

适用批次：OPS_CORE_COMPLETE_DELIVERY_V1 / M1。代码基线为 PR #7 合并提交 `c7b66613a6e4f736c87604bcbadbf480c7bff0c7`，中央文档基线为 `36c12d5067af2f6288642bb99a25ab9dc4f5daf9`。本文件区分已由项目自主确定的日志策略和仍待验证的公司采集基础设施，不是运维批准、部署工单或 ELK 实际采集证明。日志模块及本地测试状态以本批次固定源码交付报告为准。

用户后续明确回复：“没有，这个我们可以根据日志文档自定，他们就是抓取”。据此，项目可自行确定项目名、应用名、轮替归档、时区和附加字段策略，不再以缺少额外运维批准阻断这些项目内选择。该授权不证明真实挂载或 ELK 已采集，不授权生产部署。

## 项目自主选择（CHOSEN_BY_PROJECT_USER_AUTHORIZATION）

| 项目 | 选定策略 | 依据及边界 |
|---|---|---|
| PROJECT_NAME | ops-platform | 按用户自主选择授权确定；不声称已有公司登记 |
| APP_NAME | ops-core | 按用户自主选择授权确定；不再把初始示例当批准证据 |
| ENV | 部署时显式选择 prod / sandbox / uat / sit | 配置片段以 sit 为示例；生产必须 prod，不能写 production |
| 活动目录 | /service/logs/app/${ENV}/ops-platform/ops-core/ | 遵循用户给定目录结构；本地隔离测试根目录另配置 |
| 单文件阈值 | 104857600 字节（100 MiB） | 含 JSON 换行；严格小于阈值及 1GB，达到边界前轮替 |
| 时间戳时区 | Asia/Shanghai | 日期轮替使用同一时区；timestamp 格式不附加时区后缀，采集端须按该时区解释 |
| 归档文件名 | <level>.<date>.<random128>.log | 级别小写、文件所含日志日期、随机128位标识的十六进制表示；例如日期按 YYYY-MM-DD；不可覆盖既有文件 |
| 归档目录 | /service/logs/archive/${ENV}/ops-platform/ops-core/ | 与活动目录分离，要求同一文件系统，跨卷轮替安全拒绝 |
| 归档保留目标 | 14天 | 仅为项目保留目标；由受控外部维护执行，应用不自动删除，当前不声明已建立定时维护或已执行删除 |
| 附加 JSON 字段 | event、request_id 启用 | 使用受控事件目录和有效32位小写十六进制请求标识；不开放任意 message、component 或 attrs |
| 正式配置引用 | 可选的非秘密策略追溯引用 | 不以非空引用作为启动必要前提；引用不是运维审批系统或真实采集证明 |

PROJECT_LOG_POLICY=CHOSEN_BY_PROJECT_USER_AUTHORIZATION。这些值是项目选择，不伪造 OPS_APPROVAL=APPROVED；实际运行环境仍须使用正确的 ENV 和授权挂载。

## 采集基础设施与真实环境清单

| 项目 | 当前状态 | 尚需核实的事实 | 责任 |
|---|---|---|---|
| 发布方式 | PENDING | k8s 或 vm，以及测试部署工单 / 授权范围 | 运维待指定 |
| 活动及归档目录实际挂载 | PENDING | 每节点可见路径、持久化介质、同文件系统及挂载生命周期；容器可写层不作永久日志盘 | 运维待指定 |
| 两副本采集隔离 | PENDING | 两个副本独立物理写入目录或采集挂载设计；节点更替时如何隔离 | 运维 / ELK 负责人待指定 |
| 目录权限 | PENDING | 进程与采集器的读写权限；不在本文填写账号密码 | 运维 / 安全待指定 |
| 轮替后的采集行为 | PENDING | rename / 关闭旧文件 / 打开新文件后的 inode 或句柄跟踪、旧尾部采完和新文件发现 | ELK 负责人待指定 |
| 归档文件采集范围 | PENDING | glob / 排除规则、重复采集防护；不假定所有归档均被采集 | ELK 负责人待指定 |
| 14天外部维护落地 | NOT_RUN | 维护主体、实际调度、采集完成后删除条件、授权与失败恢复记录 | 运维 / 安全待指定 |
| 采集器注入字段 | PENDING | fields.project_name、fields.env、fields.type、fields.nodeip、app 的实际来源和映射 | ELK 负责人待指定 |
| unique_appname | PENDING | 采集端按 project_name + app 拼接的实际映射及展示结果 | ELK 负责人待指定 |
| ELK 接入负责人 | PENDING | 实际负责人或岗位联系渠道；不以文档作者代签 | 项目负责人待指定 |
| ELK 采集结果 | NOT_RUN | 固定源码、配置、环境、节点、时间、查询及轮替前后证据 | ELK / 测试负责人待指定 |
| 磁盘及写入异常处置 | PENDING | 实际容量告警、权限告警和公司环境进程恢复流程 | 运维待指定 |

## 应用与采集器职责

应用逐行写合法 JSON，必含 timestamp、level、project_name。timestamp 格式固定为 `YYYY-MM-DD HH:mm:ss:SSS`，level 为 DEBUG / INFO / WARN / ERROR；不同等级只进入对应 debug.log / info.log / warn.log / error.log，prod 禁止 DEBUG 输出。Core 的运行模式 `production` 与日志环境标签 `prod` 是两个不同配置概念，不能把 production 作为目录环境名。

附加 event、request_id 已由项目策略选择启用，代码仍通过显式配置开关控制；不再等待额外字段批准。日志调用只使用受控事件与有效关联标识，不接收任意结构字段或原始错误文本。Cookie、Token、密码、Authorization、Code、Session Secret、数据库连接密码、请求 body / query 均不进入应用日志。日志文件不能替代数据库业务审计，亦不改变管理 GET 对业务、业务审计及业务幂等的只读边界。

`fields.*`、`app` 和 `unique_appname` 不由本批次应用输出，也不覆盖采集器注入字段。公司要求的 unique_appname 拼接为 project_name + app；实际字段来源、映射和采集结果仍须由采集负责人确认。

## 本地实现与正式运行边界

本批次在明确的本地隔离模式下，使用可配置根目录和合成数据验证文件链路；正式配置使用上方项目选定值。临时测试目录不是容器永久挂载或 NAS 接入证明。正式目录遵循公司结构；不擅自追加 node_id 路径段来替代运维挂载确认。

两个副本必须各自拥有明确隔离且获准使用的真实日志写入目标。即使节点内可见目录字符串相同，也必须确认其物理挂载已隔离。目录独占锁只防止同一目录的多个进程同时写普通文件，不能证明跨主机 / NAS / 容器挂载拓扑正确；误配共享目录应安全拒绝，而非混写。

轮替与日志保留分别处理：代码支持日期和大小边界，不自动删除归档。归档策略已由项目选定，不再以缺少运维审批阻断本地实现；真实公司接入仍须核实挂载与采集器行为。当前实现使用不覆盖目标的原子 rename：Windows 为 MoveFileEx（不设置 REPLACE_EXISTING 或 COPY_ALLOWED），Linux 为 Renameat2 / RENAME_NOREPLACE；不采用 hard-link 轮替。活动目录与归档目录必须同文件系统，跨卷失败关闭日志写入，不复制后截断、不覆盖旧归档。异常时不静默丢弃失败、不把备用临时目录当成功输出。

## 准入与验收材料

本地开发按已选定项目策略继续。公司运行前须取得真实测试环境动作授权并核实基础设施及采集配置；本地单测不会把这些 PENDING / NOT_RUN 改为真实集成通过。可选配置引用仅用于追溯，不新增审批要求。

后续采集验收应记录固定 SOURCE_SHA、非秘密配置版本、ENV、节点隔离证明、采集器版本和规则引用、时间戳时区、操作时间、正常 / 日期 / 大小轮替 / 重启及故障的原始结果。关联证据只保存脱敏查询和必要字段，不提交真实业务日志或认证材料。

ELK_INGESTION_STATUS=NOT_RUN；PROJECT_LOG_POLICY=CHOSEN_BY_PROJECT_USER_AUTHORIZATION；INFRASTRUCTURE_CONFIRMATION=PENDING；RETENTION_MAINTENANCE=NOT_RUN；PRODUCTION_DEPLOYMENT=NOT_AUTHORIZED；RELEASE_CANDIDATE=NOT_CREATED；RELEASE=NOT_AUTHORIZED。

## R2 路径与基础设施分别验收

正式归档目录由 Env/ProjectName/AppName 唯一计算，并严格匹配 `/service/logs/archive/{ENV}/{PROJECT_NAME}/{APP_NAME}`，不接受任意绝对目录或路径别名；活动Root精确 `/service/logs/app`。四环境示例纯校验、非约定目录及清理后相同的穿越负例纳入本地回归。LocalOnly 可用宿主机临时/相对目录，但禁止production，且归档必须在活动目录外。Windows纯校验Linux路径不等于允许在当前盘创建公司目录。正式挂载、Linux实际运行、真实ELK及双副本仍NOT_RUN，未新增运维批准。

受控登录事件字段、关联开关和 Bee 查询步骤见[登录诊断](LOGGING_POLICY_V1.md#登录诊断)。运行环境启用后，由故障页的请求 ID 定位具体阶段与原因。
