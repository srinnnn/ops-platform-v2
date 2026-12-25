# V2.0 三仓本地适配与远程访问审核 / Local component delivery and remote access review

代码审核基线为 `913271b2e61e473ad2a5b022165a04005a35e446`。新增的[复审证据目录](https://github.com/srinnnn/ops-platform-v2/blob/60beb188f4c80c54ec33a9f03acc9ace79bdfd01/docs/review-evidence/pr-3/README.md)提供三份真实差异、提交与文件校验清单、Functions 原始和适配脚本以及 BEE 只读记录。三个补丁均已从公司父树回放并精确还原候选树。P2 工作台产物、P2/P3 正式代理、BEE 有效触发规则及镜像仓标签策略仍待完成或核实。

The [review packet](https://github.com/srinnnn/ops-platform-v2/blob/60beb188f4c80c54ec33a9f03acc9ace79bdfd01/docs/review-evidence/pr-3/README.md) binds all three replayed patches to the fixed candidate trees. It includes full Functions builder snapshots and distinguishes historical BEE evidence from current access and policy gaps. The P2 build output and formal P2/P3 proxy routes remain open.

`OPS_PLATFORM_V2_REMOTE_ACCESS_AND_DELIVERY_POLICY_V1` · 2026-11-27 北京时间 / Asia/Shanghai

**本地候选已准备，独立审核待办，公司写入阻断。 / Local candidates prepared; independent review pending; corporate writes blocked.** GitHub 统一源 `srinnnn/ops-platform-v2:main` 为 `5f7123152cb2d9bba3d0b529a959e197868a4ea5`，根 tree 为 `5b16822df67ef86a165566de5d4aadbb972450d5`。通过已认证的 GitLab 分支 API 分别回读三个构建分支的当前提交，与既有审定基线全部一致。复用上轮 293 条差异清单，在 Windows 上准备了本轮选定的文件变更。 / All three live corporate build refs matched their reviewed bases. This preparation uses the existing 293-path reconciliation.

## 实际交付提交 / Local delivery commits

| GitLab 仓与构建分支 / Project and build branch | SOURCE_TREE_ID | TARGET_BASE_SHA | DELIVERY_SHA（仅本地 / local only） | 新增 / 修改 / 删除 |
| --- | --- | --- | --- | ---: |
| ops-portal · build/portal-bee-static-build | `6e5739ddf287f6aab7c8fb987f16536dc27fb825` | `b7280e59ac26254374eb823ec9bbf31544cf3d77` | `6e11b7f8924a155446ae66223cfd4d3b06ab57bc` | 28 / 3 / 0 |
| ops-core · main | `6a211fc622b01f6eeed9113cf8d5f2acc5398e75` | `a8e143dcf3c58693955359bd678b1981e7a57077` | `f073acfbcc7730f81bfefe7616d251cd9144ab5c` | 0 / 3 / 0 |
| ops-p1-data · master | `741117a86e189f045cd92bc1142c8da7b5eb0ecd` | `9506c48e2dbac039004bf4e59f1264b1b16a88e3` | `32ebda0b277c7e8eab72092769f0f18d36bcf27d` | 20 / 10 / 0 |

每个 DELIVERY_SHA 的直接父提交均为同一行的 TARGET_BASE_SHA。公司 Functions 默认分支为 `main`，本次候选基于既有 BEE `master`。三个 Windows 审核仓含基线和候选的全部跟踪文件；本地历史在基线处有浅边界。三份 `git fsck --connectivity-only` 通过。 / Each candidate has the live company base as its direct parent. The independent, shallow Windows repositories contain the full tracked snapshots and passed Git connectivity checks.

[逐文件映射 / File mapping](component-delivery-map.json) 记录本轮每个改动的目标路径、来源路径和源/基线/交付对象 ID。公司保留清单另存本地，映射内记录 SHA256。Portal 公司独有路径为 0；Core 50/50 内容与模式不变；Functions 保留全部 36 个，35 个内容与模式不变，1 个公司构建脚本适配。 / The map records the actual candidate delta. The local retention inventories cover every previously identified corporate-only path.

四个本地提交范围经 Gitleaks 8.30.1 按仓库规则扫描，无命中。Portal 的 Git 空白检查在三个按来源原样引入的 P2 文件中提示已有文件尾空行（`collage.js`、`index.html`、`wireframe.js`）；三者逐一匹配固定源码 blob。其余检查范围通过。 / Secret scanning found no matches in the review and three delivery deltas. The Portal diff reports inherited blank lines at EOF in three source-identical P2 assets; other checked paths passed.

## 三仓验证 / Component validation

**Portal。** 保留公司根 Jenkinsfile、Node 24 与 pnpm 11.19.0 配置，以及 Nginx、SIT 和 ACR 参数。Node 24.19.0、Vite 6.3.5 本地生产模式构建生成 22 个文件；P3 开发代理定向测试 3/3 通过。27 个 P2 模块源文件进入候选。实际构建产物缺少 P2 工作台入口，模块按本地 origin 挂载；公司 Nginx 中 Core、P4、P1 路由已存在，P2/P3 API 仍落入通用 503。继续单独审核工作台打包、静态挂载、同源路由、Core 授权与 CSRF 后再考虑开通。 / The Portal candidate preserves the company build and proxy configuration. Its static build and three dev-proxy checks passed. Company routing and the built bundle still lack the P2 workbench and the required production P2/P3 API routes.

**Core。** 公司仓根执行路径保持，移除共享节点批量删除 Docker 镜像的命令。SIT 配置及 49 个发布文件均保留。6 个公司流水线定向用例通过；Go、Docker 和 registry 为测试替身。 / Six host-pipeline regression cases passed with test doubles. The local candidate retains the SIT configuration, release files, root build context and existing registry receipt logic.

**Functions（历史适配，不用于当前验收 / Historical adapter only）** 固定原脚本 blob `2312672bca5cffda5e8d380c49e0b4ead4d21391`，本地应用[历史构建适配补丁](https://github.com/srinnnn/ops-platform-v2/tree/c12357f26c3d43b2e4ee5d71b54137bbc8dff650/functions/delivery/p4)后为 `d7d280f9a5125b27d0ec7e37e82d9599895478a4`。P4 发布路径校验 `master` 且无 MR 标识；沿用原 Jenkinsfile、双 registry 推送条件、digest 回读与 P4 试点。镜像使用批准的基础镜像 digest、`p4_runtime` 命名上下文和只读配置挂载，P1/P4 试点另传 `p1_runtime`、`p1_base_compat`。实际对本地受控包核验 SHA256，P4 29/29、P1 306/306、基础兼容包 2/2。 / The adapter connected offline, verified inputs to the real corporate build driver and retained registry receipt verification. Both targets were exercised with a recording Docker substitute. The P1/P4 pilot exited before publication.

`git apply --check` 和 Bash 语法检查通过。六种错误输入（错误分支、MR、基础镜像无效、缺 P4 或 P1 目录、未知 target）均在替身构建前拒绝。公司候选上的离线输入单测 4/4、共享监听器/P3 定向测试 5/5 通过。P3 默认关闭，启用依赖 Core 员工会话与权限校验。 / The corporate candidate passed four offline verifier tests and five synthetic shared-listener/P3 tests. Source inclusion retains P3's opt-in Core authorization contract.

P2 的正式工作台和服务需要另行绑定 Portal 同源装配、Python ABI、CPU 推理依赖、模型和离线传递依赖清单。当前 P1/P4 的 Alpine/Python 3.12 输入与 P2 现有 Debian/Python 3.13 配方不同。保留 `p4-only`、P1/P4 `sit-pilots`、合成四域 `Dockerfile.integration` 和正式四域候选四项记录。此次没有正式四域镜像 digest。 / Formal P2 needs a compatible runtime, approved model and offline dependency closure. The synthetic four-domain image does not supply a formal release receipt. BEE node support for Python 3.11+, named BuildKit contexts, base-image availability and read-only workspace mounts is still unverified.

补丁的 `--network=none` 约束 Dockerfile 的 RUN 步骤，`--pull=false` 仍要求构建器能解析固定基础镜像。以上离线验证覆盖受控包和参数，完整的无网络容器构建仍待有授权的等价环境验证。 / Build-step network isolation does not guarantee offline resolution of the pinned base image. Offline evidence here covers package bytes and arguments; an actual image build is pending.

## 触发证据与回执 / Trigger evidence and receipts

三份保存的 Jenkins 索引日志均显示探测到变更、满足分支条件并记录 `Did not schedule build`。三个成功构建的 BEE 来源为 CLI，`schedule_rule` 为 null。Portal、Core 已有接收 push/MR 的 BEE hook；P1 hook 上轮返回 403，本轮未重试。对已有 Jenkins controller 地址的一次只读元数据查询遇到 TLS 认证错误，已停止；原证据没有解释控制器级 Poll SCM、其他索引规则或生产下游。 / The observed indexing decisions apply to those three events. Effective controller scheduling, the BEE receiver's queueing policy, production subscriptions, registry writers and tag immutability remain UNKNOWN.

| 仓 / Target | 既有 BEE 编号 / Historical build | 实际历史 checkout | 已验证的历史上海 ACR manifest digest |
| --- | --- | --- | --- |
| Portal | #24 · 1347186 | `b7280e59ac26254374eb823ec9bbf31544cf3d77` | `sha256:f5f7cca289a04feb034bf8ce94cc72b3279ddc51ae95ecf7743c2338ab18d438` |
| Core | #40 · 1347813 | `a8e143dcf3c58693955359bd678b1981e7a57077` | `sha256:50d97461d8f4cd3d55ceecc0a863016cd84874f3938996230128ffcea4a76fcc` |
| Functions P4-only | #23 · 1347187 | `9506c48e2dbac039004bf4e59f1264b1b16a88e3` | `sha256:69efc2c8a2ceaed1013023eeb5aed9ca01042c8924965bcef58c4ff2688a1be6` |

本轮三个候选的公司构建号、实际 BEE checkout、Harbor/ACR digest 均为 `NOT_RUN`。本地验证按组件记录，真实容器构建、三仓 SIT 部署及生产上线均未执行。GitHub Draft PR 仅使用本轮获准的独立审核分支，其 Actions 范围限 GitHub 验证。公司 GitLab、hook、Job、镜像、部署和服务器终端写入均未授权。 / Historical receipts identify only earlier builds. The new candidates have no BEE build or registry receipts.

## 独立审核与回退 / Independent review and rollback

审核时，对每仓执行 `git rev-parse HEAD HEAD^`、`git diff --name-status HEAD^ HEAD`、`git diff --check HEAD^ HEAD`，对照逐文件映射和本地对象。实际本地候选是上轮方案的部分实施；审阅时需分别决定本轮范围及功能缺口。只读查明 P1 hook、三个 Job 的索引/轮询、BEE 入队与下游绑定、Harbor/ACR 写入者和 tag 策略，再决定各仓是否授予正式写入。 / Inspect each actual local candidate and the evidence relevant to that component. Recheck remote drift and determine write authorization separately after review.

三个提交均未发布，当前回退位置即各自 TARGET_BASE_SHA。后续如获准交付，使用基于当前目标历史的反向提交，经独立审核再行授权；镜像回退必须按对应组件的已验完整 digest 和实际下游单独批准。Functions 如单边 registry 发布成功，先读回 Harbor 和 ACR，再决定恢复操作。 / Each retained base is the recovery point for the unpushed local candidate. After any future delivery, review a revert on the then-current branch and authorize image or deployment rollback separately by digest.
