# 本地验证 / Local verification

合入主线前必须按[本机验收说明](CORE-GOVERNANCE.md)确认候选文件树中没有具体品牌内容，兼容性检查通过，全部登记范围的回执齐全有效。独立验收与复审须覆盖同一版本。GitHub 的构建与测试工作流仅供手动运行，推送和 PR 不再自动触发。

Before merging into main, run the [mandatory local checks](CORE-GOVERNANCE.md). Verify the full tree contains no brand-specific content, compatibility checks pass and every registered scope has valid receipts. Independent acceptance and review must cover the same candidate. The GitHub build and test workflow runs only on manual request.

开始后续工作先读[基础边界](../governance/zh-CN/foundation-boundary.md)，沿用[模块任务卡](templates/MODULE_DELIVERY.md)。默认先完成Portal+Core及单模块本地闭环，再分别进入已授权SIT和生产准备；下文三容器/四域说明仅为保留的历史专项验收入口，不是默认交付要求。 / Read the [foundation guide](../governance/en-US/foundation-boundary.md) first. Legacy multi-domain instructions below are retained specialist checks, not the default release requirement.

原三容器验收覆盖同一提交的 Portal、Core 和 P1–P4。当前未装配旧业务镜像，[系统验收入口](../tests/system/README.md)会拒绝运行。公共夹具的定向检查不能代替完整组合验收。

The [integration guide](../tests/system/README.md) preserves the historical three-container run. Its entry script refuses to run without the archived image definition. Focused fixture checks cannot certify the complete assembly.

在仓库根目录执行 `python scripts/check_governance.py`、`python scripts/check_boundaries.py` 和 `python -m unittest discover -s scripts`。使用 `python scripts/select_builds.py --base <base-sha>` 检查哪些目标会因路径或契约发生变化而重新验证。

Run `python scripts/check_governance.py`, `python scripts/check_boundaries.py`, and `python -m unittest discover -s scripts` from the repository root. Use `python scripts/select_builds.py --base <base-sha>` to inspect the targets affected by path or contract changes.

- [Portal 本地构建与容器 / Portal local build and container](../frontend/docs/V2_LOCAL_CONTAINER.md)
- [Core 本地和容器验收 / Core local and container verification](../backend/docs/DEVELOPMENT.md)
- [Functions 现有启动入口 / Existing Functions entry point](../functions/README.md)
- [Functions 离线依赖和测试 / Offline dependencies and tests](../functions/docs/V2_LOCAL_VERIFICATION.md)

按[回执要求](CORE-GOVERNANCE.md)核对项目、中台、公共插件和全部登记范围。保留范围逐项验功能，暂缓范围逐项验无入口、调用拒绝且无执行或写入、不打包和原件可追溯。专项的回环联调、权限拒绝、版本冲突和归档检查见[历史原件 / Historical source](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/docs/DEVELOPMENT.md)。模拟和接口成功回执均不能替代现场业务核验。

Check the project, platform, public extension and every registered scope. Verify retained functionality individually. For deferred scopes confirm no entry point, denied invocation without execution or writes, absence from packages and recoverable originals. Synthetic runs and HTTP responses cannot establish live business acceptance.

Linux 工作节点从根目录运行 `bash scripts/ci-target.sh frontend`、`backend` 或 `functions`。GitLab 的上游作业读取合并基线或前一提交并生成子流水线，新分支没有可用基线时验证所有目标。共享契约变化验证三个目标。公司环境的 Functions 构建须提供该环境获批的底座和离线依赖；远端通用工作节点仅运行其隔离源码回归。

On Linux workers run `bash scripts/ci-target.sh frontend`, substituting `backend` or `functions` for the other targets. GitLab generates a child pipeline from the merge base or previous commit, and verifies all targets on a new branch without a comparison base. Shared contract changes verify all three targets. Company Functions image builds require the approved base and offline inputs. General-purpose remote workers run its isolated source regression.

## V2.0 基础平台 CI

GitHub 手动工作流默认采用 `select_builds.py --base-platform`，仅选择 Portal 与 Core。保留全量安全扫描、治理、边界、交付来源和维护服务检查。`ci-target.sh frontend --base-platform` 保留类型检查、前端测试和构建，双回执开关为 true；`ci-target.sh backend --base-platform` 复用公司基础测试必选清单并补任务通知、显示名及密钥回归，执行 baseplatform 检查与构建。缺少公司受控配置时，bundled-profile 测试不得记为通过，也不生成替代 SIT 配置。

`scripts/base-system.sh` 要求在 Linux 上使用干净的工作树和固定 SHA。以临时专用上下文构建同源 Portal/Core 镜像，使用无外网的双容器、合成 SQLite、临时本地 HTTPS 证书，验证首页、同源 Core 鉴权以及历史 API/深链拒绝。不启动 Functions，不替代真实 UAC、PostgreSQL 迁移或 SIT 验收。公司 `.dockerignore` 保持原样。

历史 Functions 测试及 `tests/system/run-linux.sh` 原有四域验收只在手动工作流选择 `legacy_functions` 时被调用。缺少原组合镜像定义时，脚本退出并报告阻塞。旧版合成配对不作为基础平台交付。旧 `select_builds.py` 默认及 GitLab 子流水线契约不变。脚本、测试和配置存在不代表远端 CI 已执行。
