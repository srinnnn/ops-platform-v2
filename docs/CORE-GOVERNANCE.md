# 中台由谁维护，怎样验证一次变更

[回到首页](../README.md) · [中台 Agent](../AGENTS.md#core-owner) · [能力和调用方](SDK-INVENTORY.md) · [本批验收条件](../.srin/tasks/core-governance/REQUIREMENTS.md) · [核验记录](../.srin/tasks/core-governance/TASK_STATE.md)

中台由 [main](https://github.com/srinnnn/ops-platform-v2/tree/main) 维护。已授权的 [codex/core-governance](https://github.com/srinnnn/ops-platform-v2/tree/codex/core-governance) 承接中台治理、[公共能力提取](../.srin/tasks/platform-plugin-sdk/REQUIREMENTS.md)和[本地验收](../.srin/tasks/local-acceptance/REQUIREMENTS.md)。初始对照为 [73066316](https://github.com/srinnnn/ops-platform-v2/commit/7306631645d973796cc2326f08043a47438cc8da)。交接时再核实远端、工作树、[项目记忆](../.srin/MEMORY.md)和同名任务。

## 怎样减少重复验证

按业务模块并行开发，各自只改分配的文件，先跑受影响的用例。合并模块后固定一次源码，接着提交[模块清单](../governance/public-cleanup.json)和[公共版本](../governance/public-platform-candidate.json)。首批与复审修正固定后，后续同范围清理只追加清单和更新版本，已清理的文件退出范围。检查程序从 Git 重算每一批的变更、移出范围及前后原件，核对已登记版本，清单本身不能扩大可改范围。涉及公共 SDK 仍须先说明接口缺口并取得负责人逐项批准。

整批在同一提交上统一跑完整预检、中台、插件和各项目冒烟，保留逐项证据并独立复审。修复后先复验受影响的路径，最终版本重新核验。定向检查和旧版回执不能充当本版验收，缺件、失败、跳过和未审项继续阻断合并。

### 登记和核验边界

中台在服务端核对工作区凭据、店铺、工具和任务操作，不能用请求中的店铺或品牌自行提交的清单开通权限。独立登记不代替员工授权、原单绑定、申领和收尾检查。旧员工机的排序和调价新建入口已移出，公共插件登记与原有任务的签收、撤权、停止证明分开核验。

公司基础版的必跑测试仅调整名称，选中用例和原断言逐项核对。旧扩展清单只在两个历史提交中识别原公共字段，后续提交仍扫描。图片协议只允许两份固定资料里已经核准的三个色调字段。规则和旧目录说明的修订按固定原件复核，后续常规批次继续只登记模块和版本。

## 先确定谁可以改

| 请求 | 开发位置与核对办法 |
| --- | --- |
| 身份、权限、组织与品牌、通用任务、文件、日志、通知 | 中台维护。[能力目录](../governance/core-catalog.json)按职责配对实现和测试。未经授权的应用、店铺或操作不得自动开通 |
| 核价、报表、素材、配置等业务 | 品牌在自己的长期分支按需调用 P1–P4。公共层不增加某品牌专用判断。只有已发布且实际可用的接口，才能作为可复用 SDK 登记 |
| 现有接口无法满足 | 先举证调用方、版本、实测输入输出和组合调用为何不可行，再按[逐项审批](SDK-GOVERNANCE-PLAN.md#approval)办理。普通检查没有自填批准的参数。未获准不得改公共 SDK |
| 采集或传输 | 浏览器插件只做授权范围内的接单、采集、上传、下载与回传。业务规则和原始输入重算留在中台。沿用原单，结果不明时先核实，禁止重发冒充恢复 |

### 现有分支核对

[分支和专项快照](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/docs/CORE-GOVERNANCE.md)保留各项目当时的归属、专项和头提交。新建工作树仍须本人逐次确认。接手前核对当前分支和原件，不把专项自动转为长期分支。

[公共版本清单](../governance/public-platform-candidate.json)逐目录登记代码版本、文件数和摘要。检查时逐项比对实际路径、文件模式和内容编号，并从固定历史核实旧清单、测试与迁移原件。清单只能证明代码来源，数据库升级、实际冒烟、独立复审与公司发布分别核实。

本次清理按指定主线和实际工作分支逐批核对。[前轮复查入口](https://github.com/srinnnn/ops-platform-v2/compare/2dfd1bd92632af58a82db5a2fc79aa637bee3382...3e9cae980c207ff8b5e8cd4ef92ace2c975f7ca0)的十个文件仍按原清单核对。[浏览器插件拆分](https://github.com/srinnnn/ops-platform-v2/compare/760ca6373ae14b7dbd98e717c29c45b8a9fdf2d6...88f7b8879b26cd7b4771891933237d7894e06dca)移出旧插件目录的 79 个文件、旧打包转发入口和 4 个联调文件，同时更新 7 份说明。检查程序逐项核对路径、模式和 Git 文件编号，并读回固定历史原件。

[旧桌面客户端拆分](https://github.com/srinnnn/ops-platform-v2/compare/fc15c10c379ba019dc12e81c402e7c974643fed0...43cb689334852c21104c8893ab0975b3653b8413)移出 114 个客户端文件和 14 个配套文件，同时更新 5 份混合测试和 6 份说明。检查程序分别读取[主线原件](https://github.com/srinnnn/ops-platform-v2/tree/7306631645d973796cc2326f08043a47438cc8da/employee-agent)和[拆分前的源码](https://github.com/srinnnn/ops-platform-v2/tree/fc15c10c379ba019dc12e81c402e7c974643fed0/employee-agent)，保留两版说明。旧版安装和打包测试按拆分前的完整提交独立复跑。当前候选继续验证唯一插件下载、旧地址拒绝访问、服务端授权、损坏包拒绝、停止回执和镜像依赖。

[复查工具拆分](https://github.com/srinnnn/ops-platform-v2/compare/7cb5276b7ccb335e95204a676e12ec134943dd4c...9ccc2378016c64a25e626feba848c5850543e6fd)移出六组工具的 372 份文件和 4 份专用构建、引擎或联调文件。逐项核对主线原件、拆分前的路径和内容，以及 15 份配套调整的结果。旧组合回放独立于[本机公共入口核对](../functions/delivery/p4/README.md)，不能用作本版业务回执。

[复查服务拆分](https://github.com/srinnnn/ops-platform-v2/compare/e8c03c406fa2876a7372b31d23b0d8633e76ccf5...1e5a424be35782685c81a75017eb3e7603f2ebd5)移出 188 份旧服务及配套文件、9 份专用处理与测试文件、9 份工作站预览文件。逐项核对拆分前后的路径、版本和 30 份配套调整。主线没有的四份治理记录以最初登记的版本为准。四份仍由后端比对的示例保留原件，随对应契约另行核验。

[日报拆分](https://github.com/srinnnn/ops-platform-v2/compare/d988dd04c17f629c8c5d39a0dc6025058760c212...094735193768eaa00c79d89d7aeabc6d1d50e091)移出两套日报的 135 个文件及 7 个专用预览文件。核对 16 个配套改动和 15 个新路径的内容、模式与原件。公共服务保留字段字典、授权、任务恢复、报表周期、表格重算和指标校验。专属回放使用历史版本，当前回归只验证公共实现。旧后端路由和系统联测另行核对。[预览统计修正](https://github.com/srinnnn/ops-platform-v2/compare/b896fead3e71169f9a5e025746d1072d386d9cd4...4e9ab5c122abc31d58d5331388e6cf651851e68a)仅涉及预览和角色测试。缺少任一来源时保留单项数据，合计为空。

[后端日报拆分](https://github.com/srinnnn/ops-platform-v2/compare/e9f0602f6202f9d658aec6f91f7b7892aef2c754...6e4f472f8ac0c59f69ea52ba9a7716213f080054)撤下两个专属服务及其专用测试，历史版本仍可独立回放。对照主线及拆分前的 33 个原件，核实 4 个移出路径、29 个配套改动和 1 个新增回归文件。历史工作区登记仍用于版本核验，旧权限不得重新开通应用、派单、取数或下载。公共文件与任务的合成回归不代表生产配置准入。

[回执与联测修正](https://github.com/srinnnn/ops-platform-v2/compare/2461c58c1584514a47519e754ca34f3e53df6b6f...c50f34db4c04dff211cfc3f02f5f14b39664dea1)另核对 8 个文件。资源停用后禁止读回文件和任务，不得按个人撤权解除写入限制。管理员只能为核验自己的待确认操作读回相应应用登记。联测以两条已取消的合成执行逐项核对筛选结果。

[试点组装材料](https://github.com/srinnnn/ops-platform-v2/compare/e417ef87fb49d2a332a533bf7c227dbdccb044c5...1104d17fa9d2a2c119b6870760d77a5b691b8220)移出两个组装脚本、五组清单及摘要文件、两份增量配方，同时更正两份镜像说明。按主线和拆分前版本逐项核对，当时保留的两个发布脚本已随旧安装工具移出，仍可从[原版本](https://github.com/srinnnn/ops-platform-v2/tree/c12357f26c3d43b2e4ee5d71b54137bbc8dff650/backend/delivery/core-release)取回。核实这些文件不能证明缺少分片的旧安装包可以重建。

[模板联测和历史材料](https://github.com/srinnnn/ops-platform-v2/compare/60beb188f4c80c54ec33a9f03acc9ace79bdfd01...8ba479be3178d8932bedb462a4cfc1d10b2ae0be)将 27 份旧任务材料和 13 份复审原件固定在原提交，三份说明改指原件。保留各项原验收状态。公共模板用两家店铺和两名员工联测创建、归档、仅查询恢复和私有记录隔离。项目预设仍须在对应项目单独核验。

[只读预览](https://github.com/srinnnn/ops-platform-v2/compare/bf8927f8fe72a16fd1b1b549c8dee833def3c327...641a05f699bacbe7a584fbaac4dcf29875f9366d)移出三条项目登记和 12 份专用实现及测试。逐项核对原始版本、拆分前版本和 14 份调整文件。公共服务保持未登记即拒绝，计算与原系统联验留在原版本单独核验。合成处理器仅在测试期间登记。

[本机预览适配](https://github.com/srinnnn/ops-platform-v2/compare/1289dff13c6b266ab6204e453ff15302e7a54d70...5b96bbfdb847faf50169c6cb2b8139a3ca9f49cf)同时撤下模拟菜单、权限和计算转发。公共预览验证未登记、撤权和退出后的拒绝，原项目单独回放差额、无写入和无效输入。

[公共接口清单](https://github.com/srinnnn/ops-platform-v2/compare/950ec1cc54e3413597019c96fd258ec8aab10b65...0a24780ebe73b7ba729394dcd3e9cbf6e9ebfbe8)按核准版本拆分十份说明、生成代码和测试，并调整生成入口，排除三条项目专属路径。原项目单独保留本机停止证明工具，中台核验逻辑不动。公共 SDK 全程冻结。原提交与拆分前、拆分后与当前版本分别核对接口定义。目录变化不能证明服务端路由已关闭。

[移出初始化资料](https://github.com/srinnnn/ops-platform-v2/compare/e03331b2393ad8e5ec0ebb367a05d502cd4fa518...27f299f34819756ba2bd870764a03d8cf6e89f9d)保留[原始名单、结构和旧版验证](https://github.com/srinnnn/ops-platform-v2/tree/7306631645d973796cc2326f08043a47438cc8da/backend)。公共版缺资料时拒绝预览、执行及绑定导入的续签，保留已登记的版本、授权和回执。接口测试只改一个测试名，使基础版仍会选中它。

[原件与公共资料核验](https://github.com/srinnnn/ops-platform-v2/compare/e1d5de40c72bed498730b6face31d876960e9373...a62d7b3495f2055cce6df2357a577248a2dbee60)从固定版本读取[设计稿](https://github.com/srinnnn/ops-platform-v2/blob/7306631645d973796cc2326f08043a47438cc8da/docs/design/approved-workspace-admin.html)和[七仓历史](https://github.com/srinnnn/ops-platform-v2/blob/7306631645d973796cc2326f08043a47438cc8da/governance/source-history.json)。核对设计摘要和各仓分支、标签及合并请求，拒绝同名替身。公共图标、字体及其来源、许可、依赖和颜色逐件核对，缺失或变更须重新核实。

[历史交付归档](https://github.com/srinnnn/ops-platform-v2/compare/a03320cd8396544bbabb2a4cd17c918ec2729af2...62e1e4bf56a7a9e5f06d08acae24f52831ee4784)从[固定原版](https://github.com/srinnnn/ops-platform-v2/tree/7306631645d973796cc2326f08043a47438cc8da/governance)读回五份旧清单和二十八份历史材料。核实三套联合交付记录中的构建和保全摘要。公共版本只登记本次源码，旧项目的准备和发布回到对应版本，历史回执不得用于本次发布。

[回执复用核验](https://github.com/srinnnn/ops-platform-v2/compare/61beafeebb58184723c499db0097033a3f98418f...9a8c5a1c7eef0e7d0caed6dbf3361269430f99f2)拒绝改名、重排或重新排版的历史回执，并核对构建、镜像和交付提交身份。原有公司库、逐文件、构建和发布核验条件保留。

[促销接口隔离](https://github.com/srinnnn/ops-platform-v2/compare/490d1fa3d0e90915061012e60d2b61625d000616...c9e7ef165e39bb6341c03a82bd856abb34ec4cf3)把旧项目的员工与服务促销操作及联调代码留在原版。公共目录按当前授权列出应用，不再发送项目专属标志。核对七份移出原件和三份改动，继续保留管理员回执核对、撤权和私有文件限制。

[测试分类](https://github.com/srinnnn/ops-platform-v2/compare/e7fb65e9e40021082fdd0d53152034abc54cfffd...8deddfde511d304eb3cb8c019fcb382e2a4e7134)按 Git 原件批量核对。纯项目及已废弃功能的专项测试随原版或对应项目保留。公共测试使用虚构示例，混合用例保留跨项目授权、原任务恢复、文件隔离和防重复写入。历史回放与当前版本结果分开记录。

[协议样例与离线预览](https://github.com/srinnnn/ops-platform-v2/compare/4b4c64ef2eea5fe7561cbb9f8ee384d7a883ee31...dc528bd04dc4d55b21685f04056ac23ee9e3efa4)中两端各四份协议样例只在原目录更名，核对文件内容、模式和读取位置。离线预览使用虚构身份，只读取已有的两项本机素材配置。

[本机预览的历史数据隔离](https://github.com/srinnnn/ops-platform-v2/compare/8ccd6478027a2fc714f890ac2d5608d3f9928e59...12e5e25f2799740691d196fdc90ad17c36e7d7bf)保留旧存档和撤权状态，防止复用目录、端口及同一请求标识时读取其他项目的记录。

[素材工作台](https://github.com/srinnnn/ops-platform-v2/compare/1675bc5c2379bda4606941863f1b46562d7fa1b1...7ef04c04d48effe8b67f13ef241470645cd38be5)从项目登记和账号授权确定访问范围。专属映射样本保留在原版。[上传前核对](https://github.com/srinnnn/ops-platform-v2/compare/a9aac3d84435813d118d8eab0da4592b93486882...752c3940b64604701aacd92b06b29b5c3f1e9c3e)覆盖批量提交、向量库和商品表来源。单独验证跨项目文件、空登记、旧图池归属、重复图池和撤权，启动方法见[本地运行说明](../functions/p2-image/backend/deployment/LOCAL_DELIVERY.md)。

此后只准更新候选清单、治理检查、对应测试和本说明。工作区和暂存区分别核对。后续拆分须重新固定范围并独立复核，日常跨项目限制和 SDK 逐项审批沿用。

公共插件沿用[打包工具](../frontend/tools/package-review-extension.py)和[公共插件测试](../frontend/public-extension/test/test_release.py)。专项回放从[固定历史](https://github.com/srinnnn/ops-platform-v2/tree/7306631645d973796cc2326f08043a47438cc8da)读出旧目录、联调脚本、[下载清单](https://github.com/srinnnn/ops-platform-v2/blob/7306631645d973796cc2326f08043a47438cc8da/frontend/frontend/src/downloads/chromeRelease.json)及对应插件包，按原路径在仓外验证。先核对提交和包摘要，仅凭版本号不能区分不同分支的包。历史包联调、公共包验证和各专项当前版本的业务回执分开记录。公共包只负责设备登记、连接和版本管理。冒烟中的接单、采集、上传、恢复和防重复须由公共插件与已授权专项联合实测，仍须覆盖至少两个品牌和有历史数据的旧账号。

专用复查入口按已启用范围建立工作区和安装路由。三个必需范围可独立启动，第四个范围须显式登记并备齐组件。旧登记行不会启用已暂缓项目，多余范围的签名登记会阻止启动。切换前须核对目标环境。入口隔离、旧入口移除、制品检查和真实业务验收分别留证。

### 现存依赖怎样迁出

- [Core 授权与派单](../backend/internal/core/released_review.go)里的品牌、应用、店铺映射仍被复查任务依赖。后续由中台核实通用登记和权限校验，品牌维护映射。迁移前须保留旧任务、原始证据、权限拒绝和历史读回。
- [工作站授权范围](../backend/internal/core/task_workspace_scope.go)、[工作站接入](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/frontend/frontend/src/workspace/reviewEnrollment.ts)和 [原复查业务入口](https://github.com/srinnnn/ops-platform-v2/blob/e8c03c406fa2876a7372b31d23b0d8633e76ccf5/functions/p4/pilot.py)分别维护固定范围。[公共复查入口](../functions/p4/platform.py)不登记项目工具。逐项对照实际开通、授权和处理能力，避免一个入口开放后另一个仍拒绝。
- [公共插件](../frontend/public-extension/extension/manifest.json)和[打包测试](../frontend/public-extension/test/test_release.py)使用公共目录。旧适配器和专属测试按[固定历史目录](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/governance/core-catalog.json)逐项找回。旧代码仍在候选树中时，整树检查继续拦截。

<a id="local"></a>
## 本地强制验收

日常推送和 PR 不自动执行 GitHub Actions。保留[手动工作流](../.github/workflows/migration.yml)供明确选择的历史检查。主控只有拿到本轮本地正式回执、复核原件和独立意见后才可按授权合并。未开启远端分支保护，本机程序无法阻止有权限的人在网页直接合并。程序不提交、不合并、不发布。

### 开发时先查当前问题

从仓库根目录运行[本地入口](../scripts/local_acceptance.py)。每次使用新的仓外输出目录。以下变量由主控按本轮证据填写。

```sh
python3 -I -B scripts/local_acceptance.py preflight --base "$BASE" --out "$RUN/preflight"
```

`BASE` 为本轮核实的 main 完整提交。预检可在 Windows 运行，逐项检查治理、来源、边界、脚本、两个 SDK、扩展包及组件范围。零品牌扫描读取已提交的整树，开发目录中的其他检查可能包含未提交内容。预检不签发正式回执。任何失败均返回非零，查看 `blocked.json` 和对应日志。

### 合并前固定版本、构建和复审

1. 独立验收人先将需求、条件及原始基线固定在仓外，核实实现者和应验范围。将经独立复审的 `scripts/` 检查文件保存在仓外只读目录 `TRUSTED`，不得临时从待验分支复制后自证。受信的 `check_acceptance.py` 使用本机验收工作流版本。程序逐项对照受信入口和检查文件。检查程序变更须先独立复审。
2. 在已获准的本机 Linux 环境使用完整历史、干净目录和同机 Docker。准备 Python 3.12、Node 24.19.0、Go 1.26.2，`MAINTENANCE_GOROOT` 指向 Go 1.26.12。需满足[原双容器联调条件](DEVELOPMENT.md)并能用 Git 和 gh 只读核对 PR。公司专用配置留在公司环境。缺工具、缺权限、跳过用例均不放行。
3. 独立保管本轮 `plan.json`。字段为 `base`、`head`、`tree`（主线、工作分支、整树的完整 Git 标识）、`branch`（工作分支名）、`pr`（正整数）、`task`（对应 `.srin/tasks/` 下的任务编号）、`run`（本轮唯一编号）、`policy`（原始基线摘要）。候选必须包含最新主线，主线前进就先重新准备候选。PR #82 合并前对照本轮七项条件，合并后仍须核实原任务中的主线读回。

```sh
python3 -I -B "$TRUSTED/local_acceptance.py" build --plan "$RUN/plan.json" --out "$RUN/build"
```

4. 每次全量执行基础前后端检查，包含完整历史检查、维护服务和双容器同版联调。原始日志与 `build.json` 留在仓外。独立执行下方全部范围的冒烟，收集产品黑盒和技术复审原件。将以下材料独立保存在 `RUN/material`。验收人应直接核实原件，不能用开发者填写的成功状态替代。

| 文件 | 核对内容 |
| --- | --- |
| `baseline.lock` | 开发前冻结的需求与验收条件，原任务、版本及复审要求一致 |
| `assembly.json` | 本轮装配清单及 `build_sha256`，取实际 `build.json` 文件摘要 |
| `context.json`、`receipts.json` | 下方的独立冒烟基准和原件索引。`assembly` 为装配清单文件摘要 |
| `candidate.json` | 按本机验收工作流准备候选原件，`phase` 为 `release`，`environment` 为 `CANDIDATE`，`version` 为完整 head。`author`、`run` 和 `assembly` 与冒烟一致。复审前将 `context_sha256` 和 `receipts_sha256` 写入候选，取前两份文件的 SHA256 小写摘要，随后用受信程序的 `review-target` 核实独立复审对象 |

```sh
python3 -I -B "$TRUSTED/local_acceptance.py" verify --plan "$RUN/plan.json" \
  --material "$RUN/material" --build "$RUN/build" --checker "$CHECKER" --out "$RUN/verify"
```

5. 只有本次正式核验正常退出，且新生成的 `verify.json` 记录 `LOCAL_CANDIDATE_CHECKED`，才进入主控合并判断。禁止用预检、构建、单项复审或旧回执代替。复核独立身份、批准确实覆盖本次变更，合并前再读两端版本并限定 PR 头提交。任何变化均重验。合并后读回 main 的提交与整树，单独核对合并结果。公司构建和真实业务另验。

## 怎样重跑仓库检查

在仓库根目录以本批完整基准运行。换批时由独立核验者提供当批可信基准。

```sh
python scripts/check_governance.py --base 7306631645d973796cc2326f08043a47438cc8da
python scripts/check_boundaries.py
python -B -m unittest discover -s scripts
```

[范围检查](../scripts/core_governance.py)看基准以来的增量、暂存区、工作区和未跟踪文件。重命名两端都计入。核对本批可写路径、已知品牌目录、公共 SDK 和 OpenAPI 路径、Core 中新增的品牌与店铺特判。没有传基准时只查本地未提交增量。存量只用于定位，不能成为新增例外的理由。

当前仅能检查已识别的路径和代码模式，动态生成的规则和间接依赖仍须复审。既有专项分支未全部绑定长期项目，不能把一次扫描称作项目隔离完成。未开启分支保护。开发分支内的程序能帮助发现错误，正式交付仍须从独立可信版本调用检查器和审批记录。

## 每次验收需要哪些证据

中台 Agent 对照[品牌目录](../backend/internal/core/management.go)、[实际开通逻辑](../backend/internal/core/management_read.go)和发布记录确认适用范围。仍需 12 份独立回执。项目、中台、公共插件各一份，其余九份对照[固定名录](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/governance/core-catalog.json)逐个核验。发现更多在用范围须扩大清单。

[公共登记](../governance/core-catalog.json)的 `retained_trees` 对应[历史工具目录](https://github.com/srinnnn/ops-platform-v2/tree/609c3fa354cc2f7880483d016bc47a812ca0b216/functions/p4/tools)中三个已确认项目的目录编号。用历史目录名匹配原始登记中的项目，项目下全部范围均保留。共四个范围，联合项目分别交两份。目录编号用于找回原件和确认归属。当前功能仍须在主线外的品牌版本与本轮公共版本组合后实际执行。旧工具和原来的测试日志不能替代同版验证。

| 应验对象 | 每份回执的最低要求 |
| --- | --- |
| 四个保留范围 | `function` 为 `result=verified`，`business` 填 `范围键/指标名=观测值`，由独立验收人先固定真实业务的预期。另核实本轮任务可读 `history=current=readable`、拒绝越权 `denial=access=denied,writes=0` 和原单恢复 `recovery=original=retained,duplicates=0` |
| 五个暂缓范围 | `entry` 为 `visible=0`，`invoke` 为 `access=denied,started=0,writes=0`，`package` 为 `included=0`，`original` 为 `tree=` 后接历史名录所在提交的根树完整编号。分别实查入口、实际发起受控调用并核实零执行和零写入、解包检查、读回原件。保留旧版历史，后续另立开发项目 |

表中等号左边为用例名，首个等号之后为完整观测值。基准和回执使用下方结构逐项填写。仍保留专项业务用例、执行记录和实测原件，程序只核对范围、原件和观测值的一致性。未完成退出时继续拦截，不能用暂缓决定当作通过依据。

[回执核对](../scripts/governance_receipts.py)在干净候选上运行。独立验收者先在仓外固定用例和预期，执行后保存每个范围的独立原件。将上面第一条命令追加 `--context <仓外基准文件> --receipts <仓外原件索引>`，两个参数须成对提供。

| 文件 | JSON 必填内容 |
| --- | --- |
| 基准 | `commit` 为候选完整提交，`run` 为本轮编号，`authors` 由独立核验者按实际贡献固定全部实现者，`assembly` 为包含环境、各模块固定版本及制品的装配清单 SHA256 小写摘要，`expected` 按范围、用例编号两级映射到具体预期观测值 |
| 范围 | 至少含 `project`、`core`、`plugin` 和原始名录 `brands` 下每个项目中的全部范围键。独立基准增加的范围也必须全部核验 |
| 索引 | `receipts` 数组每项含 `scope`、同目录原件文件名 `path` 和文件摘要 `sha256` |
| 执行原件 | `commit`、`run`、`assembly`、`scope`、实现者列表 `authors`、独立执行者 `executor`、唯一执行编号 `execution_id`、实际命令 `command`、退出码 `exit_code` 和 `cases` 数组。每项有 `case`、`status`、`expected` 和 `actual` |

只核对文件一致性。核实执行人与实现人身份、装配清单、证据来源及真实性仍需独立验收。未提供原件时仅出源码检查结果。缺少一项、跳过、错版、复用或只写“通过”都不能放行。仓内保留脱敏索引，仓外保留原件。GitHub 和公司 SIT 分别运行、分别记录。
