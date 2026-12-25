# 合并后稳定性报告 / Post-merge stabilization report

历史报告仅适用于当时的提交和授权。 / Findings apply only to the recorded baseline and authorization.

**PARTIAL** · `OPS_PLATFORM_V2_POST_MERGE_STABILIZATION_V1` · 2026-11-27 · 负责人 / owner 数字分身srin

## 基线与授权 / Baseline and authority

| 对象 / subject | 固定标识及实测 / observed |
| --- | --- |
| 原始导入 / Initial import | `9a2cf52b31408f55c1bdc941dd7a9c5aec655da9`. `git log --reverse --format='%H %s' 089c416..f914a12` identifies the import and subsequent changes. |
| 逐文件迁移映射 / Mapped revision | `ddaa11305d1b815612a0caa7ded9a7c483736990`, tree `efb74f91b9a4f02945e55d7235417aac000a68eb`. |
| 验收源码与合并 / Accepted source and merge | PR #1 Head `f914a1251eb21a45e20f68f085b460f2886f86ad`; application main `9eb7f29127a1483a928f66dc8ef6a37520a6f1f1`. `git show -s --format='%H %P %T' 9eb7f29` confirms the accepted revision as the second parent. Both trees equal `0462953b2350d12d04ea06d8db8fe0867c138a66`. |
| 主线文档 / Registered architecture | `gh pr view 32 --repo srinnnn/ops-platform-docs --json state,mergeCommit` returned MERGED at `d120494610f15a7ecb8da3e992ed91550ed428d1`. `git ls-tree -r d120494 -- '05_决策_DECISIONS/架构决策_ADR/ADR-024.md'` returns blob `27ab8f6160b7966518a2fbc89d28c7933985ac20`. Index lists APPROVED. |
| 开发规则 / Installed workflow | `software-delivery-control` 1.6.4. MANIFEST SHA256 `917161052799417cd581ea75ee52d352d97e877d1786b68ac17c5e5fb4b2ca4d` matches documentation-center AGENTS. `python -B -X utf8 scripts/validate_skill.py --skill-root . --expected-version 1.6.4 --json` in the installed package returned PASS, 83 files, zero errors. |
| 本次交付 / Delivery | Functional branch `codex/post-merge-stabilization-v1`, clean at creation from the merge SHA. `gh api repos/srinnnn/ops-platform-v2/branches/main --jq '{protected,sha:.commit.sha}'` returned false and the merge SHA. Independent final review and merge decision belong to ChatGPT as designated by the owner. |

本轮依据已登记的 ADR-020、023、024 和已批准的 V1.1 设计基线核验构建及配置；文档中心 `02_业务_BUSINESS/P1_DATA.md` 至 `P4_REVIEW.md` 的业务描述仍标 DRAFT。本次交付范围为开发验证和 Draft PR。/ Verified the delivery surface against the approved architecture and ADRs. The four domain descriptions remain drafts. This task covers isolated validation and a draft change set.

## M1 七仓来源 / Seven-repository provenance

在干净工作区，将归档映射与原仓 Git 对象、映射版本、验收版本和合并版本逐文件对照。/ From the repository root, verify the archived map and retained mirrors using the object IDs themselves. The optional TSV is created at a new path.

```sh
python -B scripts/verify_migration_map.py --map "$MIGRATION_MAP" --mirrors "$SOURCE_MIRRORS" --inventory "$NEW_TSV"
python -B scripts/check_boundaries.py
python -B scripts/check_governance.py --base 9eb7f29127a1483a928f66dc8ef6a37520a6f1f1
```

`MIGRATION_MAP` 为归档的 `V2-file-migration-map.json`，SHA256 `f29fa6418e7782687f8a555dc54f6f3313ec8d1081b129a5af70d885ae98eb32`。`SOURCE_MIRRORS` 下每仓使用 `<repository>.git`。新建的 1,308 行清单 `V2-merged-file-map.tsv` 的 SHA256 为 `8d9ebfc8f133f6b9de9fa21878c87e25305fcd3fe13d0b8775e92efeb0ac7b85`。/ The TSV binds every merged path to its blob and available donor identity, plus the last post-map change where applicable. These are reproducible byte hashes for the controlled evidence files.

| 来源 / source | 迁移时的源码 / selected revision and scope | 去向 / disposition |
| --- | --- | --- |
| ops-platform-docs | main `b0182f6aafc7283f1633c4578684c82032810034`; ADR branch `dd4eb7daf1d92eb940f7ecc4d28ddc859c204d77` | 文档中心保留，主线登记见上 / retained in the authoritative documentation repository. |
| ops-portal | `ca0024b1f832e850930db5ac3635ab21b49e74ee`; P2 UI `f811af99a30f9db047d690f6db925a3575ca1395` | `frontend/`, `frontend/modules/p2-image/` |
| ops-core | `65026ca183027269e687413326359e7913b1aa9e` | `backend/` |
| ops-p1-data | shared `35e388203e78bf37d3c0528e91bde87096adade5` · P3 `8f8766fe207b847ad6d9080f7a0b940cf3a58f06` · [专项版本 / Project revision](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/docs/POST_MERGE_STABILIZATION_REPORT.md#L35) | `functions/`, `functions/p3/` · 专项目录见原件 / See the linked source for project paths |
| ops-p2-image | `1fafce36618492e26024517d75ebe2e26ce96f1c` | `functions/p2-image/` |
| ops-p3-config | `11eddaecab8644395815b161331f82557caf8f02` | 原设计保留，执行代码来自共享仓 / design retained; runtime comes from the shared repository. |
| ops-p4-review | `b8a89311b476b2854508b5cd6f0ea33e89181b48` | 原设计保留，复查实现位于 `functions/p4/` / design retained; review runtime resides in Functions. |

七仓共 258 个按仓去重的来源版本已解析；1,298 条原映射包含 1,202 个相同文件、51 个适配和 45 个新增。逐项核对了所选来源子树中未纳入目标的 89 条路径记录。合并树另有 10 个新增和 24 个修改路径，逐一可追溯到四个后续提交。未发现映射漏项、重复目标、大小写冲突或未归属的后续变更。/ The audit resolved 258 source refs counted per repository, reconciled all 89 source paths explicitly held outside the selected target, and traced the 34 post-map changes. See `governance/source-refs.json` and `governance/source-history.json` for original mains and branch history.

规则路径为根目录、`frontend/`、`backend/`、`functions/` 及其 `p1_platform/`、`p2-image/`、`p3/`、`p4/` 下的八份 `AGENTS.md`。源码边界检查覆盖 259 个 Functions 模块；治理检查通过两个双语文档对和七仓身份。/ All eight rule files resolve. Static checks covered the three build contexts, Core imports and 259 Functions modules. For initialization, tenancy and migration evidence, see checks S4–S5 in the [SIT checklist](SIT_DEPLOYMENT_READINESS.md).

## M2–M5 验证与交付 / Verification and delivery

| 对象 / subject | 已验证 / verified | 缺口 / outstanding |
| --- | --- | --- |
| 三目标构建 / Three targets | Portal 离线安装、类型检查、287 个测试、构建及 P2 的 10 个测试；Core 依赖、测试、vet 和 Linux/amd64 编译。Portal offline build and native Core build completed. [构建矩阵 / Build matrix](THREE_TARGET_BUILD_MATRIX.md) | 正式 BEE/ACR 作业和三个候选 RepoDigest 待获取 / corporate builder results and registry digests pending. |
| Functions 正式镜像准备 / Formal Functions inputs | 已核验 P1、P4 和基础兼容包 337 项 SHA256。正式入口改为显式选择配置，独立保留 P2、P3 运行条件。337 controlled package hashes verified. [镜像准备 / Image readiness](FUNCTIONS_PRODUCTION_IMAGE_READINESS.md) | 四域正式镜像仍缺 P2 的正式依赖闭包及装配、启动和路由；正式镜像内容与目标平台签名检查需用实际制品验收。Formal P2 integration and company build/inspection remain open. |
| 系统与数据 / System and data | 26 品牌隔离 SQLite 回归通过，未分配员工可见 0 个品牌，重放写入 0。历史同树运行的容器和请求回执已从 GitHub 作业日志回读。26-brand fixture and isolation checks passed. | 需在授权 SIT 验证 DB、NAS、UAC 回调、员工许可/拒绝及回滚 / site DB, NAS, real employee identity, negative permissions and restoration pending. |
| 交付治理 / Governance | 本 PR 准备合并后修复和证据供独立审核。This draft carries delivery-path fixes and evidence. | `PRODUCTION_RELEASE=NOT_GRANTED`, `PRODUCTION_DEPLOYED=NOT_RUN`, `LIVE=NOT_RUN`. |

**已验收镜像 / Accepted integration images.** 以下为源码 `f914a12` 在托管系统作业中实际运行的镜像配置摘要。通过 GitHub job logs 回读每个容器的镜像 ID、零重启状态、源码 SHA、28 个 HTTP 及 8 个 Chrome 检查。该运行绑定合并前的准确提交。/ These are historical runtime image IDs for the accepted source. Corporate registry digests for the merge commit and this draft remain pending. [系统作业 / System job](https://github.com/srinnnn/ops-platform-v2/actions/runs/45926064342/job/140267585294)

| 镜像 / image | 集成运行配置摘要 / integration image config digest |
| --- | --- |
| Frontend / Portal | `sha256:5cf311eee9cf9f50148e44ef03f3f691727e6dbfdc4ba6a7555ebb7933f4aee1` |
| Backend / Core | `sha256:6664289f74294bdc8e3962af5ddb1e10927dc779f616e1a091e9c08c82e09d3f` |
| Functions / P1–P4 | `sha256:4e9c8ffde0a27916a94b4d737b9255c7d0f02cdfb074d821582b5e07ecc5e04a` |

**必须修复 / Required before six-component SIT acceptance.** Reconcile the standalone P2 Debian runtime with the selected formal Functions base, deliver its approved dependency closure and startup configuration, and complete P2/P3 same-origin Portal routing with production-equivalent authorization. 完成后由获准的 BEE 构建流程回读三个正式候选摘要并验证实际层内容。逐步验收方法见三份专项报告。

**可以延期 / Deferred.** 历史仓清理、额外独立报表品牌接入及现有冻结契约的改造均在本轮范围之外。Historical repository cleanup, additional pilots and changes to frozen contracts have no dependency on this evidence delivery.

**下一阶段 / Next stage.** ChatGPT 独立审核本 PR 的完整 diff、构建证据及风险分类，再决定修复或合并。随后按 SIT 报告取得已批准的环境输入与回滚点。/ Submit the branch and evidence for independent review. The authorized site owner can then verify the approved inputs, pinned images and rollback point before requesting a separate SIT run.
