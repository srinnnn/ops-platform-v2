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
