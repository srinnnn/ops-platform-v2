# 中台 V2.0 开发规则 / Ops Platform V2.0 development rules

**先读[中台发展方向与运行架构](PLATFORM.md)。** 新任务和恢复任务都先从仓库确认用户目标、业务域、公共能力、执行位置和数据归属，结合已有任务记录、已批准决策、契约及实际代码自行核实。不要让负责人重复说明已有架构。仅在仍有影响结果的重大歧义时提问。

涉及版本、分发、业务功能或统计覆盖时，核对[开发进度与接入清单](ADMIN-COVERAGE.md)，交付时同步更新受影响的首页、清单、客户端说明与变更记录。源码、安装包、Portal 分发和现场实测分开登记，不覆盖历史验收快照。Keep version and coverage records current. Verify source, package, download and deployed versions separately.

涉及业务功能或管理指标时，按[管理中心接入表](PLATFORM.md#observability)核对适用的数据源、日志、统计口径及页面读回，在原任务卡留证。Verify applicable admin reporting from source to UI.

若改变长期方向、组件职责、运行链路或部署边界，同一 PR 更新架构总览、受影响的首页说明及契约。单项问题、临时排期和进度放在任务记录或 PR，保持总览稳定。

Read the [platform overview](PLATFORM.md#english) before starting or resuming work. Resolve context from decisions, contracts, code and task history first. Update the overview and affected README sections and contracts in the same PR for lasting architectural changes. Keep incident details and progress in task records.

新功能和恢复任务按下方[AI新功能开发流程](#ai-development-workflow)执行：先核规则/现场和任务卡，再按依赖实现、本地验证、必要复审、PR及获准环境交付，最后更新状态和证据。 / Follow the AI development workflow below for new and resumed tasks, from evidence and task scope through implementation, verification and authorized delivery.

新任务从核实的GitHub main派生；已合并、退役及弃用支线不得继续开发或发布。先查[分支快照](../governance/branch-register.json)，并重新核对远端与工作树；AF/HCO在研及未提交现场保留。 / Start new tasks from verified GitHub main. Do not develop or release from retired branches; reconcile the branch register with live refs and preserve active module and dirty worktrees.

后续开发先读[基础平台边界与模块接入规则](../governance/zh-CN/foundation-boundary.md)及[已验基线](../governance/foundation-baseline.json)。A1–A24 的100%仅代表基础建设第一阶段；历史业务默认不开放。页面严格遵守已确认Demo与[UI.md](../UI.md)。 / Start subsequent development with the [foundation boundary](../governance/en-US/foundation-boundary.md) and [accepted baseline](../governance/foundation-baseline.json). The milestone is foundation-only; historical business execution remains disabled. Preserve the approved demo and UI rules.

所有 V2 交付任务先读[远程访问与交付规范](../governance/zh-CN/remote-delivery-policy.md)。开发在本地 Windows 完成；公司服务器终端只读。 / Apply the [remote access and delivery policy](../governance/en-US/remote-delivery-policy.md) to all V2 tasks. Develop on local Windows and keep corporate server terminals read-only.

开发前阅读 [规则索引](../RULES-INDEX.md)、[迁移治理](../governance/zh-CN/migration.md) 和本地模块规则。以已批准 ADR 和版本化契约为依据。未完成的候选变更须标记状态。本项目不以 software-delivery-control 技能的安装或版本核验作为开发、审查或交付门禁；下方开发流程、测试、必要独立复审与真实环境验收要求继续执行。

Before development, read the [rules index](../RULES-INDEX.md), [migration governance](../governance/en-US/migration.md), and local module instructions. Use approved ADRs and versioned contracts. Record the status of pending candidate changes. Installation or version verification of software-delivery-control is not a development, review, or delivery gate for this project. Continue to apply the workflow below, testing, required independent review, and real-environment acceptance.

- Portal、Core、Functions 分别构建和联调。P1–P4 保有各自规则、权限和数据边界。跨域走批准契约。 / Build Portal, Core, and Functions independently and verify integration. Preserve permissions, rules, and data boundaries for P1–P4. Cross domains through approved contracts.
- 对每次历史导入或功能分支更新核对来源、全量提交范围、敏感对象和制品。 / Check provenance, history, sensitive objects, and artifacts before imports or feature-branch updates.
- 在隔离环境验证，分别记录本地运行、生产候选、部署与 LIVE。Git 交付走授权功能分支及 PR。 / Verify in isolation and report local run, release candidate, deployment, and LIVE independently. Deliver Git changes through authorized feature branches and PRs.

---

<a id="ai-development-workflow"></a>
## AI新功能开发流程

适用于新增功能、模块接入、修复及任务恢复。主控对完整交付负责；技术选择自行处理，不能只做接口或把阶段性成果当成整项完成。沿用[基础边界](../governance/zh-CN/foundation-boundary.md)，不重新设计已确认平台。

### 1. 读取规则，核对现场

依次读取[根入口](../AGENTS.md)、本文件、[规则索引](../RULES-INDEX.md)、[基础边界](../governance/zh-CN/foundation-boundary.md)、目标目录适用的AGENTS、接口/数据库契约。涉及页面或客户端界面时，读取[UI.md](../UI.md)和[完整Demo](design/approved-workspace-admin.html)，核对当前组件、路由和实际交互。

恢复任务先核对本工作树的 `.srin/tasks/<任务编号>/TASK_STATE.md`，旧根记录仅在确认属于本任务时使用，再核对仓库、remote、分支、HEAD、工作区、提交与操作回执。读取远端main实际SHA和[分支记录](../governance/branch-register.json)，不能把旧本地main、历史快照或AI口头汇报当成最新事实。超时或写入结果未知时，先确认是否已经成功，再决定后续动作。

### 2. 固定一个可验收的任务

在已有任务记录中填写[模块任务卡](templates/MODULE_DELIVERY.md)：用户目标、品牌/应用/模块/操作范围、输入与输出、包含和排除项、现有授权、验收节点及真实使用路径。中大型任务由验收程序在对应开发工作树维护 `.srin/tasks/<任务编号>/TASK_STATE.md`，记录状态、证据、阻塞和下一项具体动作，不重复建立多套进度表。

先用 `rg` 查找现有入口、相近实现、模型、接口、测试和消费者，明确复用、扩展及真实缺口。列出 Portal → Core → Functions/员工机 → 数据或外部系统 → 结果回传的调用链；缺少实际数据时准备契约和可解释的未连接状态，不能用演示数据冒充已经读取成功。

### 3. 建立隔离分支，按依赖安排工作

优先复用本任务的工作树。确需新开时，核对最新 GitHub main，取得负责人针对这一次仓库、路径、分支的明确同意后，才可创建 `codex/<任务>` 分支和对应工作树。测试、并行开发和临时预览也不例外。既有在研模块按其批准基线有序集成，不丢弃或覆盖未提交内容；不从退役支线继续开发。主控负责页面、集成及最终验收，有实质独立任务才派Agent；并行写入只用已获准的工作树或互不重叠的文件，不同时修改同一批文件。

先固定接口、权限、数据所有权、迁移和状态语义，再并行实现。子Agent交回修改文件、原因、固定SHA、执行命令、测试结果和缺口；主控检查完整Diff和相关调用链，并实际验证，不能仅凭汇报判定完成。

### 4. 完成从入口到结果的实现

- Portal沿用批准Demo和UI组件；连接真实接口，覆盖加载、空数据、无权限、失败、UNKNOWN和恢复状态。
- Core负责公共身份、授权、通用任务/状态、文件、回执、审计等能力；存在公共缺口先补Core，品牌业务规则放入对应模块。
- 业务Functions和员工机仅获得指定模块所需能力；客户端在线、应用可见或健康接口成功不能替代业务授权与执行验证。
- 数据库采用可追溯增量迁移，验证现有结构升级、历史数据保全及新旧版本兼容；不清空数据或重写旧迁移。此前具体备份豁免不能外推到新任务。
- 操作回执、幂等、失败/UNKNOWN和结果读回贯穿前后端；未知结果不自动重放。涉及通知时，核对触发条件、收件人和授权范围。

同步更新受影响的API、数据库、架构、开发说明及CHANGELOG。公司配置与历史资产按来源合并，不能整仓覆盖；历史Functions不因本模块接入被顺带开放。

### 5. 先完成本地验收和必要复审

按本次改动涉及的业务、模块和用户路径确定验收范围。区分任务执行状态和业务结论。 / Scope acceptance to the affected business flows and modules. Distinguish execution status from the business outcome.

按实际改动执行最小必要检查，再补受影响的回归：前后端构建与通信、权限/品牌隔离、反馈回复回读、任务/文件/回执/审计、数据库升级、成功/失败/恢复、确认版页面，以及无Functions基础运行。测试采用隔离配置和获准数据，合成测试不冒充真实环境。

现有检查入口：

```text
python scripts/check_governance.py
python scripts/check_boundaries.py
python -m unittest discover -s scripts
```

Linux基础构建使用 `bash scripts/ci-target.sh frontend --base-platform` 和 `bash scripts/ci-target.sh backend --base-platform`；同源双容器验收按 `scripts/base-system.sh` 的干净工作树和固定SHA要求执行。完整环境要求见[开发说明](DEVELOPMENT.md)。测试通过且无新变化后不反复重跑；不相关的公司环境审批不得阻塞本地开发。

权限与登录、重要数据写入、核心计算、对外通知、大重构或Worker成块后端代码需独立复审。检查实际Diff和调用路径，先修阻断问题，最多两轮；一般文案和低影响样式修改完成自查即可。

### 6. 固定提交，通过PR集成

提交前检查完整Diff、敏感信息、旧入口和过时说法，修正受影响链接；只暂存本任务文件，不强推，不夹带其他工作。按项目规则提交独立分支与PR，必要复审及必需CI通过后按已有授权合并，读回远端SHA和最终文件。

`scripts/check_delivery_source.py`核对已提交的HEAD与固定交付来源，不能证明未提交工作已通过。产品改动须重新建立对应的源码/构建映射；不能删除校验、套用旧镜像证据或将旧测试日志改名来制造通过。

### 7. 按授权推进公司构建和真实SIT

本地完成后，逐文件合并公司组件仓，保留公司源码、配置和父链。固定 GitHub SHA → 公司GitLab SHA/分支 → BEE构建 → ACR完整Digest → 全部SIT副本；客户端同时固定安装包、协议及源码版本。执行前核对触发器、迁移、影响窗口和可行回退，禁止未知写入盲重试。

需要停机时执行[计划维护与恢复标准](../governance/zh-CN/remote-delivery-policy.md#maintenance)。发布前核实排空、续登记和回退条件，恢复后从业务入口验收。 / For downtime, apply the [planned maintenance and recovery standard](../governance/en-US/remote-delivery-policy.md#maintenance).

以获准真实身份和业务范围，从实际入口验证执行及结果回传、权限拒绝、失败/UNKNOWN/重试和审计。本地成功、HTTP 200、制品入库不能替代真实SIT验收。每次只上架一个明确模块，不自动开放其他历史业务；生产准备与生产发布单独验收和授权。

**保持 GitHub 与公司交付源码一致。** 开工及交付收尾时，按[三仓映射](../governance/zh-CN/remote-delivery-policy.md#targets)核对 GitHub main、GitLab 实际构建分支和 Bee 最近成功构建的提交。分支头与构建来源不同或最近构建失败时分开记录，插件等分发包另核包内版本与对应源码。逐文件比对共享源码的路径、内容和执行权限。公司侧先落地的修复需从最新 main 开分支，经原有测试、复审和 PR 补回 GitHub，保留两端独有功能。公司专用配置、凭据、业务数据和受控制品留在原处。合入后回读两端，记录版本、已解释差异和缺口。仅有草稿、未合入或仍有未解释差异时不得报已追平。同步本身不授权向公司仓写入、构建或发布。

Reconcile GitHub main with the actual GitLab build branches and successful Bee revisions at task start and closeout. Compare shared source paths, contents and executable bits. Bring company fixes back through the existing review and PR process, preserve private assets and verify the merged result.

### 8. 核实结果，记录交付并收尾

固定源码、产物哈希、测试层级、真实运行版本、授权与不可变验收回执，更新对应TASK_STATE和受影响文档。DONE表示完成操作，VERIFIED表示按验收条件核实；进度按预先固定的已验证节点/适用节点计算，UNKNOWN不算通过。

交付说明只报使用者得到什么、实际通过什么、固定版本、入口和剩余事项。保留当前运行、恢复依赖和未提交工作；清理不得误删业务数据、证据或其他Agent现场。全部交付项核实后结束；等待身份或外部条件时继续完成不依赖该等待的工作，不让负责人逐项催下一步。

### 必须由负责人决定的情况

业务范围或视觉方向改变、权限扩大、真实数据处理/删除、密钥创建或轮换、对外消息、非例行费用、新环境或发布范围，以及查过证据仍无法判断且影响结果的重大取舍，按既有授权规则确认。相同范围已获批准的不重复询问；登录只请本人完成密码、验证码或两步验证，随后立即接回。只确认身份不代表获得新的业务授权。

<a id="brand-acceptance"></a>
## 九品牌复查验收

负责人于 2026-12-20 确认，适用 AF、HCO、BAPE、AAPE、RAPIDO、Rituals、哥比（Columbia）、碧柔、雀巢。电脑保持唤醒，Chrome 和插件运行，中台及对应商家页在同一浏览器保持打开和登录，可置于后台。各品牌按获准真实范围分别核对，旧员工机通道在对应品牌实店稳定后才能退出。

1. **接口采集优先**。从本人已登录的商家页面优先调用同源接口，必要时使用该平台允许的业务接口。沿用浏览器登录状态，不提取或转交凭据，不依赖模拟点击、翻页或抓取页面元素。缺少可用接口时单独评估，不自动改用 RPA。
2. **运营操作极简**。常规复查在中台完成上传原表、填写必要信息、开始复查三步。能自动识别或沿用的设置由系统处理，保留必要的本人确认和业务判断。插件弹窗只展示连接、平台和版本更新。
3. **正常任务 30–60 秒完成**。从点击“开始复查”到中台能查看完整报告，目标 30 秒，正常规模上限 60 秒，包含接单、排队、上传、采集、核算和报告展示。超大任务、平台异步导出、等待登录或本人确认单列原因及耗时，不以插件耗时替代全程，不减少数据范围。
4. **后台执行不干扰运营**。不抢焦点、不自动切店、不额外弹出业务页。接单后可关闭建单窗口，保持中台与商家后台页面打开。
5. **异常恢复与防重复**。断网恢复后继续原单。已核实过期的任务保留历史、解除拦截。不得重复建单、导出或回传，提交结果未知时先核实原回执。
6. **全量完整性校验**。核对品牌、店铺、活动、时间范围、总数、末页、商品和规格的重复遗漏及采集期间的数据变化。缺少依据或数据不全不得显示复查通过。
7. **异常和处理建议优先**。报告明确列出有问题的商品或规格、标准值、实际值、差异、待确认项和下一步动作。
8. **多品牌隔离与安全并行**。不串账号、品牌、店铺或数据。同店冲突任务排队，独立任务在安全条件下并行，单个品牌异常不影响其他品牌，保护 AF、HCO 正常运行。
9. **中台统一监控、核算和归档**。原表、采集原件、业务报告、通知和统计关联原任务。工作总览、复查工作台、执行记录展示同一结果。按品牌监控耗时、超时、完整率、差异、异常、连接和版本，区分执行成功与业务复查通过。
10. **自动检测登录并续跑**。执行前和执行中核对登录、店铺和权限。登录失效仅暂停受影响的步骤并提示本人，恢复后重新核对身份和店铺，自动从原任务继续，无需重新建单。

公共弹窗禁止固定任一品牌。共享改动至少覆盖两个不同品牌、一个带历史数据的旧账号和全部受影响品牌。验收前冻结逐项业务条件及反例，按原入口核实结果，缺任何必需回执均单列待验。历史排期不决定当前任务。

## 工作树、规则与任务

- 本机每个新工作树在 Git 准备初始 HEAD 时单独核对路径及分支或提交。本人在本机确认窗口明确同意才允许本次创建。拒绝、超时、目录不唯一或目标变化均取消。本地 Git 可能已创建分支，先复核状态，不自动重试或删除。
- 会话启动和恢复从工作树外运行检查，核实最新 GitHub main，并比较根、模块、覆盖文件、治理脚本和事实索引。差异只提示，不覆盖旧现场。离线不报同步。受信任脚本的更新需重新核对和批准。规则基线和开发基线分别记录，发生变化重新核对受影响条件和授权。
- 本机验收程序以实际工作树、任务编号和原始回执核对进度。恢复时使用对应任务的 status，终验使用 check。仅本机任务单列步骤结果。已核实业务关闭满七天的任务可保留原件并归档，历史记录不补签。不从 Markdown 的说明文字推断完成。
- 事实索引只列有效主题，每项注明来源，变更前由负责人确认。被取代的决定保留 superseded_by，被自动检查覆盖的问题和已退出的品牌移出有效索引，原件保留原因和来源。流程可以指向已验证的经验，禁止用记忆放宽检查。
