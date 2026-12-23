# OPS PLATFORM V2.0 · 品牌运营中台

## 公共 SDK

[中台浏览器接口](sdk/core/README.md)和[浏览器插件](sdk/plugin/README.md)可以分别离线打包使用。[接入与验证](sdk/README.md)列出包边界和验收方法。工作分支仍有具体业务实现，不能视为已完成主线拆分。

## 中台治理与验收

**先治理中台自身，再逐个接入插件和品牌。** GitHub 记录代码、检查和候选版本。公司 SIT 单独核对真实业务结果。

| 想核对什么 | 从这里开始 |
| --- | --- |
| 谁维护中台，哪些文件可以改 | [中台 Agent 与工作范围](AGENTS.md#core-owner) · [项目记忆](.srin/MEMORY.md) · [首批任务](.srin/tasks/core-governance/TASK_STATE.md) |
| 现有能力、调用方和 SDK 缺口 | [接口与消费者](docs/SDK-INVENTORY.md) · [可机读范围](governance/core-catalog.json) |
| 什么会被拦截，如何重跑 | [执行与证据说明](docs/CORE-GOVERNANCE.md) · [边界用例](scripts/test_core_governance.py) · [回执用例](scripts/test_governance_receipts.py) |
| 哪些已经实现，哪些仍待验证 | [整体方案](docs/SDK-GOVERNANCE-PLAN.md) · [管理中心接入清单](docs/ADMIN-COVERAGE.md) |

[BAPE 店铺 22 核价](frontend/anf-extension/README.md)沿用原创建任务入口。确认后由浏览器插件采集全部商品和规格，中台核价，不修改价格。当前为源码候选，尚未发布或实店验收。

飞书关联与五品牌任务提醒已在独立分支本地开发，尚未上线。接入条件见 [Core 开发说明](backend/docs/DEVELOPMENT.md#feishu-notifications)。

为员工提供统一的数字工作站，为超级管理员提供员工、品牌、应用及权限的统一管理入口。

[数据字典标准演示](docs/design/README.md)沿用管理中心的数据字典入口。平台字段按版本核对，品牌设置只在页面内演示。

## 历史进度 · 2026-12-21

以下保留旧版本的范围和缺口。新开发的客户端只用浏览器插件，旧 Windows 客户端记录不作为接入依据。

[管理中心接入清单](docs/ADMIN-COVERAGE.md) · [按功能查看日志与统计](docs/ADMIN-COVERAGE.md#features) · [尚待核实的统计来源](docs/ADMIN-COVERAGE.md#environment)

| 范围 | 最新记录 |
| --- | --- |
| [RAPIDO 常规促销](docs/RAPIDO_PROMOTION_REVIEW_PLAN.md) | 中台候选沿用配置工作台和复查工作台。经授权的员工可用浏览器插件只读获取场次，按独立定稿上传或填写标准，确认后重新取数比对并查看历史。优惠券支持在本人浏览器立即接单，仍须逐张人工核对，预约任务沿用员工机。[本机文件比对](docs/RAPIDO_PROMOTION_REVIEW_PLAN.md#standard-workbench)支持按授权列表匹配多场活动。配置工作台逐场预览并确认 Excel 标准后，复查工作台每次重新读取该场设置，核对档期、优惠和货号。商品品牌筛选与独立定稿范围分开显示。未收到定稿时保留空表，排除清单未核实前整场待核对。保留满减、满件折手工预览、[模拟配置与版本复查](functions/p3/docs/API_CONTRACT.md#rapido-simulation)和[独立只读报告](docs/RAPIDO_PROMOTION_REVIEW_PLAN.md#observation)。不修改商家后台，未上线 |
| Windows 员工机 | [复查启动与收尾候选](docs/CHANGELOG.md)待上海 SIT 原机验收。 [源码版本](employee-agent/version.py)与负责人确认的安装包均为 **0.3.1**。Portal 主线下载清单及构建校验仍锁定 0.3.0，实际在用版本需独立核实 |
| Rituals 新品核价 | 源码候选。运营确认 PDF 标准后，由员工机采集小程序与微信小店价格，中台核价并归档。未发版，待配置与实店核验 |
| 功能开发 | 员工授权与监控交互、AF/HCO 指定电脑执行和定时提醒已合入。各模块发布和验收见[进度清单](docs/ADMIN-COVERAGE.md#progress) |
| 数据与日志 | [缺口及优先级](docs/ADMIN-COVERAGE.md#gaps)区分代码缺口与现场待核。基础阶段 24/24 仅为历史里程碑 |

## 开发方向与整体运行架构

**一个工作站服务多个品牌。** 员工按权限进入品牌和应用，完成操作、查看进度、取回结果。新增品牌优先复用现有能力，差异留在业务配置与规则中。

[阅读完整架构](docs/PLATFORM.md) · [业务域分工](docs/PLATFORM.md#domains) · [管理中心数据、日志与功能接入](docs/PLATFORM.md#observability) · [部署与交付](docs/PLATFORM.md#delivery) · [新需求如何落位](docs/PLATFORM.md#decisions) · [English](docs/PLATFORM.md#english)

```mermaid
flowchart TD
  A["Portal · 员工工作站与管理中心"] --> B["Core · 权限、任务、文件、回执与审计"]
  U["公司 UAC"] -->|验证身份| B
  B -->|授权执行| C["Functions · 服务端业务处理"]
  A <-->|本人已授权的任务| D["浏览器插件 · 采集和传输"]
  D -->|经工作站回传原始输入| C
  C --> E["结果与状态回传"]

  E -->|Core 按权限提供读回| A
```

**P1 数据、P2 素材、P3 配置、P4 复查均可按需调用。** 品牌决定业务流程和规则，业务计算在中台执行。插件回传成功与业务复查通过分别判定。

[基础验收快照](governance/foundation-baseline.json) · [各模块交付记录](docs/CHANGELOG.md) · [AI 开发流程](AGENTS.md#ai-development-workflow)

---

## 快速入口

- **上海 SIT 测试环境**　[打开中台](https://rscsiyu-sit.baozun.com/) · [浏览器插件说明](frontend/anf-extension/README.md)（需在公司网络下使用本人 UAC 账号登录）
- **交互原型预览**：[员工工作站与管理中心 Demo](docs/design/approved-workspace-admin.html)
  > 提示：GitHub 上只能看源码，请下载该 HTML 文件后用本地浏览器打开即可交互体验（本地演示数据不连接真实后端）。
- **设计规范**：[UI 视觉与交互规范](UI.md) · [Demo 使用约束](docs/design/README.md)

---

## 系统组成

| 模块 | 职责说明 |
| --- | --- |
| **Portal（前端）** | 品牌欢迎页、登录入口、员工工作站、管理中心、品牌与应用目录、反馈及任务/文件/回执交互 |
| **Core（后端核心）** | 员工管理、UAC 身份绑定、品牌/应用/操作权限控制、通用任务、文件授权、操作回执与安全审计 |
| **浏览器插件** | 在本人已登录且获授权的页面采集、上传、下载及回传。连接状态不扩大业务权限 |
| **业务模块** | 各品牌专属的采集、素材处理、配置等业务规则，按需独立接入和发布 |

> **权限原则**：公司 UAC 仅负责验证登录身份，不自动创建员工账号；员工与权限由超级管理员在 Core 中统一分配，普通员工无法进入管理中心。

---

## 代码目录结构

| 目录 | 说明 | 是否参与默认构建 |
| --- | --- | --- |
| `frontend/frontend/` | 当前 Portal 前端页面与通用组件 | 是 |
| `backend/` | Core 后端公共服务、数据库迁移与接口契约 | 是 |
| `frontend/anf-extension/` | 浏览器插件及采集测试 | 版本和分发包单独核对 |
| `employee-agent/` | 保留历史 Windows 客户端源码和安装资产 | 历史记录 |
| `functions/` | 历史 P1–P4 及部分品牌脚本 | **否**（默认下线，仅显式指定时测试） |
| `frontend/modules/p2-image/` | 历史 P2 图片素材独立前端 | **否**（非当前默认入口） |
| `tests/system/` | 历史多域测试（基础联调改用 `scripts/base-system.sh`） | 按需 |
| `governance/`、`docs/` | 开发规范、验收基线、设计稿、API 与数据库文档 | 文档与配置 |

> **关于历史代码**：仓库内保留了 P1–P4 等旧业务代码，它们默认处于**未上架（OFFLINE）**状态，代码存在不代表功能可用。修改公共层时，请先确认调用关系，不要看到旧名称就直接删除。

---

[计划维护响应程序](backend/docs/API_CONTRACT.md#maintenance)与 Core 独立构建。Portal 收到明确的维护响应后提示用户并自动检查恢复状态。环境接入与切换需要单独验收。

## 本地开发与验证

动手改代码前，请先阅读 [AGENTS.md](AGENTS.md) 和 [开发边界说明](governance/zh-CN/foundation-boundary.md)。

### 1. 前端（Portal）
需要 **Node 24** 和 **pnpm 11.19.0**。

```bash
cd frontend/frontend
pnpm install --frozen-lockfile

# 类型检查、测试与构建
pnpm typecheck
pnpm test
pnpm build

# 启动本地开发服务（需按 Vite 配置准备本地 TLS 证书及后端代理）
pnpm dev
```

### 2. 后端（Core）
需要 **Go 1.26**（见 `backend/go.mod`）及本地隔离数据库。
- 详细启动步骤与环境变量见：[Core 开发说明](backend/docs/DEVELOPMENT.md) · [Core API 文档](backend/docs/openapi.json)
- 请使用本地隔离配置，不要将 SIT 测试环境凭据复制到本地。

### 3. 全量检查与基础联验

以下命令用于未提交的改动。核对本批已提交的增量时，按[中台治理说明](docs/CORE-GOVERNANCE.md)传入完整的 `--base` 基准。

```bash
python scripts/check_governance.py
python scripts/check_boundaries.py
python -m unittest discover -s scripts
```

Linux 环境下执行基础构建与双容器联验（使用合成身份，不启动历史 `functions`）：

```bash
bash scripts/ci-target.sh frontend --base-platform
bash scripts/ci-target.sh backend --base-platform
# 完整联验（需干净工作树，具体条件见 docs/DEVELOPMENT.md）
bash scripts/base-system.sh
```

更多环境说明：[统一开发与 CI 说明](docs/DEVELOPMENT.md) · [Portal 本地容器](frontend/docs/V2_LOCAL_CONTAINER.md) · [浏览器插件说明](frontend/anf-extension/README.md)

---

## 开发与协作约定

- **分支归属**　中台维护主线为 `main`。核实既有分支和工作现场后，单项变更经 PR 回到所属项目。品牌长期分支不互并，跨项目通过已批准的 SDK 和版本化制品协作。
- **AI 协作者入口**：接手新功能、模块接入或恢复任务前，必须先读 [AGENTS.md 中的 AI 开发流程](AGENTS.md#ai-development-workflow)、[规则索引](RULES-INDEX.md) 和 [模块任务卡模板](docs/templates/MODULE_DELIVERY.md)，核对远端最新提交与现场状态后再动手，不凭旧快照或演示数据推进。
- **需要负责人拍板的情况**：涉及业务范围或视觉方向调整、权限扩大、真实数据删改、密钥变更、对外通知、非例行费用或新环境发布时，必须先请负责人确认；遇到登录验证（密码、验证码、两步验证）时只请本人完成该步骤。

---

## 已验快照与文档索引

### 2026-12-07 SIT 验收快照
> 仅作历史基线参考，实际运行状态请以当前环境为准。

- **统一源码提交**：`d691b21d0a7835b2d1367b6c26948bb2cbcedc6d`
- **公司构建号**：Core `BEE #93` / Portal `BEE #71`
- **当时验收的客户端版本**：`0.2.0`（Windows x64，未签名 SIT 测试版）
- **数据库**：PostgreSQL 16.15（44 张表、20 条迁移记录）
- **基线详情**：[基础验收基线](governance/foundation-baseline.json) · [逐文件交付来源](governance/v2-base-delivery.json)

### 常用文档
- **规范与治理**：[规则索引](RULES-INDEX.md) · [远程交付规范](governance/zh-CN/remote-delivery-policy.md) · [分支状态登记](governance/branch-register.json)
- [计划维护与恢复标准](governance/zh-CN/remote-delivery-policy.md#maintenance) · [Planned maintenance and recovery](governance/en-US/remote-delivery-policy.md#maintenance)
- **接口与数据**：[Core OpenAPI](backend/docs/openapi.json) · [Portal API 契约](frontend/docs/API_CONTRACT.md) · [Core 数据库说明](backend/docs/DATABASE.md) · [统一数据库说明](docs/DATABASE.md)
- **历史记录**：[版本变更记录 CHANGELOG](docs/CHANGELOG.md) · [历史迁移治理](governance/zh-CN/migration.md) · [历史稳定性报告](docs/POST_MERGE_STABILIZATION_REPORT.md) · [早期六节点记录](docs/DIGITAL_WORKSTATION_ACCEPTANCE.md)

## AF / HCO 活动复查插件

**历史候选**　「员工数字工作站」Chrome 插件 0.2.0 已生成上海 SIT 候选包，尚未通过本机和 SIT 端到端验收。在 P4 复查工作台核对原表范围后，可由插件在已有的中台和先锋工作台后台查询，无需 Windows 员工机，不新增执行页面。接单后如需关闭整个建单页，须保留另一个已登录的新版中台工作台及先锋。 当前源码版本见[插件清单](frontend/anf-extension/extension/manifest.json)，安装包及运行版本分别核验。

在对应品牌的「活动复查记录」查看商品差异、同期活动、共同商品和展示标签。标签独立有效期与优惠叠加仍需人工确认。详见[插件使用说明](frontend/anf-extension/README.md)和[分发与验收状态](docs/ADMIN-COVERAGE.md#anf-extension)。
