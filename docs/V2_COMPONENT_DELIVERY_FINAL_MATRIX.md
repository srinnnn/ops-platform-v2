# V2 组件交付矩阵 / V2 component delivery matrix

任务 / Task `OPS_PLATFORM_V2_COMPONENT_DELIVERY_REMEDIATION_V1` · 2026-11-27 · Windows 本地交付 / Windows local preparation.

本轮经授权进行 V2 本地候选开发与 GitHub 草稿评审。GitHub `main` 核对为 `0de3a759a31194307e445543cdf1eaebce6414bd`，对应 [PR #3](https://github.com/srinnnn/ops-platform-v2/pull/3) 合并提交。三仓新候选均保留原候选祖先链。真实公司 GitLab 目标分支本轮沿用 PR #3 留存回读，实时漂移为 UNKNOWN。 / The task authorizes V2 local candidate development and a GitHub draft review. The observed canonical main is the PR #3 merge SHA above. Each new candidate retains its frozen candidate in its ancestry. Corporate branch references come from the prior recorded read-back. Current drift remains unknown.

| 组件 / Component | 独立结论 / Readiness | 当前剩余条件 / Remaining condition |
| --- | --- | --- |
| [Portal](PORTAL_PRODUCTION_DELIVERY_READINESS.md) | **PARTIAL** | 待验证公司镜像模块及真实同源配置。 / Verify company Nginx modules and actual upstream configuration. |
| [Core](CORE_DELIVERY_READINESS.md) | **PARTIAL** | 待核实真实标签冲突、写入者、标签策略及回退基线。 / Confirm tag collisions, registry writers, protection and rollback baseline. |
| [Functions](FUNCTIONS_FOUR_DOMAIN_READINESS.md) | **BLOCKED** | 完成 P1/P4 组合构建、双运行单元健康和回退验证；核实公司 BEE 能力。 / Complete the combined P1/P4 build and two-unit health and rollback checks, and confirm BEE capabilities. |

各组件文档记录原 SOURCE_SHA、SOURCE_TREE_ID、父脉络、变更路径与本地证据。 [SHA256SUMS](review-evidence/component-remediation/SHA256SUMS) 固定本轮三仓增量；从对应旧候选以临时索引回放，实际得到各新候选的相同 Git 树。 / Component records contain the pinned identities, history, paths and local evidence. The checksum manifest binds incremental company diffs. Each replay matched its child tree in a temporary index.

已核对 software-delivery-control 1.6.4，随包校验器 PASS。冻结的 V1.1 权限、审计和操作回执契约保持不变。独立 ChatGPT 审核待完成。 / The installed software-delivery-control 1.6.4 passed its package validator. The frozen V1.1 permission, audit and receipt contracts remain intact. Independent ChatGPT review is pending.

| 公司风控项 / Company gate | 状态 / Status |
| --- | --- |
| SERVER_TERMINAL_WRITE | FORBIDDEN |
| GITLAB_PUSH | NOT_AUTHORIZED |
| BEE_TRIGGER | NOT_AUTHORIZED |
| ACR_PUSH | NOT_AUTHORIZED |
| SIT_DEPLOYMENT | NOT_AUTHORIZED |
| PRODUCTION_RELEASE | NOT_GRANTED |

公司写入须经独立审核并按仓授权。维持 PR #3 关于 P1 Hook、Jenkins 自动入队和轮询、下游发布和镜像标签保护的 UNKNOWN。当前公司构建、镜像发布、SIT、生产和 LIVE 均为 NOT_RUN。 / Company writes require independent review and per-repository authorization. Effective P1 hook, Jenkins queue and polling, downstream release, and tag protections remain unknown. Corporate build, image publication, SIT, production and LIVE are all NOT_RUN. [PR #3 historical evidence](review-evidence/pr-3/trigger-evidence.md)
