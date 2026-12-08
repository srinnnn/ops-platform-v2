# 中台 V2.0 开发规则 / Ops Platform V2.0 development rules

新功能和恢复任务按[README的AI开发流程](README.md#ai-development-workflow)执行：先核规则/现场和任务卡，再按依赖实现、本地验证、必要复审、PR及获准环境交付，最后更新状态和证据。 / Follow the README AI development workflow for new and resumed tasks, from evidence and task scope through implementation, verification and authorized delivery.

新任务从核实的GitHub main派生；已合并、退役及弃用支线不得继续开发或发布。先查README分支说明与[分支快照](governance/branch-register.json)，并重新核对远端与工作树；AF/HCO在研及未提交现场保留。 / Start new tasks from verified GitHub main. Do not develop or release from retired branches; reconcile the branch register with live refs and preserve active module and dirty worktrees.

后续开发先读[基础平台边界与模块接入规则](governance/zh-CN/foundation-boundary.md)及[已验基线](governance/foundation-baseline.json)。A1–A24 的100%仅代表基础建设第一阶段；历史业务默认不开放。页面严格遵守已确认Demo与[UI.md](UI.md)。 / Start subsequent development with the [foundation boundary](governance/en-US/foundation-boundary.md) and [accepted baseline](governance/foundation-baseline.json). The milestone is foundation-only; historical business execution remains disabled. Preserve the approved demo and UI rules.

所有 V2 交付任务先读[远程访问与交付规范](governance/zh-CN/remote-delivery-policy.md)。开发在本地 Windows 完成；公司服务器终端只读。 / Apply the [remote access and delivery policy](governance/en-US/remote-delivery-policy.md) to all V2 tasks. Develop on local Windows and keep corporate server terminals read-only.

开发前使用并核对安装的 software-delivery-control 1.6.4，阅读 [规则索引](RULES-INDEX.md)、[迁移治理](governance/zh-CN/migration.md) 和本地模块规则。以已批准 ADR 和版本化契约为依据。未完成的候选变更须标记状态。

Before development, verify the installed software-delivery-control 1.6.4. Read the [rules index](RULES-INDEX.md), [migration governance](governance/en-US/migration.md), and local module instructions. Use approved ADRs and versioned contracts. Record the status of pending candidate changes.

- Portal、Core、Functions 分别构建和联调。P1–P4 保有各自规则、权限和数据边界。跨域走批准契约。 / Build Portal, Core, and Functions independently and verify integration. Preserve permissions, rules, and data boundaries for P1–P4. Cross domains through approved contracts.
- 对每次历史导入或功能分支更新核对来源、全量提交范围、敏感对象和制品。 / Check provenance, history, sensitive objects, and artifacts before imports or feature-branch updates.
- 在隔离环境验证，分别记录本地运行、生产候选、部署与 LIVE。Git 交付走授权功能分支及 PR。 / Verify in isolation and report local run, release candidate, deployment, and LIVE independently. Deliver Git changes through authorized feature branches and PRs.
