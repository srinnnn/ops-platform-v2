# BEE 事件与镜像交付补证 / BEE trigger and image evidence

代码审核基线 / Reviewed code: `913271b2e61e473ad2a5b022165a04005a35e446` · 2026-11-27，北京时间 / Asia/Shanghai。

## 实际下游活动 / Observed downstream activity

通过现有只读 BEE 连接查询项目 `rsc-1zu`，分别对三个应用运行 `bee release list --project rsc-1zu --app APP --start-date 2026-10-28 --end-date 2026-11-27 --page-size 100`。各结果均少于 100 条。使用 `service_name_versions` 与原构建版本匹配，可见记录的环境均为 SIT。BEE 状态值 0、1、9 分别表示成功、失败、手动结束。 / Each list fit on one page. Release versions were compared with historical build tags. These are task outcomes within the specified window.

| 应用 / Target | 任务数 / Tasks | 成功 / Success | 失败 / Failed | 手动结束 / Manually finished | 实际匹配 / Observed version match |
| --- | ---: | ---: | ---: | ---: | --- |
| ops-portal | 23 | 19 | 0 | 4 | #24 的版本 `b7280e5` 对应 SIT 任务 1036091，成功，来源 CLI。 / Task 1036091 succeeded with the same tag, CLI-originated. |
| ops-core | 34 | 26 | 1 | 7 | #40 的版本 `a8e143d` 在该清单无匹配。清单首项 1036277 为另一版本 `14b28a2`。 / No matching task for build #40; task 1036277 has a different version. |
| ops-p1-data | 8 | 6 | 2 | 0 | #23 的 P4 试点版本 `9506c48` 对应 SIT 任务 1036092，成功，来源 CLI。 / Task 1036092 succeeded with the P4 pilot tag, CLI-originated. |

两条匹配来自七位版本。清单未提供实际部署的完整 digest 或触发该任务的 Jenkins 父作业。三份本地候选未触发公司构建或发布。 / The two matches link historical release task versions to short build tags. Automatic subscriptions, the deployed manifest digest and the causal upstream job remain unverified. The three local candidates have no corporate build or deployment receipts.

本轮用已登录会话读取 P1 项目 6606 的元数据，HTTP 200，项目访问级别为 30，组级访问字段为空。未取得新的 hook 设置视图；之前返回 403 的接口未重放。 / The current authenticated session could read project metadata (project access level 30, group access null). No new hook configuration access was established.

## 配置证据与边界 / Effective configuration and access limits

| 项目 / Item | 状态与证据 / Evidence |
| --- | --- |
| GitLab 项目钩子 / Project hook | 上轮认证读取确认 Portal #13080、Core #13079 允许向 BEE 发送 push/MR，分支过滤为空。P1 Hook 查询 HTTP 403，本轮保持停止。P1 规则 UNKNOWN。 / Portal and Core have executable push/MR hooks. Access to the P1 hook was denied; its configuration is unknown. |
| Jenkins 轮询与事件入队 / Polling and event queueing | 三个已保存的分支索引日志均包含发现变更、满足条件和 `Did not schedule build`。各最近成功运行 `schedule_rule=null`、`client_source=cli`。控制器元数据读取曾在 TLS 认证阶段终止。本轮使用既有证据；有效父作业轮询、索引规则和 BEE 入队条件 UNKNOWN。 / The three observed index events did not queue builds. Effective controller and receiver policies are unknown. |
| 下游订阅 / Release subscriptions | 上表核实历史 SIT 活动；生产订阅、自动发布绑定及其他下游 UNKNOWN。 / Historical task matches do not establish a production subscription or automatic deployment rule. |
| 镜像写入者与标签保护 / Writers and tag protections | 既有构建日志记录了三个作业成功写入目标仓；Functions P4 脚本还涉及公司 Harbor。其他有写权的主体、当前 ACR/Harbor 有效写入者清单及标签不可变策略 UNKNOWN。BEE 的 cloud images 查询只列操作系统镜像。可见构建/发布命令未提供镜像仓权限与不可变标签配置。 / Historical jobs identify observed writers. An authoritative registry policy or principal listing was unavailable through the inspected BEE commands. |

正式写入前需有读取权限的维护者提供 P1 hook、三个作业/父文件夹的有效定时索引及 Poll SCM、BEE 事件接收和发布订阅、两个镜像仓的标签规则及写入者证明，标明对象、作用域和读取时间。该门禁维持阻断。 / Obtain current scoped configuration evidence from an authorized maintainer before any write. No test webhook, branch scan, build, push, MR or server command was used to infer missing settings.
