# 本地验证 / Local verification

开始后续工作先读[基础边界](../governance/zh-CN/foundation-boundary.md)，沿用[模块任务卡](templates/MODULE_DELIVERY.md)。默认先完成Portal+Core及单模块本地闭环，再分别进入已授权SIT和生产准备；下文三容器/四域说明仅为保留的历史专项验收入口，不是默认交付要求。 / Read the [foundation guide](../governance/en-US/foundation-boundary.md) first. Legacy multi-domain instructions below are retained specialist checks, not the default release requirement.

同一提交的三容器集成验收覆盖 Portal、Core 与 P1–P4。固定提交、依赖、隔离环境和运行命令见[系统验收说明](../tests/system/README.md)。

The [system integration guide](../tests/system/README.md) describes the pinned three-container run, prerequisites and verification commands for all six components.

在仓库根目录执行 `python scripts/check_governance.py`、`python scripts/check_boundaries.py` 和 `python -m unittest discover -s scripts`。使用 `python scripts/select_builds.py --base <base-sha>` 检查哪些目标会因路径或契约发生变化而重新验证。

Run `python scripts/check_governance.py`, `python scripts/check_boundaries.py`, and `python -m unittest discover -s scripts` from the repository root. Use `python scripts/select_builds.py --base <base-sha>` to inspect the targets affected by path or contract changes.

- [Portal 本地构建与容器 / Portal local build and container](../frontend/docs/V2_LOCAL_CONTAINER.md)
- [Core 本地和容器验收 / Core local and container verification](../backend/docs/DEVELOPMENT.md)
- [Functions 现有启动入口 / Existing Functions entry point](../functions/README.md)
- [Functions 离线依赖和测试 / Offline dependencies and tests](../functions/docs/V2_LOCAL_VERIFICATION.md)

RAPIDO 中台候选用[合成回环联调](../functions/p4/integration/test_rapido_platform_http.py)核对员工权限、版本冲突、只读任务与报告。另测[优惠券原单和归档](../functions/p4/integration/test_chrome_coupon_http.py)。工作台与插件按[原入口](RAPIDO_PROMOTION_REVIEW_PLAN.md)独立验收。不得把模拟商城或接口回执当作实店验证。

Use synthetic loopback tests for RAPIDO authorization, version changes, reports and coupon archives. Verify the workbench and extension separately. Live merchant acceptance requires its own evidence.

Linux 工作节点从根目录运行 `bash scripts/ci-target.sh frontend`、`backend` 或 `functions`。GitHub PR 检查使用同一入口。GitLab 的上游作业读取合并基线或前一提交并生成子流水线，新分支没有可用基线时验证所有目标。共享契约变化验证三个目标。公司环境的 Functions 构建须提供该环境获批的底座和离线依赖；远端通用工作节点仅运行其隔离源码回归。

On Linux workers run `bash scripts/ci-target.sh frontend`, substituting `backend` or `functions` for the other targets. GitHub PR checks use the same entry point. GitLab generates a child pipeline from the merge base or previous commit, and verifies all targets on a new branch without a comparison base. Shared contract changes verify all three targets. Company Functions image builds require the approved base and offline inputs. General-purpose remote workers run its isolated source regression.


## V2.0 基础平台 CI

默认 GitHub 检查采用 `select_builds.py --base-platform`，仅选择 Portal 与 Core；全量安全扫描、治理、边界和交付来源检查保留。`ci-target.sh frontend --base-platform` 保留类型检查、前端测试和构建，双回执开关为 true；`ci-target.sh backend --base-platform` 复用公司基础测试必选清单并补任务通知、显示名及密钥回归，执行 baseplatform 检查与构建。无公司受控配置的 bundled-profile 测试不在 GitHub 中冒充通过，也不生成替代 SIT 配置。

`scripts/base-system.sh` 仅供干净、固定 SHA 的 Linux CI 使用：以临时专用上下文构建同源 Portal/Core 镜像，使用无外网的双容器、合成 SQLite、临时本地 HTTPS 证书，验证首页、同源 Core 鉴权以及历史 API/深链拒绝；不启动 Functions，不替代真实 UAC、PostgreSQL 迁移或 SIT 验收。公司 `.dockerignore` 保持原样。

历史 Functions 测试及 `tests/system/run-linux.sh` 原有四域验收保留，仅在手动工作流显式选择 `legacy_functions` 时执行；旧四域使用原双回执 false 的合成配对，不作为基础平台交付。旧 `select_builds.py` 默认及 GitLab 子流水线契约不变。脚本、测试和配置存在不代表远端 CI 已执行。
