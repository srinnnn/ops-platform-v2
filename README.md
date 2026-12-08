# 中台 V2.0 / Ops Platform V2.0

**基础建设第一阶段已验收，不代表整个工程完成。** 2026-12-07基础范围24/24通过，上海SIT已验快照为Core #93、Portal #71及员工机0.2.0基础连接；并非当前实时探测或生产上线。后续工作统一依据[开发边界](governance/zh-CN/foundation-boundary.md)、[固定验收基线](governance/foundation-baseline.json)及[模块任务卡](docs/templates/MODULE_DELIVERY.md)。历史Functions继续独立准入。

The first foundation milestone passed on 2026-12-07; this is not programme completion or a production launch. Follow the [foundation boundary](governance/en-US/foundation-boundary.md) and timestamped baseline for subsequent modules.

当前 V2.0 默认交付仅包含 Portal 和 Core；历史 Functions、业务模块及专项测试保留源码，按模块另行批准接入。公司运行配置和历史发布制品继续保存在受控公司仓，不随统一源码导入。当前验收快照见上方固定验收基线，以下候选清单保留构建时的历史状态。逐文件来源和已完成公司构建见[交付来源清单](governance/v2-base-delivery.json)；镜像入库不代表已部署上海 SIT。

V2.0 ships Portal and Core by default. Historical Functions and their dedicated tests remain available for separately approved module releases. Company runtime profiles and release assets stay in their controlled repositories. The [delivery source manifest](governance/v2-base-delivery.json) binds the application files to the verified company builds; registry publication is not SIT deployment.

中台员工门户、公共 Core 服务及 P1–P4 的统一源码仓。合并基线、三个构建入口、已验证的镜像及 SIT 前置条件见[合并后稳定性报告](docs/POST_MERGE_STABILIZATION_REPORT.md)。

数字工作站的开发顺序、各节点的验收入口与覆盖范围见[六个验收节点](docs/DIGITAL_WORKSTATION_ACCEPTANCE.md)。

Canonical source repository for the employee portal, shared Core services, and P1–P4. See the [post-merge stabilization report](docs/POST_MERGE_STABILIZATION_REPORT.md) for the merged baseline, build entries, tested images and SIT prerequisites.

| 部署目标 / Deployment target | 构建上下文 / Build context |
| --- | --- |
| Frontend | `frontend/` |
| Backend | `backend/` |
| Functions | `functions/` |

- [规则索引 / Rules index](RULES-INDEX.md)
- [迁移与架构 / Migration and architecture](governance/zh-CN/migration.md) · [English](governance/en-US/migration.md)
- [变更记录 / Changelog](docs/CHANGELOG.md)
