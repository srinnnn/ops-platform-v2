# 中台 V2.0 开发规则 / Ops Platform V2.0 development rules

所有 V2 交付任务先读[远程访问与交付规范](governance/zh-CN/remote-delivery-policy.md)。开发在本地 Windows 完成；公司服务器终端只读。 / Apply the [remote access and delivery policy](governance/en-US/remote-delivery-policy.md) to all V2 tasks. Develop on local Windows and keep corporate server terminals read-only.

开发前使用并核对安装的 software-delivery-control 1.6.4，阅读 [规则索引](RULES-INDEX.md)、[迁移治理](governance/zh-CN/migration.md) 和本地模块规则。以已批准 ADR 和版本化契约为依据。未完成的候选变更须标记状态。

Before development, verify the installed software-delivery-control 1.6.4. Read the [rules index](RULES-INDEX.md), [migration governance](governance/en-US/migration.md), and local module instructions. Use approved ADRs and versioned contracts. Record the status of pending candidate changes.

- Portal、Core、Functions 分别构建和联调。P1–P4 保有各自规则、权限和数据边界。跨域走批准契约。 / Build Portal, Core, and Functions independently and verify integration. Preserve permissions, rules, and data boundaries for P1–P4. Cross domains through approved contracts.
- 对每次历史导入或功能分支更新核对来源、全量提交范围、敏感对象和制品。 / Check provenance, history, sensitive objects, and artifacts before imports or feature-branch updates.
- 在隔离环境验证，分别记录本地运行、生产候选、部署与 LIVE。Git 交付走授权功能分支及 PR。 / Verify in isolation and report local run, release candidate, deployment, and LIVE independently. Deliver Git changes through authorized feature branches and PRs.
