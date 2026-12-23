# 中台由谁维护，怎样验证一次变更

[回到首页](../README.md) · [中台 Agent](../AGENTS.md#core-owner) · [能力和调用方](SDK-INVENTORY.md) · [本批验收条件](../.srin/tasks/core-governance/REQUIREMENTS.md) · [核验记录](../.srin/tasks/core-governance/TASK_STATE.md)

中台由 [main](https://github.com/srinnnn/ops-platform-v2/tree/main) 维护。已授权的 [codex/core-governance](https://github.com/srinnnn/ops-platform-v2/tree/codex/core-governance) 承接中台治理、[公共能力提取](../.srin/tasks/platform-plugin-sdk/REQUIREMENTS.md)和[本地验收](../.srin/tasks/local-acceptance/REQUIREMENTS.md)。初始对照为 [73066316](https://github.com/srinnnn/ops-platform-v2/commit/7306631645d973796cc2326f08043a47438cc8da)。交接时再核实远端、工作树、[项目记忆](../.srin/MEMORY.md)和同名任务。

## 先确定谁可以改

| 请求 | 开发位置与核对办法 |
| --- | --- |
| 身份、权限、组织与品牌、通用任务、文件、日志、通知 | 中台维护。[能力目录](../governance/core-catalog.json)按职责配对实现和测试。未经授权的应用、店铺或操作不得自动开通 |
| 核价、报表、素材、配置等业务 | 品牌在自己的长期分支按需调用 P1–P4。公共层不增加某品牌专用判断。只有已发布且实际可用的接口，才能作为可复用 SDK 登记 |
| 现有接口无法满足 | 先举证调用方、版本、实测输入输出和组合调用为何不可行，再按[逐项审批](SDK-GOVERNANCE-PLAN.md#approval)办理。普通检查没有自填批准的参数。未获准不得改公共 SDK |
| 采集或传输 | 浏览器插件只做授权范围内的接单、采集、上传、下载与回传。业务规则和原始输入重算留在中台。沿用原单，结果不明时先核实，禁止重发冒充恢复 |

### 现有分支核对

以下是2026-12-23 核对的远端快照，提交数相对 `73066316` 计算。中台 Agent 负责更新归属，品牌和插件 Agent 从自己的工作分支确认未合入代码、任务和在用版本。每次新建工作树都要本人确认。表中的专项分支暂不直接指定为长期分支。

| 分支和当时的头提交 | 主线缺少的提交数 | 本批处理 |
| --- | ---: | --- |
| [codex/ops-v2-rule-guards](https://github.com/srinnnn/ops-platform-v2/tree/b52149516afc4617a3df779d663ab012fc1d0960) | 1 | 本机规则和受信检查须单独复核，未引入该分支的脚本 |
| [codex/sdk-governance-plan](https://github.com/srinnnn/ops-platform-v2/tree/0b69c110850d4ea8dc9f05863f8d1b2e81e078c9) | 2 | 保留原稿，更新后的[实施顺序](SDK-GOVERNANCE-PLAN.md#roadmap)以中台先行为准 |
| [codex/afhco-promotion-deadline](https://github.com/srinnnn/ops-platform-v2/tree/05a3204d0ee9561c990862471288b8ea4ca27d32) · [codex/p3-afhco-clearance-config](https://github.com/srinnnn/ops-platform-v2/tree/65e68d031b3a65f82ebbc255160cf6dd4baa388d) | 1、6 | AF/HCO 同项目，分别保留活动与配置专项 |
| [codex/aape-bape-promo-config](https://github.com/srinnnn/ops-platform-v2/tree/df82997e7d988154169384bb64a2e3814acae2fc) | 26 | 先拆清共享配置和两个品牌的归属 |
| [codex/bape-connection-1223](https://github.com/srinnnn/ops-platform-v2/tree/e59286fc38bc46d8d96f83956462872467406f91) · [codex/rituals-plugin-1222](https://github.com/srinnnn/ops-platform-v2/tree/a825770773909cf680abf29abf2df4383fcdc6ec) | 31、19 | 分开核实采集、公共插件和在研业务，保留现场 |
| [codex/rapido-platform-complete](https://github.com/srinnnn/ops-platform-v2/tree/003119fb9da1983de581cfd0e1b9f47addda6b58) | 0 | 主线已包含该节点，不能据此恢复旧支线开发 |
| [codex/tb-channel-weekly-report](https://github.com/srinnnn/ops-platform-v2/tree/de555b02ca5cd0d22246fb324a6c4bcc213cadcf) | 5 | 单周报表另行核实，不能按渠道名称推定品牌 |

### 现存依赖怎样迁出

- [Core 授权与派单](../backend/internal/core/released_review.go)里的品牌、应用、店铺映射仍被复查任务依赖。后续由中台核实通用登记和权限校验，品牌维护映射。迁移前须保留旧任务、原始证据、权限拒绝和历史读回。
- [工作站授权范围](../backend/internal/core/task_workspace_scope.go)、[工作站接入](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/frontend/frontend/src/workspace/reviewEnrollment.ts)和 [P4 业务入口](../functions/p4/pilot.py)分别维护固定范围。逐项对照实际开通、授权和处理能力，避免一个入口开放后另一个仍拒绝。
- [插件识别商家](../frontend/anf-extension/extension/merchant-context.mjs)与[品牌采集测试](../frontend/anf-extension/test/merchant-context.test.mjs)仍在公共插件目录。先核对每个适配器的消息、来源和可见页面，再拆分归属。当前未完成独立构建和版本组合。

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

中台 Agent 对照[品牌目录](../backend/internal/core/management.go)、[实际开通逻辑](../backend/internal/core/management_read.go)和发布记录确认适用范围。仓内最低范围是专项与项目回归、Core、公共插件和 8 个品牌项目的 9 个业务范围。AF（ANF）和 HCO 各交一份。另外包括 AAPE、BAPE、碧柔、Columbia、Nespresso、RAPIDO、RITUALS。目录中的插件测试可验证局部行为，仍须逐项目核对核心任务、历史、拒绝与恢复。发现更多在用范围须扩大清单。

[回执核对](../scripts/governance_receipts.py)在干净候选上运行。独立验收者先在仓外固定用例和预期，执行后保存每个范围的独立原件。将上面第一条命令追加 `--context <仓外基准文件> --receipts <仓外原件索引>`，两个参数须成对提供。

| 文件 | JSON 必填内容 |
| --- | --- |
| 基准 | `commit` 为候选完整提交，`run` 为本轮编号，`authors` 由独立核验者按实际贡献固定全部实现者，`assembly` 为包含环境、各模块固定版本及制品的装配清单 SHA256 小写摘要，`expected` 按范围、用例编号两级映射到具体预期观测值 |
| 范围 | 至少含 `project`、`core`、`plugin`、`anf`、`hco`、`aape`、`bape`、`biore`、`columbia`、`nespresso`、`rapido`、`rituals`。独立基准增加的范围也必须全部核验 |
| 索引 | `receipts` 数组每项含 `scope`、同目录原件文件名 `path` 和文件摘要 `sha256` |
| 执行原件 | `commit`、`run`、`assembly`、`scope`、实现者列表 `authors`、独立执行者 `executor`、唯一执行编号 `execution_id`、实际命令 `command`、退出码 `exit_code` 和 `cases` 数组。每项有 `case`、`status`、`expected` 和 `actual` |

只核对文件一致性。核实执行人与实现人身份、装配清单、证据来源及真实性仍需独立验收。未提供原件时仅出源码检查结果。缺少一项、跳过、错版、复用或只写“通过”都不能放行。仓内保留脱敏索引，仓外保留原件。GitHub 和公司 SIT 分别运行、分别记录。
