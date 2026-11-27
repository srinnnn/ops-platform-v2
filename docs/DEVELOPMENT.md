# 本地验证 / Local verification

同一提交的三容器集成验收覆盖 Portal、Core 与 P1–P4。固定提交、依赖、隔离环境和运行命令见[系统验收说明](../tests/system/README.md)。

The [system integration guide](../tests/system/README.md) describes the pinned three-container run, prerequisites and verification commands for all six components.

在仓库根目录执行 `python scripts/check_governance.py`、`python scripts/check_boundaries.py` 和 `python -m unittest discover -s scripts`。使用 `python scripts/select_builds.py --base <base-sha>` 检查哪些目标会因路径或契约发生变化而重新验证。

Run `python scripts/check_governance.py`, `python scripts/check_boundaries.py`, and `python -m unittest discover -s scripts` from the repository root. Use `python scripts/select_builds.py --base <base-sha>` to inspect the targets affected by path or contract changes.

- [Portal 本地构建与容器 / Portal local build and container](../frontend/docs/V2_LOCAL_CONTAINER.md)
- [Core 本地和容器验收 / Core local and container verification](../backend/docs/DEVELOPMENT.md)
- [Functions 现有启动入口 / Existing Functions entry point](../functions/README.md)
- [Functions 离线依赖和测试 / Offline dependencies and tests](../functions/docs/V2_LOCAL_VERIFICATION.md)

Linux 工作节点从根目录运行 `bash scripts/ci-target.sh frontend`、`backend` 或 `functions`。GitHub PR 检查使用同一入口。GitLab 的上游作业读取合并基线或前一提交并生成子流水线，新分支没有可用基线时验证所有目标。共享契约变化验证三个目标。公司环境的 Functions 构建须提供该环境获批的底座和离线依赖；远端通用工作节点仅运行其隔离源码回归。

On Linux workers run `bash scripts/ci-target.sh frontend`, substituting `backend` or `functions` for the other targets. GitHub PR checks use the same entry point. GitLab generates a child pipeline from the merge base or previous commit, and verifies all targets on a new branch without a comparison base. Shared contract changes verify all three targets. Company Functions image builds require the approved base and offline inputs. General-purpose remote workers run its isolated source regression.

本轮公司候选的本地构建、校验、回退与公司环境待验项见[交付矩阵](V2_COMPONENT_DELIVERY_FINAL_MATRIX.md)。 / See the [delivery matrix](V2_COMPONENT_DELIVERY_FINAL_MATRIX.md) for candidate builds, verification, rollback and pending company checks.
