# PORTAL_INSTRUCTIONS_FIXTURE_SYNC_V1

日期：2026-11-17；类型：COMPONENT_FIX；目标：使开发者按当前指令启动与 Portal API 依赖一致的隔离 Core，并得到可信的源码与测试证据。

## 范围与授权

- 仓库：`srinnnn/ops-portal`；远端 `https://github.com/srinnnn/ops-portal.git`。
- 分支：`codex/portal-instructions-fixture-sync`；基线 `d87f1118ab5191ef5ee4d70223f0171e4c864098`，起点工作区干净。
- PROJECT_STAGE：中央索引 DEVELOPMENT / GRANTED；用户明确“修改这些问题，同步到 GitHub”。COMMIT_PUSH，仅功能分支及 Draft PR；不合并本轮 PR、不部署、不执行 LIVE。
- 使用 software-delivery-control 1.6.4。中央规范版本更新由 `governance_164` 在 ops-platform-docs 独立 worktree/分支负责；主代理只修改 Portal。并行的是两个独立仓库的实现范围，最终核对相互引用。
- IN_SCOPE：AGENTS 当前指令与历史标签，Core 夹具固定版本、探针、实际受影响说明及验证。
- OUT_OF_SCOPE：Portal UI/业务权限、Core 源码、API、数据库结构、生产或公司 UAC。已有运行演示与历史证据保留。

## 验收锁定

| ID | 输入/动作 | 可观察结果 | 验证 |
| --- | --- | --- | --- |
| A1 | 读取当前 AGENTS | 1.6.4、当前已实现基线明确；BASELINE/PR #2/NOT_STARTED 明确为历史 | 全文检查、中央 PR 对照、原 validator |
| A2 | 启动夹具并核对探针 | 两者均固定 Core `e59a1ae83b096dadcf0b72a722ffd4ba7db78cdd`，与 API_CONTRACT 一致 | 离线构建、清单及二进制 SHA256 |
| A3 | 运行两种隔离模式 | 基线 79 次、回执 53 次 HTTPS 请求通过；保留权限、幂等、会话、回执及证书校验 | 干净源码提交、独立 SQLite、合成 OIDC、生成 JSON |
| A4 | 回归及 Git 交付 | 前端测试/类型检查/构建通过，文档真实，功能分支可回读 | 测试日志、差异、产物 SHA256、Draft PR |
| A5 | 本地启动、停止及产物绑定 | 两种模式的独立源码/二进制/证书证据可追溯，只停止本轮进程 | 运行日志、清单、交付包、进程收尾记录 |
| A6 | UI 与运营流程适用性 | 不修改前端或业务流程；无新增视觉验收要求 | 最终差异与前端树比较；NOT_APPLICABLE |

## 兼容与门禁

仅调整测试工具依赖，不调整生产接口或认证。历史运行清单保留原 SHA；新探针拒绝旧清单，重跑须生成新运行目录，不修改旧清单冒充当前验证。本地夹具仍为两个合成品牌，不能代替 26 品牌专项或 SIT。前后端分别构建，最终经 HTTPS 代理验证。

G0 为仓库/授权/离线合成隔离；G1–G6 分别映射 A1–A6。业务自动化效率、新页面动效及云端部署不适用：本轮只修开发指令和本地工具，无运营流程变化。

最终 LOCAL_BUILD=PASS，RELEASE_CANDIDATE=LOCAL_ARTIFACT_PENDING_REVIEW；PRODUCTION_DEPLOYED/LIVE=NOT_RUN。A1–A5 验收通过，A6 按差异不适用。固定源码、产物及远端状态见 DELIVERY_REPORT.md 本任务章节和外部 delivery.json。历史已验版本 d87f1118 保留可回退。

DOCS_NO_CHANGE：ARCHITECTURE、API_CONTRACT、DATABASE，因本轮不改变架构、已声明的 API 依赖与数据库结构。README、DEVELOPMENT、CHANGELOG、DELIVERY_REPORT、AGENTS 及工具说明随实际验证更新。中央 Skill 规范同步不改变架构决策或项目阶段，不新增 ADR。

完成条件：A1–A5 实测通过，A6 有不适用依据，并提交供独立审核。两种模式已完成，实际运行版本为 `ec64d44fd902b09023dde695cd9a6767d7a9edb8`，最终仅补交付文档。运行服务已只停止本轮自行启动的 PID，保留证据与其他运行现场。下一步：独立审核 Portal PR 与[中央规范 PR #22](https://github.com/srinnnn/ops-platform-docs/pull/22)，不自动合并。
