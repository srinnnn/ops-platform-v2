# OPS PLATFORM V2.0 · 品牌运营中台

为员工提供统一数字工作站，为超级管理员提供员工、品牌、应用及权限管理入口。Portal 承载页面，Core 提供身份、授权、任务、文件、反馈、操作回执和审计，业务模块按需接入。

**当前完成基础建设第一阶段。** 2026-12-07，批准的 A1–A24 基础平台及员工机基础连接范围通过24/24验收。后续业务功能独立开发和验收，工程整体进度不能沿用这份100%。

## 页面与规范

- [已确认的员工工作站与管理中心 Demo](docs/design/approved-workspace-admin.html)：下载原始HTML后用本地浏览器打开，可切换员工工作站和管理中心；GitHub文件页展示源码，不直接运行交互。
- [UI.md](UI.md)：统一视觉与交互规范，适用于已有和新增页面。
- [Demo 使用说明](docs/design/README.md)：固定文件摘要、示例数据边界及页面修改约束。

已确认页面按Demo保持结构和功能块，通用组件及新页面遵循UI.md；权限、数据隔离、审计和业务状态依据批准的服务端契约。原品牌欢迎首页、公司UAC登录及RSC标识保留。

## 基础能力与职责

| 组成 | 基础职责 |
| --- | --- |
| Portal | 品牌欢迎页与登录入口、员工数字工作站、超级管理员管理中心、品牌和应用目录、反馈、任务/文件/回执交互 |
| Core | UAC绑定、员工管理，品牌/应用/模块/操作/有效期授权，反馈处理，通用任务及状态、文件授权、操作回执、安全审计、受控派发与通知 |
| Windows员工机客户端 | 经本人确认的设备身份、本人设备状态和心跳；基础在线状态不授予品牌或任务执行权限 |
| 业务模块 | 按批准品牌范围实现采集、素材处理、配置操作、复查等专项规则；逐模块接入和发布 |

UAC负责验证身份，Core管理员工和业务授权；不自动注册员工。超级管理员统一管理，普通员工不能访问管理中心。

## 已验版本与入口

以下是**2026-12-07验收时的固定快照**，运行环境新状态须重新核对。

| 对象 | 已验版本 |
| --- | --- |
| 统一产品源码 | `d691b21d0a7835b2d1367b6c26948bb2cbcedc6d` |
| Core公司构建 | BEE #93；公司源码 `0546166199ffb44eaa9431b2f08f59b0c68afb72` |
| Portal公司构建 | BEE #71；公司源码 `b1f2320e4252d6eb820529df55a807b5bfcaa86e` |
| 员工机客户端 | 0.2.0，Windows x64，未签名SIT测试版 |
| 数据库 | PostgreSQL 16.15，44张表、20条迁移账本；已有数据及历史记录保留 |

- 上海SIT：[中台入口](https://rscsiyu-sit.baozun.com/) · [客户端下载](https://rscsiyu-sit.baozun.com/downloads)，按公司网络和本人UAC权限访问。
- [基础验收基线](governance/foundation-baseline.json)：完整镜像摘要、证据摘要、数据库与兼容回退、已知限制。
- [逐文件交付来源](governance/v2-base-delivery.json)：源码与公司构建的文件内容/模式对应；保留其原构建候选语义。

GitHub main继续增加文档和功能提交；最新主线、已验产品源码、公司构建源码和实际运行镜像分别记录。SIT验收通过不代表已生产发布。

## 仓库结构与历史代码

| 位置 | 用途及默认交付关系 |
| --- | --- |
| `frontend/frontend/` | 当前Portal页面和组件；默认基础构建 |
| `backend/` | Core公共服务、迁移、契约和测试；默认基础构建 |
| `employee-agent/` | Windows客户端源码、安装及测试资产；独立制品与验收 |
| `functions/` | 历史P1–P4、品牌执行器及相关测试；默认不交付业务执行 |
| `frontend/modules/p2-image/` | 保留P2独立业务前端资产，不是当前基础Portal默认业务入口 |
| `tests/system/` | 历史多域验收；默认基础独立验收使用 `scripts/base-system.sh` |
| `governance/`、`docs/` | 开发规则、来源、固定基线、设计参照、契约与历史记录 |

**仓库仍有旧代码，尚未整体迁出归档。** 包括P1数据/日报、P2图片素材、P3配置、P4专项执行器，碧柔等品牌工具和旧专项测试。历史业务默认OFFLINE / NOT_RELEASED，源码存在不等于已上架。

当前默认GitHub流水线选择Portal + Core；历史专项测试需显式选择 `legacy_functions`。旧模块源码、迁移、数据及审计证据保留。公共层中的历史读取、路由兼容和共享依赖须按调用关系处理，不能看到旧名称就删除。关闭页面入口不能替代直接API、服务身份、派发和定时任务核验。

尚在独立分支或本地工作区开发的模块，未合并和验收前不属于main已交付能力。历史PR、旧目录和候选状态应结合其固定版本阅读。

## 本地运行与验证

先阅读[AGENTS](AGENTS.md)、[开发边界](governance/zh-CN/foundation-boundary.md)及目标模块规则，使用独立分支和隔离配置。

- **页面预览**：下载完整HTML Demo，本地打开即可；示例操作和浏览器本地记录不连接真实Core。
- **Portal开发**：进入 `frontend/frontend/`，使用仓库CI固定的Node 24及pnpm 11.19.0。`pnpm install --frozen-lockfile` 后执行 `pnpm typecheck`、`pnpm test`、`pnpm build`。`pnpm dev` 需按现有Vite配置准备本地TLS证书及Core同源代理。
- **Core开发**：使用 `backend/go.mod` 固定的Go 1.26工具链和隔离数据库配置，参见[Core开发说明](backend/docs/DEVELOPMENT.md)及[API](backend/docs/openapi.json)。公司配置在受控公司仓管理，不复制SIT凭据到本地。
- **完整基础联验**：参见[统一开发与CI说明](docs/DEVELOPMENT.md)。Linux干净固定提交可运行 `scripts/base-system.sh`，使用双容器与合成身份、不启动Functions；真实UAC、PostgreSQL升级和员工机SIT验收分别保留真实证据。
- **其他入口**：[Portal本地容器](frontend/docs/V2_LOCAL_CONTAINER.md) · [客户端源码说明](employee-agent/README.md)。组件文档保留历史模式或候选描述时，以固定验收基线确认阶段，不能据此自动启用旧Functions。

本机快速检查：`python scripts/check_governance.py`、`python scripts/check_boundaries.py`、`python -m unittest discover -s scripts`。本机、合成集成、真实SIT和生产结果分别记录。

## 后续功能开发

1. 固定一个模块的品牌、应用、业务结果、权限及验收节点，使用[模块任务卡](docs/templates/MODULE_DELIVERY.md)。
2. 先查复用并固定Portal → Core → 执行服务/员工机 → 结果回传契约；Core缺公共能力则先补齐，品牌规则留在模块内。
3. 完成本地闭环、现有结构升级、权限拒绝、失败/UNKNOWN/恢复、历史保全及必要独立复审。
4. 固定GitHub SHA → 公司组件SHA → BEE构建 → ACR Digest → 全部SIT副本，执行已获准的真实验收。
5. 取得该模块发布授权后独立上架，不能顺带开放其他Functions；生产准备与发布单独推进。

完整要求见[基础边界与开发指引](governance/zh-CN/foundation-boundary.md)。既有授权按对象、环境、动作和风险核对，相同范围不重复询问；扩大权限、真实数据及新发布范围遵循负责人规则。

## 开发历史

下表记录已发生的工程里程碑，源码合并、真实SIT验收和生产发布分别判断。完整变更见[CHANGELOG](docs/CHANGELOG.md)。

| 时间（上海） | 阶段 | 固定提交及结果 |
| --- | --- | --- |
| 2026-11-27 | Monorepo迁移、稳定性及交付治理 | PR #1–#3；迁移合并 `9eb7f29127a1483a928f66dc8ef6a37520a6f1f1`，建立多组件源码与交付入口 |
| 2026-12-03 | 早期工作站与管理入口统一 | PR #6–#7；`fec8b69dba5644cb63a42878e54dd7c42dd57a1d` 是当时审核起点，不是今天的最新主线 |
| 2026-12-06 | Portal/Core基础源码与独立验证 | PR #8；`8d06b7bfa2c685ce24810e6c42780239cafd6875`，历史Functions退出默认交付 |
| 2026-12-07 | 页面纠偏、A23隔离验收、A24客户端接入 | PR #9–#13；统一产品源码 `d691b21d0a7835b2d1367b6c26948bb2cbcedc6d`，基础24节点真实验收证据见固定基线 |
| 2026-12-08 | 固定基础边界与UI规则、完整Demo和README | PR #14–#15；`447a8c5fe9408a8b85983940769d529a4251bc1f`，治理与设计资产入库，未改变SIT产品版本 |
| 持续开发 | AF/HCO等单模块接入 | 独立本地工作线，不将其代码存在或局部测试计作main发布或真实业务上线 |

## 分支用途与弃用规则

**唯一集成主线是GitHub `main`。** 新工作从核实后的主线派生 `codex/<任务>`，完成检查后通过PR合入；禁止继续使用已完成或已弃用的旧分支发布新版。既有在研模块按其固定基线有序集成，保留未提交工作，不强行重置。

| 分支/分组 | 用途与状态 |
| --- | --- |
| `main` | 唯一统一源码主线，版本以远端实际SHA及检查结果为准 |
| `codex/v2-af-hco-*` | AF/HCO在研模块及配套工作线，继续按模块任务卡管理，尚非main已交付 |
| 已合并PR #1–#3、#5–#15的来源分支 | 已完成退役，不再续写或独立发布；保留提交来源 |
| `codex/v2-component-delivery-remediation` | 弃用的早期三目标交付方案；旧PR #4关闭，保留未合并源码，不自动合入 |
| `codex/a24-client-sit-connection-20261207` | 原生客户端固定源码参照，保留为安装包溯源，不继续作为开发主线 |
| 旧 `codex/sit-*` 及早期页面/客户端工作线 | 已被后续基础交付取代入口，停止续写和发布；不声称每个独有提交都已合并 |
| 本次清理等短期任务分支 | 仅用于对应PR，合并后退役 |

[分支登记](governance/branch-register.json)保留盘点时间、当时SHA、远端与本地状态、工作树是否有未提交内容及弃用依据。它是可追溯快照，不代替每次操作前重新读取现状。弃用表示退出开发/发布入口，Git引用、历史提交和工作树保留；没有执行分支删除、工作树清理或强制覆盖。未知用途的现场保持待核实。

## 文档入口

- [规则索引](RULES-INDEX.md) · [远程交付规范](governance/zh-CN/remote-delivery-policy.md)
- [Core API](backend/docs/openapi.json) · [Portal API契约](frontend/docs/API_CONTRACT.md)
- [Core数据库说明](backend/docs/DATABASE.md) · [统一数据库说明](docs/DATABASE.md)
- [变更记录](docs/CHANGELOG.md) · [历史迁移治理](governance/zh-CN/migration.md)
- [历史稳定性报告](docs/POST_MERGE_STABILIZATION_REPORT.md) · [早期六节点记录](docs/DIGITAL_WORKSTATION_ACCEPTANCE.md)

历史报告用于追溯当时事实；后续项目状态按各自任务记录、固定验收回执和实际运行证据更新。
