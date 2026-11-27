# Core 交付准备 / Core delivery readiness

**PARTIAL** · 本地流水线通过，真实镜像标签唯一性和回退摘要仍待核实。 / The offline pipeline tests passed. Registry tag uniqueness and the actual rollback digest still need verification.

| 身份 / Identity | 固定值 / Pinned value |
| --- | --- |
| GitHub SOURCE_SHA | `0de3a759a31194307e445543cdf1eaebce6414bd` |
| SOURCE_TREE_ID (`backend/`) | `6a211fc622b01f6eeed9113cf8d5f2acc5398e75` |
| TARGET_BASE_SHA | `a8e143dcf3c58693955359bd678b1981e7a57077` |
| DELIVERY_SHA（已冻结 / frozen） | `f073acfbcc7730f81bfefe7616d251cd9144ab5c` |
| 新候选 / Child candidate | `1788ca9a5e64c78f71f095d6827ca139a9d1ae06` · `codex/core-delivery-readiness` |

公司 `main` 构建继续使用仓根 `./`。逐文件比较 50/50 个公司独有路径的 Git 模式和对象与公司基线完全一致，SIT 配置及发布文件保留。固定候选中移除共享节点批量删镜像的修复保留。本轮修改 `Jenkinsfile`、`scripts/test_bee_host_pipeline.py`、`docs/CHANGELOG.md`，无新增路径。 / The company `main` build still uses root context `./`. All 50 company-only paths matched the baseline by mode and object ID. SIT and release files and the shared-node cleanup fix remain intact. The three paths listed above were modified. [Exact child delta](review-evidence/component-remediation/core.patch)

- **验证 / Verified.** Windows Git Bash 替身流水线 6/6，通过编译顺序、仓根上下文、版本、推送失败停止、镜像读回 ID、缺失或异常摘要及多匹配拒绝、完整摘要归档验证。测试隔离了 Docker 和 Registry。 / Six Windows Git Bash fixture tests passed, covering build ordering, root context, source-version gate, no retry after push failure, image ID read-back, missing/invalid/ambiguous digests and the archived full reference.
- **标签 / Tags.** 既有发布链按提交前七位选择版本。本轮保留该消费者契约，镜像命名空间与完整源码版本仍用于核对。七位前缀有碰撞可能，历史标签全集、写入主体和不可变策略为 UNKNOWN。真实唯一性仍待核实。 / The existing release chain consumes seven-character tags. This compatible format can collide. Registry tag inventory, other writers and immutability policy remain unknown.
- **回滚 / Rollback.** 本轮流水线新增 `rollback-image.txt`，归档已回读目标镜像的完整仓名和 SHA256 摘要。回滚使用上一次真实部署保留的摘要和配置，代码需回退时从子提交做受审反向提交。当前构建、镜像及实际回滚未运行。 / The pipeline archives the verified image reference with the full repository and SHA256. Restore the prior deployed image digest and configuration, and use a reviewed revert when a source rollback is required. No company build, registry or rollback run was performed.

## 第二轮 / Round 2

**PARTIAL。** 离线流水线和独立复审通过。公司 Registry 的标签全集、写入者、实际覆盖行为、不可变策略以及已部署回退摘要仍为 UNKNOWN。 / The offline pipeline tests and independent re-review passed. The registry's tag inventory, writers, overwrite behavior, immutability and deployed rollback digest remain unknown.

- **最终候选 / Final candidate** `600f30007702e0dea8cabb92c212bb53ac54ea3a`，父提交 `1788ca9a5e64c78f71f095d6827ca139a9d1ae06`。修改 `Jenkinsfile`、`scripts/test_bee_host_pipeline.py` 和 `docs/CHANGELOG.md`。50 个公司独有路径及已有共享节点修复均保留。 / This child modifies the three listed paths and retains all 50 corporate-only paths and the shared-node fix.
- **标签策略 / Tag compatibility.** 发布继续使用七位标签，标签空间为 28 位。先拉取目标标签，标签已存在或无法可靠判断缺失时停止。只有明确指向目标标签的已识别 `manifest unknown` 格式能继续。当前故意拒绝其他输出格式，需用目标 BEE daemon 回执确认兼容。前置读取与推送有竞态，公司不可变策略和实际写入者仍是放行条件。若日后迁移完整 SHA，先让消费者验证完整摘要或完整 SHA，再迁移发布记录和回滚引用，最后决定是否撤掉短标签。 / Preserve the 28-bit short-tag space. A successful lookup or ambiguous missing response stops publication. Only known explicit target-specific `manifest unknown` formats proceed. Confirm the target daemon's reply. The preflight and push are not atomic, so registry immutability and writer evidence remain required. For a future full-SHA migration, validate digest or full-SHA support first, then migrate release and rollback consumers before retiring short tags.
- **回滚 / Rollback.** 单次推送之后，比较推送回执、标签拉取回执、唯一的预期仓 `RepoDigest`、摘要拉取回执和镜像 ID。归档将完整摘要和本次构建源码信息绑定，构建失败不会归档旧工作区凭据。以前的 Jenkins 构建归档各自保留，仍遵循原有轮替。实际回滚使用已部署版本记录中的摘要和配置。 / Bind the single push receipt, tag pull, unique expected repository digest, digest pull and image ID. The build archives the digest with source metadata only on verified success. Earlier archives follow existing retention. Rollback uses the digest and configuration of the deployed version.
- **验收 / Verification.** 公司候选与 GitHub 源分别通过 9 项 Windows Git Bash Docker/Registry 替身测试。覆盖正常推拉、七位碰撞、权限未知、构建/推送失败、错误和多重摘要、历史证据保留及无重推。独立审核发现原 CLI 会混淆权限与缺失，并指出软链路径风险，两项已修复且由审核者独立复跑。 / Both the company candidate and GitHub counterpart passed nine Windows Git Bash stub tests covering push/readback, collision, unknown access, failure, digest validation, archival isolation and no retry. Independent review verified the corrections for ambiguous missing-image responses and symlink checks before cleanup.
