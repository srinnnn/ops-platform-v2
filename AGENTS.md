# 中台 V2.0 开发规则 / Ops Platform V2.0 development rules

<a id="core-owner"></a>
## 中台 Agent 与工作范围

主控 srin 按实际分支与任务调度。中台 Agent 负责公共能力目录、基础实现和治理检查，不能自行签发验收结论。开工读取[项目记忆](.srin/MEMORY.md)、[规则索引](RULES-INDEX.md)、[治理入口](docs/CORE-GOVERNANCE.md)及本分支对应的 `.srin/tasks/<任务>/TASK_STATE.md`。没有同名记录就核对原始目标，不接续根目录其他任务。

- 中台自身先治理。每个在用分支有独立 Agent、工作范围、记忆和任务记录。既有分支逐一核实后就地纳入。品牌长期分支不关闭、不删除、不互并，共用一个品牌项目的两家店铺分别授权、各自留证，归属按主线外已核准登记核对。
- 品牌只调用已发布的 SDK。公共 SDK 的新增、修改、修复、重构、升级和废弃，须先列出现有版本与消费者、接口缺口实证、替代方案、影响、成本、恢复和验证方式，由钱陈逐项批准。变更范围扩大须重新批准。未批准时仅调查和规划相关接口。
- 可由程序判定的边界和验收必须有代码检查。每项开发须核对专项、当前项目回归、中台、所有已接入品牌和公共插件冒烟。缺项、跳过或错版不得放行。GitHub 治理在先，公司 SIT 真实业务另验。不开启 GitHub 分支保护，受控交付单独核验。

Core owns shared services and checks. Keep project work isolated. Obtain explicit owner approval for each public SDK change, verify every registered scope, and separate repository evidence from live SIT acceptance.

**先读[中台发展方向与运行架构](docs/PLATFORM.md)。** 新任务和恢复任务都先从仓库确认用户目标、业务域、公共能力、执行位置和数据归属，结合已有任务记录、已批准决策、契约及实际代码自行核实。不要让负责人重复说明已有架构。仅在仍有影响结果的重大歧义时提问。

涉及版本、分发、业务功能或统计覆盖时，核对[开发进度与接入清单](docs/ADMIN-COVERAGE.md)，交付时同步更新受影响的首页、清单、客户端说明与变更记录。源码、安装包、Portal 分发和现场实测分开登记，不覆盖历史验收快照。Keep version and coverage records current. Verify source, package, download and deployed versions separately.

涉及业务功能或管理指标时，按[管理中心接入表](docs/PLATFORM.md#observability)核对适用的数据源、日志、统计口径及页面读回，在原任务卡留证。Verify applicable admin reporting from source to UI.

若改变长期方向、组件职责、运行链路或部署边界，同一 PR 更新架构总览、受影响的首页说明及契约。单项问题、临时排期和进度放在任务记录或 PR，保持总览稳定。

Read the [platform overview](docs/PLATFORM.md#english) before starting or resuming work. Resolve context from decisions, contracts, code and task history first. Update the overview and affected README sections and contracts in the same PR for lasting architectural changes. Keep incident details and progress in task records.

新功能和恢复任务按下方[AI新功能开发流程](#ai-development-workflow)执行：先核规则/现场和任务卡，再按依赖实现、本地验证、必要复审、PR及获准环境交付，最后更新状态和证据。 / Follow the AI development workflow below for new and resumed tasks, from evidence and task scope through implementation, verification and authorized delivery.

中台新任务从已核实的 GitHub main 派生。品牌和插件回到各自已核实的维护分支。查[分支快照](governance/branch-register.json)后复核远端、用途和工作树，保留在研与未提交现场。禁止复用已合并的临时支线或退役分支。 / Verify the owning branch and live refs. Preserve active work and never resume a retired task branch.

后续开发先读[基础平台边界与模块接入规则](governance/zh-CN/foundation-boundary.md)及[已验基线](governance/foundation-baseline.json)。A1–A24 的100%仅代表基础建设第一阶段；历史业务默认不开放。页面严格遵守已确认Demo与[UI.md](UI.md)。 / Start subsequent development with the [foundation boundary](governance/en-US/foundation-boundary.md) and [accepted baseline](governance/foundation-baseline.json). The milestone is foundation-only; historical business execution remains disabled. Preserve the approved demo and UI rules.

所有 V2 交付任务先读[远程访问与交付规范](governance/zh-CN/remote-delivery-policy.md)。开发在本地 Windows 完成；公司服务器终端只读。 / Apply the [remote access and delivery policy](governance/en-US/remote-delivery-policy.md) to all V2 tasks. Develop on local Windows and keep corporate server terminals read-only.

开发前阅读 [规则索引](RULES-INDEX.md)、[迁移治理](governance/zh-CN/migration.md) 和本地模块规则。以已批准 ADR 和版本化契约为依据。未完成的候选变更须标记状态。本项目不以 software-delivery-control 技能的安装或版本核验作为开发、审查或交付门禁；下方开发流程、测试、必要独立复审与真实环境验收要求继续执行。

Before development, read the [rules index](RULES-INDEX.md), [migration governance](governance/en-US/migration.md), and local module instructions. Use approved ADRs and versioned contracts. Record the status of pending candidate changes. Installation or version verification of software-delivery-control is not a development, review, or delivery gate for this project. Continue to apply the workflow below, testing, required independent review, and real-environment acceptance.

- Portal、Core、Functions 分别构建和联调。P1–P4 保有各自规则、权限和数据边界。跨域走批准契约。 / Build Portal, Core, and Functions independently and verify integration. Preserve permissions, rules, and data boundaries for P1–P4. Cross domains through approved contracts.
- 对每次历史导入或功能分支更新核对来源、全量提交范围、敏感对象和制品。 / Check provenance, history, sensitive objects, and artifacts before imports or feature-branch updates.
- 在隔离环境验证，分别记录本地运行、生产候选、部署与 LIVE。Git 交付走授权功能分支及 PR。 / Verify in isolation and report local run, release candidate, deployment, and LIVE independently. Deliver Git changes through authorized feature branches and PRs.

---

<a id="ai-development-workflow"></a>
## AI新功能开发流程

适用于新增功能、模块接入、修复及任务恢复。主控对完整交付负责；技术选择自行处理，不能只做接口或把阶段性成果当成整项完成。沿用[基础边界](governance/zh-CN/foundation-boundary.md)，不重新设计已确认平台。

### 1. 读取规则，核对现场

依次读取本文件、[规则索引](RULES-INDEX.md)、[基础边界](governance/zh-CN/foundation-boundary.md)、目标目录适用的AGENTS、接口/数据库契约。涉及页面或客户端界面时，读取[UI.md](UI.md)和[完整Demo](https://github.com/srinnnn/ops-platform-v2/blob/7306631645d973796cc2326f08043a47438cc8da/docs/design/approved-workspace-admin.html)，核对当前组件、路由和实际交互。

恢复任务先读对应工作树已有的 `TASK_STATE.md`，再核对仓库、remote、分支、HEAD、工作区、提交与操作回执。读取远端main实际SHA和[分支记录](governance/branch-register.json)，不能把旧本地main、历史快照或AI口头汇报当成最新事实。超时或写入结果未知时，先确认是否已经成功，再决定后续动作。

### 2. 固定一个可验收的任务

在已有任务记录中填写[模块任务卡](docs/templates/MODULE_DELIVERY.md)：用户目标、品牌/应用/模块/操作范围、输入与输出、包含和排除项、现有授权、验收节点及真实使用路径。中大型任务在对应开发工作树维护 `TASK_STATE.md`，记录状态、证据、阻塞和下一项具体动作，不重复建立多套进度表。

先用 `rg` 查找现有入口、相近实现、模型、接口、测试和消费者，明确复用、扩展及真实缺口。列出 Portal → Core → Functions/浏览器插件 → 数据或外部系统 → 结果回传的调用链；缺少实际数据时准备契约和可解释的未连接状态，不能用演示数据冒充已经读取成功。

### 3. 建立隔离分支，按依赖安排工作

新建工作树每次均须钱陈本人确认。中台工作分支沿用 `codex/<任务>`。既有在研模块按其批准基线有序集成，保留未提交内容。主控负责集成和最终验收，并行写入隔离工作树或明确互不重叠的文件范围。

先固定接口、权限、数据所有权、迁移和状态语义，再并行实现。子Agent交回修改文件、原因、固定SHA、执行命令、测试结果和缺口；主控检查完整Diff和相关调用链，并实际验证，不能仅凭汇报判定完成。

### 4. 完成从入口到结果的实现

- Portal沿用批准Demo和UI组件；连接真实接口，覆盖加载、空数据、无权限、失败、UNKNOWN和恢复状态。
- Core 负责身份、授权、通用任务、文件、回执和审计。品牌规则留在品牌模块。公共缺口先按审批要求处理。
- 客户端仅使用浏览器插件执行采集、上传、下载及回传。业务运算在中台完成。旧客户端源码、历史契约与快照保留备查，不能据此启用历史业务。
- 数据库采用可追溯增量迁移，验证现有结构升级、历史数据保全及新旧版本兼容；不清空数据或重写旧迁移。此前具体备份豁免不能外推到新任务。
- 操作回执、幂等、失败/UNKNOWN和结果读回贯穿前后端；未知结果不自动重放。涉及通知时，核对触发条件、收件人和授权范围。

同步更新受影响的API、数据库、架构、开发说明及CHANGELOG。公司配置与历史资产按来源合并，不能整仓覆盖；历史Functions不因本模块接入被顺带开放。

### 5. 先完成本地验收和必要复审

按本次改动涉及的业务、模块和用户路径确定验收范围。区分任务执行状态和业务结论。 / Scope acceptance to the affected business flows and modules. Distinguish execution status from the business outcome.

按实际改动执行最小必要检查，再补受影响的回归：前后端构建与通信、权限/品牌隔离、反馈回复回读、任务/文件/回执/审计、数据库升级、成功/失败/恢复、确认版页面，以及无Functions基础运行。测试采用隔离配置和获准数据，合成测试不冒充真实环境。

以下命令用于未提交的改动。核对本批已提交的增量时，按[中台治理说明](docs/CORE-GOVERNANCE.md)传入完整的 `--base` 基准。

```text
python scripts/check_governance.py
python scripts/check_boundaries.py
python -m unittest discover -s scripts
```

Linux基础构建使用 `bash scripts/ci-target.sh frontend --base-platform` 和 `bash scripts/ci-target.sh backend --base-platform`；同源双容器验收按 `scripts/base-system.sh` 的干净工作树和固定SHA要求执行。完整环境要求见[开发说明](docs/DEVELOPMENT.md)。测试通过且无新变化后不反复重跑；不相关的公司环境审批不得阻塞本地开发。

权限与登录、重要数据写入、核心计算、对外通知、大重构或Worker成块后端代码需独立复审。检查实际Diff和调用路径，先修阻断问题，最多两轮；一般文案和低影响样式修改完成自查即可。

### 6. 固定提交，通过PR集成

提交前检查完整差异、敏感信息、旧入口和过时说法，修正受影响链接。只暂存本任务文件，不强推，不夹带其他工作。使用独立工作分支与 PR。合并前按[本地强制验收](docs/CORE-GOVERNANCE.md#local)从独立受信版本执行，核实本轮构建、全部适用范围原件和独立复审。任何失败、跳过、缺证、版本不符或基准前进都必须停止合并。日常推送、PR 和主线合并不依赖 GitHub Actions。主控只在本次验收通过并读回两端版本未变后，按已有授权合并，随后核对主线提交和整树。公司环境另验。

Use the trusted local checks and independent evidence for the exact PR revision before merging. Recheck both tips and compare the merged tree. Manual runs never authorize a merge or a deployment.

`scripts/check_delivery_source.py`核对已提交的HEAD与固定交付来源，不能证明未提交工作已通过。产品改动须重新建立对应的源码/构建映射；不能删除校验、套用旧镜像证据或将旧测试日志改名来制造通过。

### 7. 按授权推进公司构建和真实SIT

本地完成后，逐文件合并公司组件仓，保留公司源码、配置和父链。固定 GitHub SHA → 公司GitLab SHA/分支 → BEE构建 → ACR完整Digest → 全部SIT副本；客户端同时固定安装包、协议及源码版本。执行前核对触发器、迁移、影响窗口和可行回退，禁止未知写入盲重试。

需要停机时执行[计划维护与恢复标准](governance/zh-CN/remote-delivery-policy.md#maintenance)。发布前核实排空、续登记和回退条件，恢复后从业务入口验收。 / For downtime, apply the [planned maintenance and recovery standard](governance/en-US/remote-delivery-policy.md#maintenance).

以获准真实身份和业务范围，从实际入口验证执行及结果回传、权限拒绝、失败/UNKNOWN/重试和审计。本地成功、HTTP 200、制品入库不能替代真实SIT验收。每次只上架一个明确模块，不自动开放其他历史业务；生产准备与生产发布单独验收和授权。

**保持 GitHub 与公司交付源码一致。** 开工及交付收尾时，按[三仓映射](governance/zh-CN/remote-delivery-policy.md#targets)核对 GitHub main、GitLab 实际构建分支和 Bee 最近成功构建的提交。分支头与构建来源不同或最近构建失败时分开记录，插件等分发包另核包内版本与对应源码。逐文件比对共享源码的路径、内容和执行权限。公司侧先落地的修复需从最新 main 开分支，经原有测试、复审和 PR 补回 GitHub，保留两端独有功能。公司专用配置、凭据、业务数据和受控制品留在原处。合入后回读两端，记录版本、已解释差异和缺口。仅有草稿、未合入或仍有未解释差异时不得报已追平。同步本身不授权向公司仓写入、构建或发布。

Reconcile GitHub main with the actual GitLab build branches and successful Bee revisions at task start and closeout. Compare shared source paths, contents and executable bits. Bring company fixes back through the existing review and PR process, preserve private assets and verify the merged result.

### 8. 核实结果，记录交付并收尾

固定源码、产物哈希、测试层级、真实运行版本、授权与不可变验收回执，更新对应TASK_STATE和受影响文档。DONE表示完成操作，VERIFIED表示按验收条件核实；进度按预先固定的已验证节点/适用节点计算，UNKNOWN不算通过。

交付说明只报使用者得到什么、实际通过什么、固定版本、入口和剩余事项。保留当前运行、恢复依赖和未提交工作；清理不得误删业务数据、证据或其他Agent现场。全部交付项核实后结束；等待身份或外部条件时继续完成不依赖该等待的工作，不让负责人逐项催下一步。

### 必须由负责人决定的情况

业务范围或视觉方向改变、权限扩大、真实数据处理/删除、密钥创建或轮换、对外消息、非例行费用、新环境或发布范围，以及查过证据仍无法判断且影响结果的重大取舍，按既有授权规则确认。相同范围已获批准的不重复询问；登录只请本人完成密码、验证码或两步验证，随后立即接回。只确认身份不代表获得新的业务授权。
